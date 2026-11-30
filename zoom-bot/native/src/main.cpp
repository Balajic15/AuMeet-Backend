// Maaya's Zoom program: joins one Zoom meeting with the Zoom Meeting SDK (Linux, headless) and connects it to the
// Maaya bot (agent/src/zoom), which started it:
//   - each participant's raw audio goes to the bot (frames.h, fd 3) – the bot transcribes and understands it;
//   - Maaya's voice from the bot (fd 4) is played through the SDK's virtual microphone;
//   - Zoom chat both ways; participants joining, leaving and renaming; progress (waiting for the host, waiting for
//     recording permission, in the meeting, ended, failed).
// Joining a meeting outside the app's own Zoom account needs the inviter's "on behalf of" token (they must be in
// the call). Raw audio needs recording permission: the program asks the host, and Zoom shows its recording notice.
// Exit code 0 when the meeting ended normally, 1 otherwise.

#include <glib.h>

#include <atomic>
#include <cstdio>
#include <cstdlib>
#include <string>
#include <thread>

#include "auth_service_interface.h"
#include "frames.h"
#include "meeting_service_components/meeting_audio_interface.h"
#include "meeting_service_components/meeting_chat_interface.h"
#include "meeting_service_components/meeting_participants_ctrl_interface.h"
#include "meeting_service_components/meeting_recording_interface.h"
#include "meeting_service_interface.h"
#include "rawdata/rawdata_audio_helper_interface.h"
#include "rawdata/zoom_rawdata_api.h"
#include "zoom_sdk.h"
#include "zoom_sdk_raw_data_def.h"

USING_ZOOM_SDK_NAMESPACE

namespace {

frames::Writer out;
GMainLoop* loop = nullptr;
IAuthService* auth = nullptr;
IMeetingService* meeting = nullptr;
std::atomic<unsigned int> myId{0};
std::atomic<bool> finished{false};
int exitCode = 1;

struct Config {
  std::string signature, meetingNumber, passcode, obfToken, botName;
} cfg;

void logLine(const char* level, const std::string& msg) {
  fprintf(stderr, "[zoom-bot] %s %s\n", level, msg.c_str());
  out.event("{\"event\":\"log\",\"level\":" + frames::quote(level) + ",\"msg\":" + frames::quote(msg) + "}");
}

void status(const char* s, int code = 0, const std::string& reason = "") {
  std::string j = std::string("{\"event\":\"status\",\"status\":\"") + s + "\",\"code\":" + std::to_string(code);
  if (!reason.empty()) j += ",\"reason\":" + frames::quote(reason);
  out.event(j + "}");
}

/** The value of "key" in a flat JSON object of strings (the bot's CONFIG and CHAT frames). */
std::string jsonString(const std::string& json, const std::string& key) {
  std::string needle = "\"" + key + "\"";
  size_t k = json.find(needle);
  if (k == std::string::npos) return "";
  size_t q = json.find('"', json.find(':', k + needle.size()) + 1);
  if (q == std::string::npos) return "";
  std::string v;
  for (size_t i = q + 1; i < json.size(); i++) {
    char c = json[i];
    if (c == '"') return v;
    if (c != '\\' || i + 1 >= json.size()) {
      v += c;
      continue;
    }
    char e = json[++i];
    switch (e) {
      case 'n': v += '\n'; break;
      case 'r': v += '\r'; break;
      case 't': v += '\t'; break;
      case 'u': {
        if (i + 4 >= json.size()) return v;
        unsigned cp = static_cast<unsigned>(strtoul(json.substr(i + 1, 4).c_str(), nullptr, 16));
        i += 4;
        // Basic Multilingual Plane to UTF-8 (surrogate pairs are rare in chat; replaced).
        if (cp >= 0xD800 && cp <= 0xDFFF) cp = 0xFFFD;
        if (cp < 0x80) v += static_cast<char>(cp);
        else if (cp < 0x800) v += static_cast<char>(0xC0 | (cp >> 6)), v += static_cast<char>(0x80 | (cp & 0x3F));
        else v += static_cast<char>(0xE0 | (cp >> 12)), v += static_cast<char>(0x80 | ((cp >> 6) & 0x3F)), v += static_cast<char>(0x80 | (cp & 0x3F));
        break;
      }
      default: v += e;
    }
  }
  return v;
}

void finish(int code) {
  if (finished.exchange(true)) return;
  exitCode = code;
  if (loop) g_main_loop_quit(loop);
}

std::string nameOf(unsigned int id) {
  IMeetingParticipantsController* pc = meeting ? meeting->GetMeetingParticipantsController() : nullptr;
  IUserInfo* u = pc ? pc->GetUserByUserID(id) : nullptr;
  const zchar_t* n = u ? u->GetUserName() : nullptr;
  return n ? std::string(n) : std::string();
}

void announceUser(unsigned int id) {
  if (id == myId.load()) return;
  out.event("{\"event\":\"user_join\",\"id\":" + std::to_string(id) + ",\"name\":" + frames::quote(nameOf(id)) + "}");
}

// ---------- Maaya's voice: the SDK pulls it through a virtual microphone ----------

class VirtualMic : public IZoomSDKVirtualAudioMicEvent {
 public:
  void onMicInitialize(IZoomSDKAudioRawDataSender* sender) override { sender_.store(sender); }
  void onMicStartSend() override { sending_.store(true); }
  void onMicStopSend() override { sending_.store(false); }
  void onMicUninitialized() override {
    sending_.store(false);
    sender_.store(nullptr);
  }
  void play(const char* pcm, unsigned int len, int sampleRate) {
    IZoomSDKAudioRawDataSender* s = sender_.load();
    if (s && sending_.load() && len) s->send(const_cast<char*>(pcm), len, sampleRate, ZoomSDKAudioChannel_Mono);
  }

 private:
  std::atomic<IZoomSDKAudioRawDataSender*> sender_{nullptr};
  std::atomic<bool> sending_{false};
} mic;

// ---------- everyone's audio, one stream per participant ----------

class AudioIn : public IZoomSDKAudioRawDataDelegate {
 public:
  void onMixedAudioRawDataReceived(AudioRawData*) override {}
  void onOneWayAudioRawDataReceived(AudioRawData* data, uint32_t userId) override {
    if (!data || userId == myId.load()) return;  // never our own voice back
    out.audio(userId, data->GetSampleRate(), static_cast<uint16_t>(data->GetChannelNum()), data->GetBuffer(), data->GetBufferLen());
  }
  void onShareAudioRawDataReceived(AudioRawData*, uint32_t) override {}
  void onOneWayInterpreterAudioRawDataReceived(AudioRawData*, const zchar_t*) override {}
} audioIn;

bool rawStarted = false;

void startRaw() {
  if (rawStarted) return;
  IMeetingRecordingController* rec = meeting->GetMeetingRecordingController();
  SDKError r = rec ? rec->StartRawRecording() : SDKERR_UNINITIALIZE;
  if (r != SDKERR_SUCCESS) {
    logLine("warn", "StartRawRecording failed: " + std::to_string(r));
    return;
  }
  IZoomSDKAudioRawDataHelper* helper = GetAudioRawdataHelper();
  if (!helper || helper->subscribe(&audioIn) != SDKERR_SUCCESS) {
    logLine("error", "could not subscribe to the meeting audio");
    status("failed", 0, "Could not receive the meeting audio");
    meeting->Leave(LEAVE_MEETING);
    return;
  }
  if (helper->setExternalAudioSource(&mic) != SDKERR_SUCCESS) logLine("warn", "virtual microphone unavailable: Maaya can listen but not speak");
  rawStarted = true;
  IMeetingAudioController* audio = meeting->GetMeetingAudioController();
  if (audio) audio->UnMuteAudio(myId.load());
  status("in_meeting");
}

// ---------- recording permission (raw audio needs it) ----------

class RecordingEvents : public IMeetingRecordingCtrlEvent {
 public:
  void onRecordingStatus(RecordingStatus) override {}
  void onCloudRecordingStatus(RecordingStatus) override {}
  void onRecordPrivilegeChanged(bool canRec) override {
    if (canRec) startRaw();
  }
  void onLocalRecordingPrivilegeRequestStatus(RequestLocalRecordingStatus s) override {
    if (s == RequestLocalRecording_Granted) return startRaw();
    status("failed", static_cast<int>(s), s == RequestLocalRecording_Denied ? "recording_denied" : "timeout");
    meeting->Leave(LEAVE_MEETING);
  }
  void onRequestCloudRecordingResponse(RequestStartCloudRecordingStatus) override {}
  void onLocalRecordingPrivilegeRequested(IRequestLocalRecordingPrivilegeHandler*) override {}
  void onStartCloudRecordingRequested(IRequestStartCloudRecordingHandler*) override {}
  void onRecording2MP4Done(bool, int, const zchar_t*) override {}
  void onRecording2MP4Processing(int) override {}
  void onCustomizedLocalRecordingSourceNotification(ICustomizedLocalRecordingLayoutHelper*) override {}
  void onCloudRecordingStorageFull(time_t) override {}
  void onEnableAndStartSmartRecordingRequested(IRequestEnableAndStartSmartRecordingHandler*) override {}
  void onSmartRecordingEnableActionCallback(ISmartRecordingEnableActionHandler*) override {}
  void onTranscodingStatusChanged(TranscodingStatus, const zchar_t*) override {}
} recordingEvents;

// ---------- participants ----------

class ParticipantEvents : public IMeetingParticipantsCtrlEvent {
 public:
  void onUserJoin(IList<unsigned int>* ids, const zchar_t*) override {
    for (int i = 0; ids && i < ids->GetCount(); i++) announceUser(ids->GetItem(i));
  }
  void onUserLeft(IList<unsigned int>* ids, const zchar_t*) override {
    for (int i = 0; ids && i < ids->GetCount(); i++) {
      unsigned int id = ids->GetItem(i);
      if (id != myId.load()) out.event("{\"event\":\"user_left\",\"id\":" + std::to_string(id) + "}");
    }
  }
  void onUserNamesChanged(IList<unsigned int>* ids) override {
    for (int i = 0; ids && i < ids->GetCount(); i++) {
      unsigned int id = ids->GetItem(i);
      if (id != myId.load()) out.event("{\"event\":\"user_name\",\"id\":" + std::to_string(id) + ",\"name\":" + frames::quote(nameOf(id)) + "}");
    }
  }
  void onHostChangeNotification(unsigned int) override {}
  void onLowOrRaiseHandStatusChanged(bool, unsigned int) override {}
  void onCoHostChangeNotification(unsigned int, bool) override {}
  void onInvalidReclaimHostkey() override {}
  void onAllHandsLowered() override {}
  void onLocalRecordingStatusChanged(unsigned int, RecordingStatus) override {}
  void onAllowParticipantsRenameNotification(bool) override {}
  void onAllowParticipantsUnmuteSelfNotification(bool) override {}
  void onAllowParticipantsStartVideoNotification(bool) override {}
  void onAllowParticipantsShareWhiteBoardNotification(bool) override {}
  void onRequestLocalRecordingPrivilegeChanged(LocalRecordingRequestPrivilegeStatus) override {}
  void onAllowParticipantsRequestCloudRecording(bool) override {}
  void onInMeetingUserAvatarPathUpdated(unsigned int) override {}
  void onParticipantProfilePictureStatusChange(bool) override {}
  void onFocusModeStateChanged(bool) override {}
  void onFocusModeShareTypeChanged(FocusModeShareType) override {}
  void onBotAuthorizerRelationChanged(unsigned int) override {}
  void onVirtualNameTagStatusChanged(bool, unsigned int) override {}
  void onVirtualNameTagRosterInfoUpdated(unsigned int) override {}
  void onCreateCompanionRelation(unsigned int, unsigned int) override {}
  void onRemoveCompanionRelation(unsigned int) override {}
  void onGrantCoOwnerPrivilegeChanged(bool) override {}
} participantEvents;

// ---------- chat ----------

class ChatEvents : public IMeetingChatCtrlEvent {
 public:
  void onChatMsgNotification(IChatMsgInfo* msg, const zchar_t* content) override {
    if (!msg || msg->GetSenderUserId() == myId.load()) return;
    const zchar_t* text = content ? content : msg->GetContent();
    const zchar_t* name = msg->GetSenderDisplayName();
    out.event("{\"event\":\"chat\",\"from\":" + std::to_string(msg->GetSenderUserId()) + ",\"name\":" + frames::quote(name ? name : "") +
              ",\"text\":" + frames::quote(text ? text : "") + "}");
  }
  void onChatStatusChangedNotification(ChatStatus*) override {}
  void onChatMsgDeleteNotification(const zchar_t*, SDKChatMessageDeleteType) override {}
  void onChatMessageEditNotification(IChatMsgInfo*) override {}
  void onShareMeetingChatStatusChanged(bool) override {}
  void onFileSendStart(ISDKFileSender*) override {}
  void onFileReceived(ISDKFileReceiver*) override {}
  void onFileTransferProgress(SDKFileTransferInfo*) override {}
} chatEvents;

void sendChat(const std::string& text) {
  IMeetingChatController* chat = meeting ? meeting->GetMeetingChatController() : nullptr;
  IChatMsgInfoBuilder* b = chat ? chat->GetChatMessageBuilder() : nullptr;
  if (!b) return logLine("warn", "chat is not available in this meeting");
  IChatMsgInfo* msg = b->Clear()->SetContent(text.c_str())->SetReceiver(0)->SetMessageType(SDKChatMessageType_To_All)->Build();
  if (!msg || chat->SendChatMsgTo(msg) != SDKERR_SUCCESS) logLine("warn", "could not send a chat message");
}

// ---------- in the meeting ----------

void onInMeeting() {
  IMeetingParticipantsController* pc = meeting->GetMeetingParticipantsController();
  if (pc) {
    IUserInfo* me = pc->GetMySelfUser();
    if (me) myId.store(me->GetUserID());
    pc->SetEvent(&participantEvents);
    IList<unsigned int>* ids = pc->GetParticipantsList();
    for (int i = 0; ids && i < ids->GetCount(); i++) announceUser(ids->GetItem(i));
  }
  if (IMeetingChatController* chat = meeting->GetMeetingChatController()) chat->SetEvent(&chatEvents);
  if (IMeetingAudioController* audio = meeting->GetMeetingAudioController()) audio->JoinVoip();

  IMeetingRecordingController* rec = meeting->GetMeetingRecordingController();
  if (!rec) return status("failed", 0, "Recording controls are not available");
  rec->SetEvent(&recordingEvents);
  if (rec->CanStartRawRecording() == SDKERR_SUCCESS) return startRaw();
  // Ask the host (Zoom shows them a prompt); the answer comes in onLocalRecordingPrivilegeRequestStatus.
  if (rec->IsSupportRequestLocalRecordingPrivilege() == SDKERR_SUCCESS && rec->RequestLocalRecordingPrivilege() == SDKERR_SUCCESS) {
    return status("waiting_permission");
  }
  status("failed", 0, "The host's Zoom settings do not let Maaya ask for recording permission (allow local recording)");
  meeting->Leave(LEAVE_MEETING);
}

class MeetingEvents : public IMeetingServiceEvent {
 public:
  void onMeetingStatusChanged(MeetingStatus s, int result) override {
    switch (s) {
      case MEETING_STATUS_CONNECTING: status("connecting"); break;
      case MEETING_STATUS_WAITINGFORHOST: status("waiting_host"); break;
      case MEETING_STATUS_IN_WAITING_ROOM: status("waiting_room"); break;
      case MEETING_STATUS_INMEETING: onInMeeting(); break;
      case MEETING_STATUS_ENDED:
        status("ended", result);
        finish(0);
        break;
      case MEETING_STATUS_FAILED:
        status("failed", result, result ? "" : "Could not join the Zoom meeting");
        finish(1);
        break;
      default: break;
    }
  }
  void onMeetingStatisticsWarningNotification(StatisticsWarningType) override {}
  void onMeetingParameterNotification(const MeetingParameter*) override {}
  void onSuspendParticipantsActivities() override {}
  void onAICompanionActiveChangeNotice(bool) override {}
  void onMeetingTopicChanged(const zchar_t*) override {}
  void onMeetingFullToWatchLiveStream(const zchar_t*) override {}
  void onUserNetworkStatusChanged(MeetingComponentType, ConnectionQuality, unsigned int, bool) override {}
  void onAppSignalPanelUpdated(IMeetingAppSignalHandler*) override {}
} meetingEvents;

// ---------- sign in, then join ----------

void join() {
  if (CreateMeetingService(&meeting) != SDKERR_SUCCESS || !meeting) {
    status("failed", 0, "Could not start the Zoom meeting service");
    return finish(1);
  }
  meeting->SetEvent(&meetingEvents);
  JoinParam param;
  param.userType = SDK_UT_WITHOUT_LOGIN;
  JoinParam4WithoutLogin& p = param.param.withoutloginuserJoin;
  p.meetingNumber = std::stoull(cfg.meetingNumber);
  p.vanityID = nullptr;
  p.userName = cfg.botName.c_str();
  p.psw = cfg.passcode.empty() ? nullptr : cfg.passcode.c_str();
  p.app_privilege_token = nullptr;
  p.userZAK = nullptr;
  p.customer_key = nullptr;
  p.webinarToken = nullptr;
  p.join_token = nullptr;
  p.onBehalfToken = cfg.obfToken.empty() ? nullptr : cfg.obfToken.c_str();
  p.isVideoOff = true;
  p.isAudioOff = false;
  p.isMyVoiceInMix = false;
  p.isAudioRawDataStereo = false;
  p.eAudioRawdataSamplingRate = AudioRawdataSamplingRate_32K;
  p.eVideoRawdataColorspace = VideoRawdataColorspace_BT601_L;
  SDKError r = meeting->Join(param);
  if (r != SDKERR_SUCCESS) {
    status("failed", static_cast<int>(r), "Zoom refused the join request");
    finish(1);
  }
}

class AuthEvents : public IAuthServiceEvent {
 public:
  void onAuthenticationReturn(AuthResult r) override {
    bool ok = r == AUTHRET_SUCCESS;
    out.event(std::string("{\"event\":\"auth\",\"ok\":") + (ok ? "true" : "false") + ",\"code\":" + std::to_string(r) + "}");
    if (ok) join();
    else finish(1);
  }
  void onLoginReturnWithReason(LOGINSTATUS, IAccountInfo*, LoginFailReason) override {}
  void onLogout() override {}
  void onZoomIdentityExpired() override {}
  void onZoomAuthIdentityExpired() override {}
  void onNotificationServiceStatus(SDKNotificationServiceStatus, SDKNotificationServiceError) override {}
} authEvents;

// ---------- commands from the bot (own thread; Zoom calls are made on the main loop) ----------

gboolean leaveNow(gpointer) {
  if (meeting && meeting->GetMeetingStatus() != MEETING_STATUS_IDLE) meeting->Leave(LEAVE_MEETING);
  else finish(0);
  return G_SOURCE_REMOVE;
}

gboolean chatNow(gpointer data) {
  std::string* text = static_cast<std::string*>(data);
  sendChat(*text);
  delete text;
  return G_SOURCE_REMOVE;
}

void readCommands() {
  frames::Frame f;
  while (frames::readFrame(f)) {
    if (f.type == frames::SPEAK && f.payload.size() > 4) {
      mic.play(f.payload.data() + 4, static_cast<unsigned int>(f.payload.size() - 4), static_cast<int>(frames::getU32(f.payload.data())));
    } else if (f.type == frames::LEAVE) {
      g_idle_add(leaveNow, nullptr);
    } else if (f.type == frames::CHAT) {
      std::string text = jsonString(std::string(f.payload.begin(), f.payload.end()), "text");
      if (!text.empty()) g_idle_add(chatNow, new std::string(text));
    }
  }
  // The bot is gone: leave the meeting rather than stay in it unattended.
  g_idle_add(leaveNow, nullptr);
}

/** The meeting may never start (wrong ID, host never joins): give up after a while; the bot also times out. */
gboolean watchdog(gpointer) {
  if (!meeting || meeting->GetMeetingStatus() != MEETING_STATUS_INMEETING) {
    status("failed", 0, "timeout");
    leaveNow(nullptr);
  }
  return G_SOURCE_REMOVE;
}

}  // namespace

int main() {
  // The first frame is the join config.
  frames::Frame f;
  if (!frames::readFrame(f) || f.type != frames::CONFIG) {
    fprintf(stderr, "[zoom-bot] expected the join config on fd 4\n");
    return 2;
  }
  std::string json(f.payload.begin(), f.payload.end());
  cfg = {jsonString(json, "signature"), jsonString(json, "meetingNumber"), jsonString(json, "passcode"), jsonString(json, "obfToken"), jsonString(json, "botName")};
  if (cfg.signature.empty() || cfg.meetingNumber.empty()) {
    fprintf(stderr, "[zoom-bot] the join config lacks a signature or meeting number\n");
    return 2;
  }
  if (cfg.botName.empty()) cfg.botName = "Maaya";

  InitParam init;
  init.strWebDomain = "https://zoom.us";
  init.emLanguageID = LANGUAGE_English;
  init.enableLogByDefault = true;
  init.rawdataOpts.audioRawdataMemoryMode = ZoomSDKRawDataMemoryModeHeap;
  if (InitSDK(init) != SDKERR_SUCCESS) {
    status("failed", 0, "Could not start the Zoom SDK");
    return 1;
  }
  if (CreateAuthService(&auth) != SDKERR_SUCCESS || !auth) {
    status("failed", 0, "Could not start Zoom authentication");
    return 1;
  }
  auth->SetEvent(&authEvents);
  AuthContext ctx;
  ctx.jwt_token = cfg.signature.c_str();
  if (auth->SDKAuth(ctx) != SDKERR_SUCCESS) {
    status("failed", 0, "Zoom authentication could not start");
    return 1;
  }

  std::thread(readCommands).detach();
  loop = g_main_loop_new(nullptr, FALSE);
  const char* limit = getenv("ZOOM_JOIN_WATCHDOG_SECONDS");
  g_timeout_add_seconds(limit ? static_cast<guint>(atoi(limit)) : 20 * 60, watchdog, nullptr);
  g_main_loop_run(loop);

  if (rawStarted) {
    if (IZoomSDKAudioRawDataHelper* helper = GetAudioRawdataHelper()) helper->unSubscribe();
  }
  if (meeting) DestroyMeetingService(meeting);
  if (auth) DestroyAuthService(auth);
  CleanUPSDK();
  return exitCode;
}
