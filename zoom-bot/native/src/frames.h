// Frames between this program and the Maaya bot (agent/src/zoom/protocol.ts – keep in sync):
//   frame = [type: u8][length: u32 LE][payload]
//   to the bot (fd 3):   EVENT 0x01 JSON, AUDIO 0x02 [user id u32][sample rate u32][channels u16][PCM s16le],
//                        VIDEO 0x03 [user id u32][kind u8: 0 camera, 1 screen][width u16][height u16][I420 planes]
//   from the bot (fd 4): CONFIG 0x10 JSON, SPEAK 0x11 [sample rate u32][PCM s16le mono], LEAVE 0x12, CHAT 0x13 JSON,
//                        CONTROL 0x14 JSON (a host control), WATCH 0x15 JSON (start/stop someone's video)
#pragma once

#include <cerrno>
#include <cstdint>
#include <cstring>
#include <mutex>
#include <string>
#include <unistd.h>
#include <vector>

namespace frames {

enum Type : uint8_t { EVENT = 0x01, AUDIO = 0x02, VIDEO = 0x03, CONFIG = 0x10, SPEAK = 0x11, LEAVE = 0x12, CHAT = 0x13, CONTROL = 0x14, WATCH = 0x15 };
/** A 720p shared screen in I420 is 1.4 MB. */
constexpr uint32_t MAX_FRAME_BYTES = 4u << 20;
constexpr int OUT_FD = 3;
constexpr int IN_FD = 4;

inline bool writeAll(int fd, const void* data, size_t len) {
  const char* p = static_cast<const char*>(data);
  while (len > 0) {
    ssize_t n = ::write(fd, p, len);
    if (n < 0) {
      if (errno == EINTR) continue;
      return false;
    }
    p += n;
    len -= static_cast<size_t>(n);
  }
  return true;
}

inline bool readAll(int fd, void* data, size_t len) {
  char* p = static_cast<char*>(data);
  while (len > 0) {
    ssize_t n = ::read(fd, p, len);
    if (n == 0) return false;  // the bot closed the pipe
    if (n < 0) {
      if (errno == EINTR) continue;
      return false;
    }
    p += n;
    len -= static_cast<size_t>(n);
  }
  return true;
}

inline void putU32(std::vector<char>& b, uint32_t v) {
  for (int i = 0; i < 4; i++) b.push_back(static_cast<char>((v >> (8 * i)) & 0xff));
}

inline uint32_t getU32(const char* p) {
  return static_cast<uint32_t>(static_cast<uint8_t>(p[0])) | (static_cast<uint32_t>(static_cast<uint8_t>(p[1])) << 8) |
         (static_cast<uint32_t>(static_cast<uint8_t>(p[2])) << 16) | (static_cast<uint32_t>(static_cast<uint8_t>(p[3])) << 24);
}

/** Thread-safe: SDK callbacks (audio) and the main loop (events) both write. */
class Writer {
 public:
  bool send(Type type, const char* payload, uint32_t len) {
    if (len > MAX_FRAME_BYTES) return false;
    char head[5];
    head[0] = static_cast<char>(type);
    for (int i = 0; i < 4; i++) head[1 + i] = static_cast<char>((len >> (8 * i)) & 0xff);
    std::lock_guard<std::mutex> lock(mu_);
    if (broken_) return false;
    if (!writeAll(OUT_FD, head, 5) || (len && !writeAll(OUT_FD, payload, len))) broken_ = true;
    return !broken_;
  }

  bool event(const std::string& json) { return send(EVENT, json.data(), static_cast<uint32_t>(json.size())); }

  bool audio(uint32_t userId, uint32_t sampleRate, uint16_t channels, const char* pcm, uint32_t len) {
    std::vector<char> b;
    b.reserve(10 + len);
    putU32(b, userId);
    putU32(b, sampleRate);
    b.push_back(static_cast<char>(channels & 0xff));
    b.push_back(static_cast<char>((channels >> 8) & 0xff));
    b.insert(b.end(), pcm, pcm + len);
    return send(AUDIO, b.data(), static_cast<uint32_t>(b.size()));
  }

  /** One video frame, I420 planes packed without row padding. */
  bool video(uint32_t userId, uint8_t kind, uint16_t w, uint16_t h, const char* y, const char* u, const char* v) {
    const size_t ySize = static_cast<size_t>(w) * h, cSize = static_cast<size_t>(w / 2) * (h / 2);
    std::vector<char> b;
    b.reserve(9 + ySize + 2 * cSize);
    putU32(b, userId);
    b.push_back(static_cast<char>(kind));
    b.push_back(static_cast<char>(w & 0xff));
    b.push_back(static_cast<char>((w >> 8) & 0xff));
    b.push_back(static_cast<char>(h & 0xff));
    b.push_back(static_cast<char>((h >> 8) & 0xff));
    b.insert(b.end(), y, y + ySize);
    b.insert(b.end(), u, u + cSize);
    b.insert(b.end(), v, v + cSize);
    return send(VIDEO, b.data(), static_cast<uint32_t>(b.size()));
  }

  bool broken() {
    std::lock_guard<std::mutex> lock(mu_);
    return broken_;
  }

 private:
  std::mutex mu_;
  bool broken_ = false;
};

struct Frame {
  uint8_t type = 0;
  std::vector<char> payload;
};

/** Blocking read of the next frame from the bot; false when the pipe closed or the stream is broken. */
inline bool readFrame(Frame& f) {
  char head[5];
  if (!readAll(IN_FD, head, 5)) return false;
  f.type = static_cast<uint8_t>(head[0]);
  uint32_t len = getU32(head + 1);
  if (len > MAX_FRAME_BYTES) return false;
  f.payload.resize(len);
  return len == 0 || readAll(IN_FD, f.payload.data(), len);
}

/** JSON string literal (UTF-8 passes through; control characters escaped). */
inline std::string quote(const std::string& s) {
  std::string out = "\"";
  for (unsigned char c : s) {
    switch (c) {
      case '"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default:
        if (c < 0x20) {
          char buf[8];
          snprintf(buf, sizeof buf, "\\u%04x", c);
          out += buf;
        } else {
          out += static_cast<char>(c);
        }
    }
  }
  return out + "\"";
}

}  // namespace frames
