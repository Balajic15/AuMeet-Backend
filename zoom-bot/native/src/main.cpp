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

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <cstdlib>
#include <deque>
#include <map>
#include <memory>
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
#include "meeting_service_components/meeting_sharing_interface.h"
#include "meeting_service_components/meeting_video_interface.h"
#include "meeting_service_components/meeting_waiting_room_interface.h"
#include "meeting_service_interface.h"
#include "rawdata/rawdata_audio_helper_interface.h"
#include "rawdata/rawdata_renderer_interface.h"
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

/** The number value of "key" in a flat JSON object (0 when missing). */
double jsonNumber(const std::string& json, const std::string& key) {
  size_t k = json.find("\"" + key + "\"");
  if (k == std::string::npos) return 0;
  size_t c = json.find(':', k);
  return c == std::string::npos ? 0 : strtod(json.c_str() + c + 1, nullptr);
}

/** The boolean value of "key" in a flat JSON object (false when missing). */
bool jsonBool(const std::string& json, const std::string& key) {
  size_t k = json.find("\"" + key + "\"");
  if (k == std::string::npos) return false;
  size_t c = json.find(':', k);
  size_t t = json.find_first_not_of(" \t", c + 1);
  return t != std::string::npos && json.compare(t, 4, "true") == 0;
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

const char* roleOf(unsigned int id) {
  IMeetingParticipantsController* pc = meeting ? meeting->GetMeetingParticipantsController() : nullptr;
  IUserInfo* u = pc ? pc->GetUserByUserID(id) : nullptr;
  if (!u) return "none";
  switch (u->GetUserRole()) {
    case USERROLE_HOST: return "host";
    case USERROLE_COHOST: return "cohost";
    default: return "none";
  }
}

void announceUser(unsigned int id) {
  if (id == myId.load()) return;
  out.event("{\"event\":\"user_join\",\"id\":" + std::to_string(id) + ",\"name\":" + frames::quote(nameOf(id)) + ",\"role\":\"" + roleOf(id) + "\"}");
}

/** Everyone's role (host / co-host / none), Maaya's own included: who may direct her, and what she may do. */
void announceRoles() {
  IMeetingParticipantsController* pc = meeting ? meeting->GetMeetingParticipantsController() : nullptr;
  IList<unsigned int>* ids = pc ? pc->GetParticipantsList() : nullptr;
  for (int i = 0; ids && i < ids->GetCount(); i++) {
    unsigned int id = ids->GetItem(i);
    out.event("{\"event\":\"role\",\"id\":" + std::to_string(id) + ",\"role\":\"" + roleOf(id) + "\",\"self\":" + (id == myId.load() ? "true" : "false") + "}");
  }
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

// ---------- video: cameras and shared screens, only those the bot asks for ----------
//
// The bot asks for someone's camera or screen (WATCH) only when the host let Maaya see them. Frames come at most every
// `everyMs` (the bot samples, it does not watch every frame), I420 at 360p for cameras and 720p for screens (text
// must be readable). Subscriptions belong to the connection: dropped on a reconnect and made again afterwards.

struct VideoWant {
  uint32_t userId;
  uint8_t kind;      // 0 camera, 1 screen
  uint32_t source;   // camera: the user; screen: the share source
  int everyMs;
};

class VideoSink : public IZoomSDKRendererDelegate {
 public:
  explicit VideoSink(const VideoWant& w) : want(w) {}
  VideoWant want;
  IZoomSDKRenderer* renderer = nullptr;

  void onRawDataFrameReceived(YUVRawDataI420* d) override {
    if (!d) return;
    const auto now = std::chrono::steady_clock::now();
    if (now - last_ < std::chrono::milliseconds(want.everyMs)) return;
    last_ = now;
    // Rows are as wide as the picture: an odd size cannot be cut down without repacking (Zoom's sizes are even).
    const unsigned int w = d->GetStreamWidth(), h = d->GetStreamHeight();
    if (!w || !h || (w | h) & 1u || w > 4096 || h > 4096 || d->GetBufferLen() < w * h * 3 / 2) return;
    out.video(want.userId, want.kind, static_cast<uint16_t>(w), static_cast<uint16_t>(h), d->GetYBuffer(), d->GetUBuffer(), d->GetVBuffer());
  }
  void onRawDataStatusChanged(RawDataStatus) override {}
  void onRendererBeDestroyed() override { renderer = nullptr; }
  void onShareCursorDataReceived(ZoomSDKShareCursorData) override {}

 private:
  std::chrono::steady_clock::time_point last_{};
};

std::map<std::string, VideoWant> videoWants;                 // main loop only
std::map<std::string, std::unique_ptr<VideoSink>> videoSinks;  // main loop only
bool videoLive = false;  // raw data is running (in the meeting, recording allowed)

std::string videoKey(uint32_t userId, uint8_t kind) { return std::to_string(kind) + ":" + std::to_string(userId); }

void stopVideo(const std::string& key) {
  auto it = videoSinks.find(key);
  if (it == videoSinks.end()) return;
  if (it->second->renderer) {
    it->second->renderer->unSubscribe();
    destroyRenderer(it->second->renderer);
  }
  videoSinks.erase(it);
}

void startVideo(const VideoWant& w) {
  const std::string key = videoKey(w.userId, w.kind);
  stopVideo(key);
  auto sink = std::make_unique<VideoSink>(w);
  IZoomSDKRenderer* r = nullptr;
  if (createRenderer(&r, sink.get()) != SDKERR_SUCCESS || !r) return logLine("warn", "could not create a video renderer");
  sink->renderer = r;
  r->setRawDataResolution(w.kind == 1 ? ZoomSDKResolution_720P : ZoomSDKResolution_360P);
  SDKError e = r->subscribe(w.source, w.kind == 1 ? RAW_DATA_TYPE_SHARE : RAW_DATA_TYPE_VIDEO);
  if (e != SDKERR_SUCCESS) {
    logLine("warn", std::string("could not receive ") + (w.kind == 1 ? "a shared screen" : "a camera") + " (error " + std::to_string(static_cast<int>(e)) + ")");
    destroyRenderer(r);
    return;
  }
  videoSinks[key] = std::move(sink);
}

void dropAllVideo() {
  videoLive = false;
  while (!videoSinks.empty()) stopVideo(videoSinks.begin()->first);
}

void resumeAllVideo() {
  videoLive = true;
  for (auto& [key, w] : videoWants) startVideo(w);
}

gboolean watchNow(gpointer data) {
  std::string* json = static_cast<std::string*>(data);
  VideoWant w{static_cast<uint32_t>(jsonNumber(*json, "userId")), static_cast<uint8_t>(jsonString(*json, "kind") == "screen" ? 1 : 0),
              static_cast<uint32_t>(jsonNumber(*json, "source")), std::max(200, static_cast<int>(jsonNumber(*json, "everyMs")))};
  if (!w.source) w.source = w.userId;
  const std::string key = videoKey(w.userId, w.kind);
  if (jsonBool(*json, "on")) {
    videoWants[key] = w;
    if (videoLive) startVideo(w);
  } else {
    videoWants.erase(key);
    stopVideo(key);
  }
  delete json;
  return G_SOURCE_REMOVE;
}

bool rawStarted = false;

void stopRaw() {
  if (!rawStarted) return;
  if (IZoomSDKAudioRawDataHelper* helper = GetAudioRawdataHelper()) helper->unSubscribe();
  dropAllVideo();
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
  resumeAllVideo();
  announceRoles();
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
  void onHostChangeNotification(unsigned int) override { announceRoles(); }
  void onLowOrRaiseHandStatusChanged(bool low, unsigned int id) override {
    if (id != myId.load()) out.event("{\"event\":\"hand\",\"id\":" + std::to_string(id) + ",\"raised\":" + (low ? "false" : "true") + "}");
  }
  void onCoHostChangeNotification(unsigned int, bool) override { announceRoles(); }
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

// ---------- waiting room and screen shares ----------

std::string waitingName(unsigned int id) {
  IMeetingWaitingRoomController* wr = meeting ? meeting->GetMeetingWaitingRoomController() : nullptr;
  IUserInfo* u = wr ? wr->GetWaitingRoomUserInfoByID(id) : nullptr;
  const zchar_t* n = u ? u->GetUserName() : nullptr;
  return n ? std::string(n) : std::string();
}

void announceWaiting(unsigned int id) {
  out.event("{\"event\":\"waiting_join\",\"id\":" + std::to_string(id) + ",\"name\":" + frames::quote(waitingName(id)) + "}");
}

class WaitingRoomEvents : public IMeetingWaitingRoomEvent {
 public:
  void onWaitingRoomUserJoin(unsigned int id) override { announceWaiting(id); }
  void onWaitingRoomUserLeft(unsigned int id) override { out.event("{\"event\":\"waiting_left\",\"id\":" + std::to_string(id) + "}"); }
  void onWaitingRoomPresetAudioStatusChanged(bool) override {}
  void onWaitingRoomPresetVideoStatusChanged(bool) override {}
  void onCustomWaitingRoomDataUpdated(CustomWaitingRoomData&, IWaitingRoomDataDownloadHandler*) override {}
  void onWaitingRoomUserNameChanged(unsigned int id, const zchar_t*) override { announceWaiting(id); }
  void onWaitingRoomEntranceEnabled(bool on) override { out.event(std::string("{\"event\":\"waiting_room\",\"on\":") + (on ? "true" : "false") + "}"); }
} waitingEvents;

class ShareEvents : public IMeetingShareCtrlEvent {
 public:
  void onSharingStatus(ZoomSDKSharingSourceInfo i) override {
    const bool on = i.status == Sharing_Other_Share_Begin || i.status == Sharing_View_Other_Sharing || i.status == Sharing_Resume;
    const bool off = i.status == Sharing_Other_Share_End;
    if ((!on && !off) || i.userid == myId.load()) return;
    out.event("{\"event\":\"share\",\"id\":" + std::to_string(i.userid) + ",\"source\":" + std::to_string(i.shareSourceID) + ",\"on\":" + (on ? "true" : "false") + "}");
  }
  void onFailedToStartShare() override {}
  void onShareContentNotification(ZoomSDKSharingSourceInfo) override {}
  void onMultiShareSwitchToSingleShareNeedConfirm(IShareSwitchMultiToSingleConfirmHandler*) override {}
  void onShareSettingTypeChangedNotification(ShareSettingType) override {}
  void onSharedVideoEnded() override {}
  void onVideoFileSharePlayError(ZoomSDKVideoFileSharePlayError) override {}
  void onOptimizingShareForVideoClipStatusChanged(ZoomSDKSharingSourceInfo) override {}
} shareEvents;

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
  if (IMeetingShareController* share = meeting->GetMeetingShareController()) share->SetEvent(&shareEvents);
  if (IMeetingWaitingRoomController* wr = meeting->GetMeetingWaitingRoomController()) {
    wr->SetEvent(&waitingEvents);
    IList<unsigned int>* waiting = wr->GetWaitingRoomLst();
    for (int i = 0; waiting && i < waiting->GetCount(); i++) announceWaiting(waiting->GetItem(i));
  }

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

// ---------- host controls (only what the bot asks for; Zoom itself checks that Maaya is host or co-host) ----------

SDKError runControl(const std::string& action, unsigned int user, bool on, const std::string& name) {
  IMeetingParticipantsController* pc = meeting->GetMeetingParticipantsController();
  IMeetingAudioController* audio = meeting->GetMeetingAudioController();
  IMeetingVideoController* video = meeting->GetMeetingVideoController();
  IMeetingWaitingRoomController* wr = meeting->GetMeetingWaitingRoomController();
  IMeetingRecordingController* rec = meeting->GetMeetingRecordingController();
  const SDKError none = SDKERR_MEETING_DONT_SUPPORT_FEATURE;
  // People
  if (action == "mute") return audio ? audio->MuteAudio(user, true) : none;
  if (action == "mute_all") return audio ? audio->MuteAudio(0, true) : none;
  if (action == "ask_unmute") return audio ? audio->UnMuteAudio(user) : none;
  if (action == "ask_all_unmute") return pc ? pc->AskAllToUnmute() : none;
  if (action == "stop_video") return video ? video->StopAttendeeVideo(user) : none;
  if (action == "ask_start_video") return video ? video->AskAttendeeToStartVideo(user) : none;
  if (action == "spotlight") return video ? video->SpotlightVideo(user) : none;
  if (action == "unspotlight") return video ? video->UnSpotlightVideo(user) : none;
  if (action == "unspotlight_all") return video ? video->UnSpotlightAllVideos() : none;
  if (action == "lower_hand") return pc ? pc->LowerHand(user) : none;
  if (action == "lower_all_hands") return pc ? pc->LowerAllHands(false) : none;
  if (action == "rename") return pc ? pc->ChangeUserName(user, name.c_str(), false) : none;
  if (action == "remove") return pc ? pc->ExpelUser(user) : none;
  if (action == "make_host") return pc ? pc->MakeHost(user) : none;
  if (action == "make_cohost") return pc ? pc->AssignCoHost(user) : none;
  if (action == "revoke_cohost") return pc ? pc->RevokeCoHost(user) : none;
  // Waiting room
  if (action == "admit") return wr ? wr->AdmitToMeeting(user) : none;
  if (action == "admit_all") return wr ? wr->AdmitAllToMeeting() : none;
  if (action == "put_in_waiting_room") return wr ? wr->PutInWaitingRoom(user) : none;
  if (action == "remove_from_waiting_room") return wr ? wr->ExpelUser(user) : none;
  if (action == "waiting_room") return wr ? wr->EnableWaitingRoomOnEntry(on) : none;
  // The meeting
  if (action == "lock") return on ? meeting->LockMeeting() : meeting->UnlockMeeting();
  if (action == "mute_on_entry") return audio ? audio->EnableMuteOnEntry(on, true) : none;
  if (action == "allow_unmute_self") return pc ? pc->AllowParticipantsToUnmuteSelf(on) : none;
  if (action == "allow_start_video") return pc ? pc->AllowParticipantsToStartVideo(on) : none;
  if (action == "allow_rename") return pc ? pc->AllowParticipantsToRename(on) : none;
  if (action == "allow_chat") return pc ? pc->AllowParticipantsToChat(on) : none;
  if (action == "allow_whiteboard") return pc ? pc->AllowParticipantsToShareWhiteBoard(on) : none;
  if (action == "recording") return rec ? (on ? rec->StartCloudRecording() : rec->StopCloudRecording()) : none;
  if (action == "pause_recording") return rec ? (on ? rec->PauseCloudRecording() : rec->ResumeCloudRecording()) : none;
  if (action == "end_meeting") return meeting->Leave(END_MEETING);
  return SDKERR_INVALID_PARAMETER;
}

gboolean controlNow(gpointer data) {
  std::string* json = static_cast<std::string*>(data);
  const std::string id = jsonString(*json, "id"), action = jsonString(*json, "action");
  SDKError e = meeting && meeting->GetMeetingStatus() == MEETING_STATUS_INMEETING
                   ? runControl(action, static_cast<unsigned int>(jsonNumber(*json, "userId")), jsonBool(*json, "on"), jsonString(*json, "name"))
                   : SDKERR_NOT_IN_MEETING;
  logLine(e == SDKERR_SUCCESS ? "info" : "warn", "control " + action + ": " + std::to_string(static_cast<int>(e)));
  out.event("{\"event\":\"control\",\"id\":" + frames::quote(id) + ",\"ok\":" + (e == SDKERR_SUCCESS ? "true" : "false") + ",\"code\":" + std::to_string(static_cast<int>(e)) + "}");
  delete json;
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
    } else if (f.type == frames::CONTROL) {
      g_idle_add(controlNow, new std::string(f.payload.begin(), f.payload.end()));
    } else if (f.type == frames::WATCH) {
      g_idle_add(watchNow, new std::string(f.payload.begin(), f.payload.end()));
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
