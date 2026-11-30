# TabReplay

## What Is It?

TabReplay is a browser-based tool that continuously records whatever is happening in an open browser tab — even when you are looking at a completely different tab or window. At any moment you can press a button to retroactively save the past 10 seconds as a video clip, or start a recording that is anchored 10 seconds in the past and keeps recording forward until you decide to stop.

Think of it like a dashcam for your browser: it is always quietly buffering in the background so you never miss a moment worth saving.

## The Core Problem It Solves

Normally, screen recorders only capture what happens after you press Record. If something unexpected and interesting happens on a tab you were half-watching, you have already missed it. TabReplay solves this by keeping a rolling 10-second memory of everything that happened, so you can capture the past retroactively.

Practical use cases:

- Catching bugs or glitches that you saw but didn't anticipate
- Capturing a funny or interesting moment in a livestream or video without having to plan ahead
- Recording a tab-based presentation or demo from before you knew you needed to record it
- Game streaming / highlight capture directly from a browser game tab
- Developers debugging a web app — capturing the exact sequence of events that caused a crash

## How It Works (Technical Overview)

The entire app runs inside a single browser tab with no server-side processing. Everything happens locally on the user's machine.

### 1. Screen/Tab Capture

When the user clicks "Select Browser Tab to Monitor", the browser shows its native tab/screen picker via the getDisplayMedia API. The user picks any open tab (including tabs they are not currently looking at). The browser streams that tab's video and audio continuously into the app.

Critically, this stream keeps running even when:

- The user switches to another tab
- The TabReplay tab itself goes into the background
- The monitored tab goes idle or shows a static page

### 2. WebCodecs Encoding Pipeline

Raw video frames from the stream are fed into a VideoEncoder (using the VP8 or VP9 codec) and raw audio samples into an AudioEncoder (Opus codec). This is done using the WebCodecs API and MediaStreamTrackProcessor, which are modern browser APIs that allow direct, low-level, high-performance access to encoded media data without needing any browser plugins or native apps.

The encoder is configured to:

- Produce a video keyframe every ~1 second (important for seeking)
- Encode at real-time latency (not quality-optimized, but low-delay)
- Run a 1 Hz "keepalive" tick to keep encoding keyframes even if the monitored tab is static and not sending new frames

### 3. GOP-Aligned Rolling Ring Buffer

Encoded video and audio chunks flow into a custom in-memory rolling ring buffer. The buffer:

- Groups video frames into GOPs (Groups of Pictures — a keyframe plus all delta frames that follow it until the next keyframe)
- Keeps enough GOPs to cover the configured lookback window (default 10 seconds, adjustable up to 60 seconds)
- Always starts a snapshot on a clean video keyframe so saved clips are immediately seekable
- Automatically drops the oldest GOP when the buffer exceeds the configured window
- Keeps audio chunks aligned to match the video window

### 4. WebM Muxer

When the user triggers a capture, a custom zero-dependency EBML/WebM muxer assembles the encoded video and audio chunks into a valid .webm file in memory. The muxer:

- Writes a proper EBML header, Segment, Info (with duration), Tracks, Clusters, Cues, and SeekHead
- Makes the file immediately seekable (Cues index allows jumping to any point)
- Groups frames into 30-second Clusters starting on keyframes
- Outputs a Uint8Array which is turned into a browser Blob URL for in-page playback and download

No FFmpeg, no native binary, no server upload. The whole mux happens client-side in milliseconds.

### 5. Capture Modes

**Capture from -10s & Keep Recording:** When pressed, the app:

- Snapshots all GOP-aligned chunks from the past 10 seconds out of the ring buffer
- Keeps recording new incoming chunks going forward
- When "Stop & Save" is pressed, muxes everything (pre-roll + live recording) into one .webm file

**Instant Clip (-10s):** Immediately snapshots and muxes the past 10 seconds without interrupting the ongoing rolling buffer or any active recording. Zero dead time.

## Tech Stack

| Layer | Technology |
|---|---|
| Tab/Screen Capture | navigator.mediaDevices.getDisplayMedia() |
| Video Encoding | WebCodecs VideoEncoder (VP8 / VP9) |
| Audio Encoding | WebCodecs AudioEncoder (Opus) |
| Frame Pipeline | MediaStreamTrackProcessor |
| Container Format | WebM (EBML), custom zero-dependency muxer |
| UI | Vanilla HTML, CSS, JavaScript (ES Modules) |
| Local Server | Node.js built-in http module |
| Testing | Node.js built-in node:test |
| Dependencies | Zero (no npm packages at runtime) |

## File Structure

```
tab-replay/
│
├── public/                       ← Everything that runs in the browser
│   ├── index.html                ← App shell and UI structure
│   ├── styles.css                ← Dark-theme UI styles
│   ├── app.js                    ← UI controller (event wiring, state rendering, clip list)
│   ├── recorder-engine.js        ← Core engine: stream acquisition, WebCodecs encode, VP8/VP9 fallbacks
│   ├── ring-buffer.js            ← GOP-aligned rolling in-memory pre-roll buffer
│   └── webm-muxer.js             ← Zero-dependency EBML/WebM muxer
│
├── test/
│   ├── webm-muxer.test.mjs       ← Unit tests: EBML encoding, mux output structure
│   └── ring-buffer.test.mjs      ← Unit tests: GOP retention, pre-roll alignment, partial buffer
│
├── server.mjs                    ← Tiny Node.js HTTP file server (serves /public)
├── package.json                  ← Scripts only (no runtime npm dependencies)
└── README.md                     ← This file
```

## Key Features

- Retroactive recording — always keeps the past N seconds buffered, even in background tabs
- Configurable pre-roll window — 5, 10, 15, 30, or 60 seconds
- Background recording — works even when you switch tabs or windows; uses WebCodecs worker-compatible APIs
- Instant Clip — save the past N seconds at any time without stopping the buffer
- Continuous Capture mode — anchor 10s back in time and keep recording forward until you stop
- In-app playback — built-in video player for all captured clips, no external app needed
- Download as .webm — standard video file, plays in Chrome, VLC, etc.
- Pop-out Mini Bar — floating always-on-top capture controller using the Document Picture-in-Picture API so you can trigger captures while viewing other tabs
- Keyboard shortcuts — C to start/stop capture, S for instant clip
- Live Demo Stream — built-in animated canvas + WebAudio test stream to try the full pipeline without needing to pick a real tab
- Zero dependencies — no npm packages at runtime; no bundler; no build step
- Fully local — nothing is uploaded anywhere; all processing happens on-device in the browser

## Browser Compatibility

| Browser | Supported | Notes |
|---|---|---|
| Google Chrome 94+ | ✅ Yes | Recommended |
| Microsoft Edge 94+ | ✅ Yes | Chromium-based, full support |
| Firefox | ❌ No | No WebCodecs / MediaStreamTrackProcessor |
| Safari | ❌ No | No WebCodecs |

Why Chrome/Edge only? The app relies on the WebCodecs API (VideoEncoder, AudioEncoder) and MediaStreamTrackProcessor which as of 2024–2025 are only supported in Chromium-based browsers. These are W3C standards and Firefox/Safari support is in progress.

## How to Run (Step by Step)

### Requirements

- Node.js v18 or later (download from nodejs.org — this is the only thing to install)
- Google Chrome or Microsoft Edge (to open the app)

### Steps

```bash
# 1. Enter the project folder
cd tab-replay
# 2. Start the local server
node server.mjs
# 3. Open in Chrome or Edge
# Navigate to: http://localhost:4173
```

Why not just open index.html directly?

Modern security policies block getDisplayMedia (tab capture) on file:// URLs. The app must be served over HTTP or HTTPS. The included server.mjs handles this locally with a single command.

## API / Architecture Diagram (Text Form)

```
Browser Tab (monitored)
        │
        │  MediaStream (video + audio tracks)
        ▼
 getDisplayMedia()
        │
   ┌────┴─────────────────────────────────────────┐
   │               TabRecorderEngine               │
   │                                               │
   │  MediaStreamTrackProcessor                    │
   │        │ VideoFrame / AudioData               │
   │        ▼                                      │
   │  VideoEncoder (VP8/VP9)   AudioEncoder (Opus) │
   │        │                        │             │
   │        ▼                        ▼             │
   │  EncodedVideoChunk     EncodedAudioChunk       │
   │        │                        │             │
   │        └───────────┬────────────┘             │
   │                    ▼                          │
   │          RollingClipBuffer                    │
   │      (GOP-aligned, N-second window)           │
   │                    │                          │
   │        ┌───────────┴───────────┐              │
   │        │ snapshotPreRoll()     │ appendLive() │
   │        ▼                      ▼              │
   │   Pre-roll chunks      Live capture chunks   │
   │        └───────────┬───────────┘             │
   │                    ▼                         │
   │               muxWebM()                      │
   │         (zero-dependency EBML muxer)          │
   │                    │                         │
   └────────────────────┼─────────────────────────┘
                        │
                 Blob (video/webm)
                        │
              ┌──────────┴──────────┐
              │  In-page <video>    │  Download link
              │  player (playback)  │  (.webm file)
              └─────────────────────┘
```

## Sharing / Deployment

Since TabReplay is a pure static app (no server-side code runs at request time), the public/ folder can be deployed to any static hosting provider:

- Netlify Drop — drag and drop public/ to netlify.com/drop, get instant HTTPS URL
- Vercel — run vercel in the public/ folder
- GitHub Pages — push public/ contents to a repo and enable Pages
- Any web host — upload the contents of public/ to any folder served over HTTPS

Important: Tab capture via getDisplayMedia requires HTTPS in production. All the above providers give free HTTPS. localhost also works for local testing.

## Limitations & Known Constraints

- Chrome/Edge only due to WebCodecs support
- The app captures the tab's visual content and audio — it does not capture system audio from other apps (use "Also share tab audio" in Chrome's picker for in-tab audio)
- The rolling buffer lives in RAM — large resolutions (4K) or long windows (60s) may use significant memory
- Very long recordings (> ~2–3 hours) in a single capture session are not recommended (the WebM cluster structure is designed for typical highlight clips)
- The .webm output plays natively in Chrome, Edge, VLC, and ffmpeg; it may need conversion for older QuickTime/Windows Media Player

## Potential Future Features

- Automatic highlight detection (motion/loudness threshold triggers instant clip)
- Hotkey-based capture without needing the TabReplay tab open
- Export as MP4 (via WebCodecs VP8→H.264 re-encode or ffmpeg.wasm)
- Cloud upload integration (Google Drive, Dropbox)
- Timestamps / annotations overlaid on clips
- Multiple simultaneous tab monitoring

## Author Notes

Built entirely with native browser APIs and Node.js stdlib — no npm packages, no build tools, no bundler. The goal was to prove that high-performance, production-quality video capture and muxing is achievable in a modern browser with zero dependencies.
