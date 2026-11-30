// GOP-aligned rolling ring buffer for encoded video & audio chunks.
// Ensures any pre-roll snapshot starts cleanly on a video keyframe and covers at least `lookbackMs`.

export class RollingClipBuffer {
  constructor(lookbackMs = 10_000) {
    this.lookbackMs = lookbackMs;
    /** @type {Array<{ startMs: number, chunks: Array<{ track: 'video', type: 'key'|'delta', timeMs: number, data: Uint8Array }> }>} */
    this.videoGops = [];
    /** @type {Array<{ track: 'audio', type: 'key', timeMs: number, data: Uint8Array }>} */
    this.audioChunks = [];
    this.latestMs = 0;
  }

  setLookbackMs(lookbackMs) {
    this.lookbackMs = Math.max(1_000, lookbackMs);
    this._prune();
  }

  clear() {
    this.videoGops = [];
    this.audioChunks = [];
    this.latestMs = 0;
  }

  addVideoChunk(type, timeMs, data) {
    const chunk = { track: 'video', type, timeMs, data };
    if (type === 'key' || this.videoGops.length === 0) {
      this.videoGops.push({ startMs: timeMs, chunks: [chunk] });
    } else {
      this.videoGops[this.videoGops.length - 1].chunks.push(chunk);
    }
    if (timeMs > this.latestMs) this.latestMs = timeMs;
    this._prune();
  }

  addAudioChunk(timeMs, data) {
    if (this.videoGops.length > 0 && timeMs < this.videoGops[0].startMs - 250) {
      return;
    }
    this.audioChunks.push({ track: 'audio', type: 'key', timeMs, data });
    if (timeMs > this.latestMs) this.latestMs = timeMs;
    this._pruneAudioOnlyFallback();
  }

  _prune() {
    if (this.videoGops.length === 0) return;
    const cutoffMs = this.latestMs - this.lookbackMs;

    // Keep at least one GOP starting at or before cutoffMs so the full lookback window is covered.
    while (this.videoGops.length >= 2 && this.videoGops[1].startMs <= cutoffMs) {
      this.videoGops.shift();
    }

    const earliestVideoMs = this.videoGops[0].startMs;
    while (this.audioChunks.length > 0 && this.audioChunks[0].timeMs < earliestVideoMs) {
      this.audioChunks.shift();
    }
  }

  _pruneAudioOnlyFallback() {
    if (this.videoGops.length > 0) return;
    const cutoffMs = this.latestMs - this.lookbackMs - 1_000;
    while (this.audioChunks.length > 0 && this.audioChunks[0].timeMs < cutoffMs) {
      this.audioChunks.shift();
    }
  }

  getStats() {
    if (this.videoGops.length === 0) {
      return {
        bufferedMs: 0,
        gopCount: 0,
        chunkCount: this.audioChunks.length,
        estimatedBytes: 0,
        earliestMs: 0,
        latestMs: 0,
      };
    }

    const earliestMs = this.videoGops[0].startMs;
    let chunkCount = this.audioChunks.length;
    let estimatedBytes = 0;

    for (const gop of this.videoGops) {
      chunkCount += gop.chunks.length;
      for (const c of gop.chunks) estimatedBytes += c.data.byteLength;
    }
    for (const a of this.audioChunks) estimatedBytes += a.data.byteLength;

    return {
      bufferedMs: Math.max(0, this.latestMs - earliestMs),
      gopCount: this.videoGops.length,
      chunkCount,
      estimatedBytes,
      earliestMs,
      latestMs: this.latestMs,
    };
  }

  /**
   * Snapshot the past `requestedLookbackMs` (defaulting to configured `lookbackMs`)
   * aligned cleanly to the nearest video keyframe at or before the target start time.
   */
  snapshotPreRoll(requestedLookbackMs = this.lookbackMs) {
    if (this.videoGops.length === 0) {
      return { baseMs: null, preRollMs: 0, chunks: [] };
    }

    const targetStartMs = this.latestMs - requestedLookbackMs;
    let startIdx = 0;
    for (let i = 0; i < this.videoGops.length; i++) {
      if (this.videoGops[i].startMs <= targetStartMs) {
        startIdx = i;
      } else {
        break;
      }
    }

    const baseMs = this.videoGops[startIdx].startMs;
    const chunks = [];

    for (let i = startIdx; i < this.videoGops.length; i++) {
      for (const c of this.videoGops[i].chunks) {
        chunks.push({
          track: 'video',
          type: c.type,
          timeMs: Math.max(0, c.timeMs - baseMs),
          data: c.data,
        });
      }
    }

    for (const a of this.audioChunks) {
      if (a.timeMs >= baseMs) {
        chunks.push({
          track: 'audio',
          type: 'key',
          timeMs: Math.max(0, a.timeMs - baseMs),
          data: a.data,
        });
      }
    }

    return {
      baseMs,
      preRollMs: Math.max(0, this.latestMs - baseMs),
      chunks,
    };
  }
}
