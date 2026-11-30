cmake_minimum_required(VERSION 3.16)
project(maaya_zoom_bot CXX)

# The Zoom Meeting SDK for Linux, unpacked (zoom-bot/Dockerfile does it). Licensed by Zoom: never committed.
set(ZOOM_SDK_DIR "" CACHE PATH "Unpacked Zoom Meeting SDK for Linux")
if(NOT ZOOM_SDK_DIR OR NOT EXISTS "${ZOOM_SDK_DIR}/libmeetingsdk.so")
  message(FATAL_ERROR "Set ZOOM_SDK_DIR to the unpacked Zoom Meeting SDK (libmeetingsdk.so not found in '${ZOOM_SDK_DIR}')")
endif()

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

add_executable(zoom-bot src/main.cpp)
target_compile_options(zoom-bot PRIVATE -Wall -Wno-unused-parameter -O2)
# The SDK's own headers and the GLib it ships with (same version it was built against).
target_include_directories(zoom-bot PRIVATE
  src
  "${ZOOM_SDK_DIR}/h"
  "${ZOOM_SDK_DIR}/libglib2/include/glib-2.0"
  "${ZOOM_SDK_DIR}/libglib2/lib/glib-2.0/include")
target_link_libraries(zoom-bot PRIVATE
  "${ZOOM_SDK_DIR}/libmeetingsdk.so"
  "${ZOOM_SDK_DIR}/libglib2/lib/libglib-2.0.so"
  pthread)
# Find the SDK next to the binary at runtime (the image puts both in /app/zoom-native).
set_target_properties(zoom-bot PROPERTIES BUILD_RPATH "$ORIGIN:$ORIGIN/libglib2/lib" INSTALL_RPATH "$ORIGIN:$ORIGIN/libglib2/lib")
