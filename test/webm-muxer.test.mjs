import test from 'node:test';
import assert from 'node:assert/strict';
import { muxWebM, encodeUint, encodeVintSize } from '../public/webm-muxer.js';

function readVintSize(bytes, offset) {
  const first = bytes[offset];
  let len = 1;
  let mask = 0x80;
  while (len <= 8 && (first & mask) === 0) {
    len++;
    mask >>= 1;
  }
  let val = BigInt(first & (mask - 1));
  for (let i = 1; i < len; i++) {
    val = (val << 8n) | BigInt(bytes[offset + i]);
  }
  return { value: Number(val), length: len };
}

test('encodeUint and encodeVintSize encode boundary values cleanly', () => {
  assert.deepEqual([...encodeUint(0)], [0]);
  assert.deepEqual([...encodeUint(255)], [255]);
  assert.deepEqual([...encodeUint(256)], [1, 0]);

  assert.deepEqual([...encodeVintSize(5)], [0x85]);
  assert.deepEqual([...encodeVintSize(126)], [0xfe]);
  assert.deepEqual([...encodeVintSize(127)], [0x40, 0x7f]);
});

test('muxWebM builds valid EBML header, Segment, Tracks, Clusters, and Cues for video+audio', () => {
  const chunks = [
    { track: 'video', type: 'key', timeMs: 0, data: new Uint8Array([1, 2, 3, 4]) },
    { track: 'audio', type: 'key', timeMs: 10, data: new Uint8Array([9, 8]) },
    { track: 'video', type: 'delta', timeMs: 33, data: new Uint8Array([5, 6, 7]) },
    { track: 'video', type: 'key', timeMs: 1000, data: new Uint8Array([10, 11, 12]) },
    { track: 'video', type: 'delta', timeMs: 45000, data: new Uint8Array([13, 14]) },
  ];

  const webm = muxWebM({
    video: { codec: 'vp8', width: 1280, height: 720 },
    audio: { sampleRate: 48000, numberOfChannels: 2 },
    chunks,
  });

  // Starts with EBML Header ID 0x1A 0x45 0xDF 0xA3
  assert.deepEqual([...webm.slice(0, 4)], [0x1a, 0x45, 0xdf, 0xa3]);

  // Read EBML header size and verify Segment ID 0x18 0x53 0x80 0x67 immediately follows
  const ebmlSize = readVintSize(webm, 4);
  const segOffset = 4 + ebmlSize.length + ebmlSize.value;
  assert.deepEqual([...webm.slice(segOffset, segOffset + 4)], [0x18, 0x53, 0x80, 0x67]);

  // Segment size matches remaining bytes
  const segSize = readVintSize(webm, segOffset + 4);
  assert.equal(segOffset + 4 + segSize.length + segSize.value, webm.byteLength);

  // Contains OpusHead and V_VP8 and A_OPUS markers
  const ascii = new TextDecoder('latin1').decode(webm);
  assert.ok(ascii.includes('webm'));
  assert.ok(ascii.includes('V_VP8'));
  assert.ok(ascii.includes('A_OPUS'));
  assert.ok(ascii.includes('OpusHead'));
});

test('muxWebM handles video-only streams without audio', () => {
  const webm = muxWebM({
    video: { codec: 'vp09.00.10.08', width: 1920, height: 1080 },
    audio: null,
    chunks: [
      { track: 'video', type: 'key', timeMs: 0, data: new Uint8Array([0xaa, 0xbb]) },
      { track: 'video', type: 'delta', timeMs: 500, data: new Uint8Array([0xcc]) },
    ],
  });

  const ascii = new TextDecoder('latin1').decode(webm);
  assert.ok(ascii.includes('V_VP9'));
  assert.ok(!ascii.includes('A_OPUS'));
});
