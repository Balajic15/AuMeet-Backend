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
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <cstdlib>
#include <deque>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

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

// ---------- Maaya's voice: a virtual microphone, fed by its own thread ----------
//
// The bot sends her voice in 20 ms frames, paced by its clock with a small lead (agent/src/room/zoom.ts). Zoom
// accepts audio only about as fast as it plays it: a send() that comes too early returns SDKERR_TOO_FREQUENT_CALL
// ("not a genuine error; wait briefly and retry", rawdata_audio_helper_interface.h). That result used to be
// ignored, so every early frame was thrown away – holes in the middle of words. Frames now wait in a short queue and
// a sender thread retries each one until Zoom takes it. Voice that is lost anyway (microphone off, a real error, a
// queue Zoom stopped draining) is reported once per episode with how much, never silently.

class VirtualMic : public IZoomSDKVirtualAudioMicEvent {
 public:
  void onMicInitialize(IZoomSDKAudioRawDataSender* sender) override { sender_.store(sender); }
  void onMicStartSend() override { sending_.store(true); }
  void onMicStopSend() override { sending_.store(false); }
  void onMicUninitialized() override {
    sending_.store(false);
    sender_.store(nullptr);
  }

  /** From the command thread: queue a frame for the sender thread. */
  void play(const char* pcm, unsigned int len, int sampleRate) {
    if (len < 2 || sampleRate <= 0) return;
    len &= ~1u;  // whole 16-bit samples
    const unsigned long ms = msOf(len, sampleRate);
    {
      std::lock_guard<std::mutex> lock(mu_);
      if (queuedMs_ + ms <= kMaxQueuedMs) {
        queue_.push_back(Chunk{std::vector<char>(pcm, pcm + len), sampleRate, ms});
        queuedMs_ += ms;
        cv_.notify_one();
        return;
      }
    }
    lost(ms, "Zoom is not taking Maaya's voice (her queue is full)");
  }

  /** The sender thread: one frame at a time, each retried until Zoom takes it. */
  void run() {
    for (;;) {
      Chunk c;
      {
        std::unique_lock<std::mutex> lock(mu_);
        cv_.wait(lock, [this] { return !queue_.empty(); });
        c = std::move(queue_.front());
        queue_.pop_front();
        queuedMs_ -= c.ms;
      }
      send(c);
    }
  }

 private:
  struct Chunk {
    std::vector<char> pcm;
    int rate = 0;
    unsigned long ms = 0;
  };
  /** More than this queued means Zoom stopped taking audio: newer voice is dropped rather than played late. */
  static constexpr unsigned long kMaxQueuedMs = 2000;
  /** Retry an early frame every few ms, for at most about half a second. */
  static constexpr int kRetryMs = 5;
  static constexpr int kMaxRetries = 100;

  static unsigned long msOf(unsigned int bytes, int rate) { return static_cast<unsigned long>(bytes / 2) * 1000UL / static_cast<unsigned long>(rate); }

  void send(Chunk& c) {
    for (int tries = 0;; tries++) {
      IZoomSDKAudioRawDataSender* s = sender_.load();
      if (!s || !sending_.load()) return lost(c.ms, "Zoom's microphone for Maaya is not on");
      SDKError r = s->send(c.pcm.data(), static_cast<unsigned int>(c.pcm.size()), c.rate, ZoomSDKAudioChannel_Mono);
      if (r == SDKERR_SUCCESS) return heard();
      if (r == SDKERR_TOO_FREQUENT_CALL && tries < kMaxRetries) {
        std::this_thread::sleep_for(std::chrono::milliseconds(kRetryMs));
        continue;
      }
      return lost(c.ms, "Zoom refused Maaya's voice (error " + std::to_string(static_cast<int>(r)) + ")");
    }
  }

  void lost(unsigned long ms, const std::string& why) {
    if (droppedMs_.fetch_add(ms) == 0) logLine("warn", why + ": her voice is not heard");
  }

  void heard() {
    const unsigned long was = droppedMs_.exchange(0);
    if (!was) return;
    logLine("warn", "Maaya's voice reaches Zoom again; " + std::to_string(was) + " ms were not heard");
    // Counted by the bot (voice metrics), so "no missing audio" is measured per meeting.
    out.event("{\"event\":\"voice_lost\",\"ms\":" + std::to_string(was) + "}");
  }

  std::atomic<IZoomSDKAudioRawDataSender*> sender_{nullptr};
  std::atomic<bool> sending_{false};
  std::mutex mu_;
  std::condition_variable cv_;
  std::deque<Chunk> queue_;
  unsigned long queuedMs_ = 0;
  std::atomic<unsigned long> droppedMs_{0};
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

void stopRaw() {
  if (!rawStarted) return;
  if (IZoomSDKAudioRawDataHelper* helper = GetAudioRawdataHelper()) helper->unSubscribe();
  rawStarted = false;
}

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
    logLine("info", "meeting status " + std::to_string(static_cast<int>(s)) + " result " + std::to_string(result));
    switch (s) {
      case MEETING_STATUS_CONNECTING: status("connecting"); break;
      case MEETING_STATUS_WAITINGFORHOST: status("waiting_host"); break;
      case MEETING_STATUS_IN_WAITING_ROOM: status("waiting_room"); break;
      case MEETING_STATUS_INMEETING: onInMeeting(); break;
      case MEETING_STATUS_RECONNECTING:
        // Zoom lost the connection and is restoring it on its own. The raw audio subscription and the virtual
        // microphone belong to the old connection: they are set up again when the meeting is back (onInMeeting →
        // startRaw), so Maaya hears and speaks again without leaving – before, startRaw saw "already started" and
        // she stayed in the call deaf and mute.
        stopRaw();
        out.event("{\"event\":\"reconnecting\"}");
        break;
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
    // Join from the main loop, after this callback has returned: calling into the SDK from inside its own
    // callback can stall the join on Linux.
    if (ok) g_idle_add([](gpointer) -> gboolean { join(); return G_SOURCE_REMOVE; }, nullptr);
    else finish(1);
  }
  void onLoginReturnWithReason(LOGINSTATUS, IAccountInfo*, LoginFailReason) override {}
  void onLogout() override {}
  void onZoomIdentityExpired() override {}
  void onZoomAuthIdentityExpired() override {}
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

  std::thread([] { mic.run(); }).detach();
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
