import { RollingClipBuffer } from './ring-buffer.js';
import { muxWebM } from './webm-muxer.js';

function selectVideoBitrate(width, height) {
  const pixels = width * height;
  if (pixels >= 2560 * 1440) return 6_500_000;
  if (pixels >= 1920 * 1080) return 4_500_000;
  if (pixels >= 1280 * 720) return 2_800_000;
  return 1_600_000;
}

async function getSupportedVideoConfigs(width, height) {
  const bitrate = selectVideoBitrate(width, height);
  const candidates = [
    { codec: 'vp8', hardwareAcceleration: 'no-preference', latencyMode: 'realtime' },
    { codec: 'vp8', hardwareAcceleration: 'prefer-software', latencyMode: 'realtime' },
    { codec: 'vp8', hardwareAcceleration: 'prefer-software' },
    { codec: 'vp09.00.10.08', hardwareAcceleration: 'no-preference', latencyMode: 'realtime' },
  ];

  const supported = [];
  for (const cand of candidates) {
    const cfg = { ...cand, width, height, bitrate, framerate: 30 };
    try {
      const res = await VideoEncoder.isConfigSupported(cfg);
      if (res.supported) supported.push(cfg);
    } catch {
      // try next candidate
    }
  }
  if (supported.length === 0) {
    supported.push({ codec: 'vp8', width, height, bitrate, framerate: 30 });
  }
  return supported;
}

export class TabRecorderEngine {
  /**
   * @param {Object} callbacks
   * @param {(state: Object) => void} callbacks.onStateChange
   * @param {(clip: Object) => void} callbacks.onClipReady
   * @param {(err: Error) => void} callbacks.onError
   */
  constructor({ onStateChange, onClipReady, onError }) {
    this.onStateChange = onStateChange;
    this.onClipReady = onClipReady;
    this.onError = onError;

    this.lookbackSeconds = 10;
    this.ringBuffer = new RollingClipBuffer(this.lookbackSeconds * 1000);

    this.stream = null;
    this.status = 'idle'; // 'idle' | 'buffering' | 'capturing'
    this.videoEncoder = null;
    this.audioEncoder = null;
    this.videoReader = null;
    this.audioReader = null;
    this.keepaliveTimer = null;
    this.statsTimer = null;

    this.videoMeta = null;
    this.audioMeta = null;
    this.videoCodec = 'vp8';

    this.videoEpochOffsetMs = null;
    this.audioEpochOffsetMs = null;
    this.lastEncodedVideoRawUs = null;
    this.lastKeyframeRawUs = null;
    this.lastFrameWallMs = 0;
    this.latestFrame = null;

    this.activeCapture = null;
    this.demoCleanup = null;
    this.sourceLabel = 'Browser Tab';
    this.hasAudio = false;
    this.framesEncoded = 0;
  }

  static isSupported() {
    return (
      typeof navigator !== 'undefined' &&
      Boolean(navigator.mediaDevices?.getDisplayMedia) &&
      typeof MediaStreamTrackProcessor !== 'undefined' &&
      typeof VideoEncoder !== 'undefined' &&
      typeof AudioEncoder !== 'undefined'
    );
  }

  setLookbackSeconds(seconds) {
    this.lookbackSeconds = Math.max(2, Math.min(120, Number(seconds) || 10));
    this.ringBuffer.setLookbackMs(this.lookbackSeconds * 1000);
    this._emitState();
  }

  getSnapshotState() {
    const stats = this.ringBuffer.getStats();
    const nowWallMs = performance.now();
    const captureElapsedMs = this.activeCapture
      ? Math.max(0, nowWallMs - this.activeCapture.capturePressedWallMs)
      : 0;
    const captureTotalMs = this.activeCapture
      ? this.activeCapture.preRollMs + captureElapsedMs
      : 0;

    return {
      status: this.status,
      lookbackSeconds: this.lookbackSeconds,
      bufferedSeconds: stats.bufferedMs / 1000,
      bufferFillRatio: Math.min(1, stats.bufferedMs / (this.lookbackSeconds * 1000)),
      estimatedMemoryBytes: stats.estimatedBytes,
      gopCount: stats.gopCount,
      resolution: this.videoMeta ? `${this.videoMeta.width}×${this.videoMeta.height}` : null,
      videoCodec: this.videoCodec,
      hasAudio: this.hasAudio,
      sourceLabel: this.sourceLabel,
      framesEncoded: this.framesEncoded,
      captureElapsedMs,
      captureTotalMs,
      capturePreRollMs: this.activeCapture ? this.activeCapture.preRollMs : 0,
    };
  }

  _emitState() {
    this.onStateChange?.(this.getSnapshotState());
  }

  async startMonitoring() {
    if (!TabRecorderEngine.isSupported()) {
      throw new Error(
        'This browser does not support WebCodecs + MediaStreamTrackProcessor. Please open in Chrome or Edge.'
      );
    }

    if (this.demoCleanup) {
      try { this.demoCleanup(); } catch {}
      this.demoCleanup = null;
    }

    if (this.stream) {
      await this.stopMonitoring();
    }

    const attempts = [
      {
        video: { frameRate: { ideal: 30, max: 60 }, displaySurface: 'browser' },
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
        preferCurrentTab: false,
        selfBrowserSurface: 'exclude',
        systemAudio: 'include',
      },
      { video: true, audio: true },
      { video: true },
    ];

    let stream = null;
    let lastErr = null;
    for (const constraints of attempts) {
      try {
        stream = await navigator.mediaDevices.getDisplayMedia(constraints);
        break;
      } catch (err) {
        lastErr = err;
        if (err?.name === 'NotAllowedError' || err?.name === 'AbortError' || err?.name === 'NotSupportedError') {
          throw err;
        }
      }
    }

    if (!stream) {
      throw lastErr || new Error('Could not start screen/tab capture.');
    }

    return this._attachStream(stream);
  }

  /**
   * Starts a live animated canvas + WebAudio stream using the exact same WebCodecs
   * rolling buffer pipeline (useful when embedded webviews block getDisplayMedia).
   */
  async startDemoMonitoring() {
    if (!TabRecorderEngine.isSupported()) {
      throw new Error(
        'This browser does not support WebCodecs + MediaStreamTrackProcessor. Please open in Chrome or Edge.'
      );
    }

    if (this.demoCleanup) {
      try { this.demoCleanup(); } catch {}
      this.demoCleanup = null;
    }

    if (this.stream) {
      await this.stopMonitoring();
    }

    const canvas = document.createElement('canvas');
    canvas.width = 960;
    canvas.height = 540;
    const ctx = canvas.getContext('2d');
    const startMs = performance.now();

    const drawFrame = () => {
      const elapsedSec = (performance.now() - startMs) / 1000;
      ctx.fillStyle = '#090e1a';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      // Subtle animated grid
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.12)';
      ctx.lineWidth = 1;
      for (let x = 0; x < canvas.width; x += 60) {
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, canvas.height);
        ctx.stroke();
      }
      for (let y = 0; y < canvas.height; y += 60) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(canvas.width, y);
        ctx.stroke();
      }

      // Orbiting pulse marker
      const angle = elapsedSec * 2.1;
      const cx = canvas.width / 2 + Math.cos(angle) * 220;
      const cy = canvas.height / 2 + Math.sin(angle * 1.4) * 110;
      ctx.fillStyle = '#38bdf8';
      ctx.beginPath();
      ctx.arc(cx, cy, 22, 0, Math.PI * 2);
      ctx.fill();

      // Big live clock so the -10s pre-roll timestamp is visibly verifiable in recorded clips
      ctx.fillStyle = '#eef2f9';
      ctx.font = 'bold 64px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'center';
      ctx.fillText(`T + ${elapsedSec.toFixed(1)}s`, canvas.width / 2, canvas.height / 2 + 12);

      ctx.fillStyle = '#94a3b8';
      ctx.font = '22px Inter, system-ui, sans-serif';
      ctx.fillText('Live Demo Tab Stream • Rolling 10s Buffer Test', canvas.width / 2, canvas.height / 2 + 64);
    };

    drawFrame();
    const drawTimer = setInterval(drawFrame, 33);
    const stream = canvas.captureStream(30);

    let audioCtx = null;
    let oscTimer = null;
    try {
      audioCtx = new AudioContext({ sampleRate: 48000 });
      const dest = audioCtx.createMediaStreamDestination();
      const gain = audioCtx.createGain();
      gain.gain.value = 0.0;
      const osc = audioCtx.createOscillator();
      osc.frequency.value = 520;
      osc.connect(gain);
      gain.connect(dest);
      osc.start();

      // Soft tick once per second
      oscTimer = setInterval(() => {
        const t = audioCtx.currentTime;
        gain.gain.setValueAtTime(0.06, t);
        gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.08);
      }, 1000);

      for (const track of dest.stream.getAudioTracks()) {
        stream.addTrack(track);
      }
    } catch {
      // Video-only demo fallback if AudioContext is blocked
    }

    this.demoCleanup = () => {
      clearInterval(drawTimer);
      clearInterval(oscTimer);
      if (audioCtx) {
        try { audioCtx.close(); } catch {}
      }
    };

    return this._attachStream(stream, 'Live Demo Stream');
  }

  _attachStream(stream, overrideLabel = null) {
    this.stream = stream;

    const videoTrack = stream.getVideoTracks()[0];
    const audioTrack = stream.getAudioTracks()[0] || null;
    this.hasAudio = Boolean(audioTrack);

    const settings = videoTrack.getSettings?.() || {};
    this.sourceLabel =
      overrideLabel ||
      videoTrack.label ||
      (settings.displaySurface === 'browser' ? 'Selected Tab' : 'Captured Surface');

    this.ringBuffer.clear();
    this.ringBuffer.setLookbackMs(this.lookbackSeconds * 1000);
    this.videoEpochOffsetMs = null;
    this.audioEpochOffsetMs = null;
    this.lastEncodedVideoRawUs = null;
    this.lastKeyframeRawUs = null;
    this.lastFrameWallMs = 0;
    this.framesEncoded = 0;
    this.videoMeta = null;
    this.audioMeta = null;

    videoTrack.addEventListener('ended', () => {
      this._handleStreamEnded();
    }, { once: true });

    this.status = 'buffering';
    this._emitState();

    // Start video + audio track pipelines
    this._startVideoPipeline(videoTrack).catch((err) => this.onError?.(err));
    if (audioTrack) {
      this._startAudioPipeline(audioTrack).catch((err) => {
        console.warn('Audio pipeline unavailable; continuing with video only:', err);
        this.hasAudio = false;
      });
    }

    // 1Hz keepalive so static tabs still produce clean 1s GOPs for accurate -10s pre-roll
    this.keepaliveTimer = setInterval(() => {
      this._tickKeepalive();
    }, 1000);

    // UI stats refresh (10Hz when focused; throttled cleanly in background without affecting media)
    this.statsTimer = setInterval(() => {
      this._emitState();
    }, 100);

    return stream;
  }

  async _startVideoPipeline(videoTrack) {
    const processor = new MediaStreamTrackProcessor({ track: videoTrack });
    const reader = processor.readable.getReader();
    this.videoReader = reader;

    const configQueueRef = { list: [], index: 0, width: 0, height: 0 };

    const configureAt = (idx) => {
      if (this.videoEncoder && this.videoEncoder.state !== 'closed') {
        try { this.videoEncoder.close(); } catch {}
      }
      const cfg = configQueueRef.list[idx];
      this.videoCodec = cfg.codec;
      this.videoMeta = { codec: cfg.codec, width: configQueueRef.width, height: configQueueRef.height };
      this.lastKeyframeRawUs = null;

      this.videoEncoder = new VideoEncoder({
        output: (chunk) => {
          const rawMs = chunk.timestamp / 1000;
          const timeMs = rawMs + (this.videoEpochOffsetMs ?? 0);
          const buf = new Uint8Array(chunk.byteLength);
          chunk.copyTo(buf);

          this.ringBuffer.addVideoChunk(chunk.type, timeMs, buf);
          this._appendToActiveCapture('video', chunk.type, timeMs, buf);
          this.framesEncoded++;
        },
        error: (err) => {
          const nextIdx = configQueueRef.index + 1;
          if (this.status !== 'idle' && nextIdx < configQueueRef.list.length) {
            console.warn(`VideoEncoder failed with ${cfg.codec} (${cfg.hardwareAcceleration || 'default'}), trying fallback:`, err);
            configQueueRef.index = nextIdx;
            try {
              configureAt(nextIdx);
              return;
            } catch {}
          }
          this.onError?.(new Error(`VideoEncoder (${cfg.codec}): ${err?.message || err}`));
        },
      });

      this.videoEncoder.configure(cfg);
    };

    const initEncoder = async (width, height) => {
      if (this.videoEncoder && this.videoEncoder.state !== 'closed') {
        try { await this.videoEncoder.flush(); } catch {}
        try { this.videoEncoder.close(); } catch {}
      }

      const safeWidth = Math.max(2, width & ~1);
      const safeHeight = Math.max(2, height & ~1);
      configQueueRef.width = safeWidth;
      configQueueRef.height = safeHeight;
      configQueueRef.list = await getSupportedVideoConfigs(safeWidth, safeHeight);
      configQueueRef.index = 0;

      if (this.status === 'idle') return;
      configureAt(0);
    };

    try {
      while (true) {
        const { value: frame, done } = await reader.read();
        if (done || !frame) break;

        const nowWallMs = performance.now();
        if (this.videoEpochOffsetMs === null) {
          this.videoEpochOffsetMs = nowWallMs - frame.timestamp / 1000;
        }

        const fw = frame.displayWidth || frame.codedWidth;
        const fh = frame.displayHeight || frame.codedHeight;
        if (!this.videoMeta || this.videoMeta.width !== (fw & ~1) || this.videoMeta.height !== (fh & ~1)) {
          await initEncoder(fw, fh);
          if (this.status === 'idle') {
            try { frame.close(); } catch {}
            break;
          }
          this.lastKeyframeRawUs = null;
        }

        // Keep a cloned reference for static-tab keepalive
        if (this.latestFrame) {
          try { this.latestFrame.close(); } catch {}
        }
        try {
          this.latestFrame = frame.clone();
        } catch {
          this.latestFrame = null;
        }
        this.lastFrameWallMs = nowWallMs;

        // Ensure strictly monotonic timestamps
        let encodeFrame = frame;
        let clonedForTs = false;
        if (this.lastEncodedVideoRawUs !== null && frame.timestamp <= this.lastEncodedVideoRawUs) {
          const fixedTs = this.lastEncodedVideoRawUs + 1000;
          encodeFrame = new VideoFrame(frame, { timestamp: fixedTs });
          clonedForTs = true;
        }

        const rawTs = encodeFrame.timestamp;
        const needKey =
          this.lastKeyframeRawUs === null || rawTs - this.lastKeyframeRawUs >= 1_000_000;

        if (this.videoEncoder && this.videoEncoder.state === 'configured' && this.videoEncoder.encodeQueueSize < 8) {
          this.videoEncoder.encode(encodeFrame, { keyFrame: needKey });
          this.lastEncodedVideoRawUs = rawTs;
          if (needKey) this.lastKeyframeRawUs = rawTs;
        }

        if (clonedForTs) {
          try { encodeFrame.close(); } catch {}
        }
        try { frame.close(); } catch {}
      }
    } catch (err) {
      if (this.status !== 'idle') {
        this.onError?.(err);
      }
    }
  }

  async _startAudioPipeline(audioTrack) {
    const processor = new MediaStreamTrackProcessor({ track: audioTrack });
    const reader = processor.readable.getReader();
    this.audioReader = reader;

    try {
      while (true) {
        const { value: audioData, done } = await reader.read();
        if (done || !audioData) break;

        const nowWallMs = performance.now();
        if (this.audioEpochOffsetMs === null) {
          this.audioEpochOffsetMs = nowWallMs - audioData.timestamp / 1000;
        }

        if (!this.audioEncoder) {
          const channels = Math.max(1, Math.min(2, audioData.numberOfChannels || 2));
          const sampleRate = audioData.sampleRate || 48000;
          const audioCfg = {
            codec: 'opus',
            sampleRate,
            numberOfChannels: channels,
            bitrate: 128_000,
          };

          let audioSupported = true;
          try {
            const res = await AudioEncoder.isConfigSupported(audioCfg);
            audioSupported = Boolean(res.supported);
          } catch {
            audioSupported = false;
          }
          if (!audioSupported) {
            this.hasAudio = false;
            try { audioData.close(); } catch {}
            break;
          }

          this.audioMeta = {
            sampleRate,
            numberOfChannels: channels,
            description: null,
          };

          this.audioEncoder = new AudioEncoder({
            output: (chunk, meta) => {
              if (meta?.decoderConfig?.description && !this.audioMeta.description) {
                this.audioMeta.description = new Uint8Array(meta.decoderConfig.description);
              }
              const timeMs = chunk.timestamp / 1000 + (this.audioEpochOffsetMs ?? 0);
              const buf = new Uint8Array(chunk.byteLength);
              chunk.copyTo(buf);

              this.ringBuffer.addAudioChunk(timeMs, buf);
              this._appendToActiveCapture('audio', 'key', timeMs, buf);
            },
            error: (err) => {
              console.warn('AudioEncoder error; degrading to video only:', err);
              this.hasAudio = false;
              try { this.audioEncoder?.close(); } catch {}
              this.audioEncoder = null;
            },
          });

          this.audioEncoder.configure(audioCfg);
        }

        if (this.audioEncoder && this.audioEncoder.state === 'configured' && this.audioEncoder.encodeQueueSize < 16) {
          this.audioEncoder.encode(audioData);
        }

        try { audioData.close(); } catch {}
      }
    } catch (err) {
      if (this.status !== 'idle') {
        this.onError?.(err);
      }
    }
  }

  _tickKeepalive() {
    if (this.status === 'idle' || !this.latestFrame || !this.videoEncoder) return;
    if (this.videoEncoder.state !== 'configured' || this.videoEncoder.encodeQueueSize >= 4) return;

    const nowWallMs = performance.now();
    const elapsedMs = nowWallMs - this.lastFrameWallMs;
    if (elapsedMs < 950 || this.lastEncodedVideoRawUs === null) return;

    try {
      const nextRawUs = this.lastEncodedVideoRawUs + Math.round(elapsedMs * 1000);
      const clone = new VideoFrame(this.latestFrame, { timestamp: nextRawUs });
      this.videoEncoder.encode(clone, { keyFrame: true });
      clone.close();
      this.lastEncodedVideoRawUs = nextRawUs;
      this.lastKeyframeRawUs = nextRawUs;
      this.lastFrameWallMs = nowWallMs;
    } catch {
      // Ignore if frame was closed during teardown
    }
  }

  _appendToActiveCapture(track, type, timeMs, data) {
    if (!this.activeCapture) return;

    if (this.activeCapture.baseMs === null) {
      if (track !== 'video' || type !== 'key') return;
      this.activeCapture.baseMs = timeMs;
    }

    this.activeCapture.chunks.push({
      track,
      type,
      timeMs: Math.max(0, timeMs - this.activeCapture.baseMs),
      data,
    });
  }

  /**
   * Starts an ongoing recording anchored `lookbackSeconds` (default 10s) in the past,
   * continuing forward until `stopCapture()` is called.
   */
  startCapture() {
    if (this.status !== 'buffering') return;

    const snapshot = this.ringBuffer.snapshotPreRoll(this.lookbackSeconds * 1000);
    this.activeCapture = {
      baseMs: snapshot.baseMs,
      preRollMs: snapshot.preRollMs,
      capturePressedWallMs: performance.now(),
      createdAt: new Date(),
      chunks: [...snapshot.chunks],
    };

    this.status = 'capturing';
    this._emitState();
  }

  /**
   * Stops the active capture, muxes [T_capture - 10s .. T_stop] into a WebM clip,
   * and keeps the background rolling buffer running seamlessly.
   */
  async stopCapture() {
    if (!this.activeCapture) return null;

    const cap = this.activeCapture;
    this.activeCapture = null;
    if (this.status === 'capturing') {
      this.status = 'buffering';
    }
    this._emitState();

    // Wait briefly so any frames currently in encoder queue flush into chunks?
    // Since activeCapture is already detached, let's build directly from cap.chunks.
    if (!cap.chunks.length || !this.videoMeta) {
      throw new Error('No video frames were captured yet. Please wait a moment and try again.');
    }

    const liveMs = Math.max(0, performance.now() - cap.capturePressedWallMs);
    const clip = this._buildClipResult(cap.chunks, cap.preRollMs, liveMs, cap.createdAt, 'Capture');
    this.onClipReady?.(clip);
    return clip;
  }

  cancelCapture() {
    if (!this.activeCapture) return;
    this.activeCapture = null;
    if (this.status === 'capturing') {
      this.status = 'buffering';
    }
    this._emitState();
  }

  /**
   * Immediately saves just the past `lookbackSeconds` (10s) as a finished clip without
   * interrupting the ongoing rolling buffer or any active capture.
   */
  saveInstantClip() {
    if (this.status === 'idle') return null;

    const snapshot = this.ringBuffer.snapshotPreRoll(this.lookbackSeconds * 1000);
    if (!snapshot.chunks.length || !this.videoMeta) {
      throw new Error('Buffer is still warming up. Wait a second for the first frames.');
    }

    const clip = this._buildClipResult(
      snapshot.chunks,
      snapshot.preRollMs,
      0,
      new Date(),
      'Instant Clip'
    );
    this.onClipReady?.(clip);
    return clip;
  }

  _buildClipResult(chunks, preRollMs, liveMs, createdAt, modeLabel) {
    const hasAudioChunks = chunks.some((c) => c.track === 'audio');
    const webmBytes = muxWebM({
      video: this.videoMeta,
      audio: hasAudioChunks && this.audioMeta ? this.audioMeta : null,
      chunks,
    });

    const blob = new Blob([webmBytes], { type: 'video/webm' });
    const lastTimeMs = chunks.reduce((m, c) => Math.max(m, c.timeMs), 0);

    return {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      blob,
      url: URL.createObjectURL(blob),
      sizeBytes: blob.size,
      durationMs: Math.max(lastTimeMs, preRollMs + liveMs),
      preRollMs,
      liveMs,
      width: this.videoMeta.width,
      height: this.videoMeta.height,
      hasAudio: hasAudioChunks,
      createdAt,
      modeLabel,
      sourceLabel: this.sourceLabel,
    };
  }

  async _handleStreamEnded() {
    // Auto-save active capture if user stopped sharing via browser's native bar
    if (this.activeCapture) {
      try {
        await this.stopCapture();
      } catch (err) {
        this.onError?.(err);
      }
    }
    await this.stopMonitoring();
  }

  async stopMonitoring() {
    clearInterval(this.keepaliveTimer);
    clearInterval(this.statsTimer);
    this.keepaliveTimer = null;
    this.statsTimer = null;

    if (this.activeCapture) {
      this.activeCapture = null;
    }

    this.status = 'idle';

    try { await this.videoReader?.cancel(); } catch {}
    try { await this.audioReader?.cancel(); } catch {}
    this.videoReader = null;
    this.audioReader = null;

    if (this.videoEncoder && this.videoEncoder.state !== 'closed') {
      try { await this.videoEncoder.flush(); } catch {}
      try { this.videoEncoder.close(); } catch {}
    }
    if (this.audioEncoder && this.audioEncoder.state !== 'closed') {
      try { await this.audioEncoder.flush(); } catch {}
      try { this.audioEncoder.close(); } catch {}
    }
    this.videoEncoder = null;
    this.audioEncoder = null;

    if (this.latestFrame) {
      try { this.latestFrame.close(); } catch {}
      this.latestFrame = null;
    }

    if (this.demoCleanup) {
      try { this.demoCleanup(); } catch {}
      this.demoCleanup = null;
    }

    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        try { track.stop(); } catch {}
      }
      this.stream = null;
    }

    this.ringBuffer.clear();
    this._emitState();
  }
}
