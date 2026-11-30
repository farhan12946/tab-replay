import test from 'node:test';
import assert from 'node:assert/strict';
import { RollingClipBuffer } from '../public/ring-buffer.js';

test('RollingClipBuffer keeps at least 10 seconds starting on a keyframe', () => {
  const buf = new RollingClipBuffer(10_000);

  // Simulate 15 seconds of 1-second GOPs (keyframe every 1000ms + delta at +500ms)
  for (let sec = 0; sec <= 15; sec++) {
    const t = sec * 1000;
    buf.addVideoChunk('key', t, new Uint8Array([sec, 0]));
    buf.addAudioChunk(t + 20, new Uint8Array([sec, 1]));
    buf.addVideoChunk('delta', t + 500, new Uint8Array([sec, 2]));
    buf.addAudioChunk(t + 520, new Uint8Array([sec, 3]));
  }

  // Latest is 15520ms. Cutoff is 5520ms -> GOP starting at 5000ms must remain as first GOP.
  const stats = buf.getStats();
  assert.equal(stats.earliestMs, 5000);
  assert.ok(stats.bufferedMs >= 10_000);

  const snap = buf.snapshotPreRoll(10_000);
  assert.equal(snap.baseMs, 5000);
  assert.ok(snap.preRollMs >= 10_000);

  const videoChunks = snap.chunks.filter((c) => c.track === 'video');
  assert.equal(videoChunks[0].type, 'key');
  assert.equal(videoChunks[0].timeMs, 0);

  // All audio before baseMs (5000ms) should be excluded
  const audioChunks = snap.chunks.filter((c) => c.track === 'audio');
  assert.ok(audioChunks.every((a) => a.timeMs >= 0));
  assert.equal(audioChunks[0].timeMs, 20);
});

test('RollingClipBuffer handles partial buffer before 10 seconds have elapsed', () => {
  const buf = new RollingClipBuffer(10_000);
  buf.addVideoChunk('key', 1000, new Uint8Array([1]));
  buf.addVideoChunk('delta', 2000, new Uint8Array([2]));
  buf.addVideoChunk('key', 3000, new Uint8Array([3]));

  const snap = buf.snapshotPreRoll(10_000);
  assert.equal(snap.baseMs, 1000);
  assert.equal(snap.preRollMs, 2000);
  assert.equal(snap.chunks.length, 3);
  assert.equal(snap.chunks[0].timeMs, 0);
  assert.equal(snap.chunks[2].timeMs, 2000);
});
