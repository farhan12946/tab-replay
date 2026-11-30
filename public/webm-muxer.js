// Minimal, spec-compliant EBML / WebM muxer for WebCodecs EncodedVideoChunk & EncodedAudioChunk.
// Produces seekable .webm files with Info.Duration, Tracks (VP8/VP9 + Opus), Clusters, Cues, and SeekHead.

const textEncoder = new TextEncoder();

function concatBytes(parts) {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

/**
 * Encode an unsigned integer as big-endian bytes (1..8 bytes, minimal length).
 */
export function encodeUint(value) {
  let v = BigInt(value);
  if (v === 0n) return new Uint8Array([0]);
  const bytes = [];
  while (v > 0n) {
    bytes.unshift(Number(v & 0xffn));
    v >>= 8n;
  }
  return new Uint8Array(bytes);
}

/**
 * Encode a 64-bit IEEE-754 float in big-endian.
 */
function encodeFloat64(value) {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setFloat64(0, value, false);
  return new Uint8Array(buf);
}

/**
 * Encode an EBML VINT data size (1..8 bytes, minimal length).
 */
export function encodeVintSize(size) {
  const s = BigInt(size);
  for (let len = 1; len <= 8; len++) {
    const maxVal = (1n << BigInt(7 * len)) - 2n; // reserve all-ones
    if (s <= maxVal) {
      const out = new Uint8Array(len);
      let v = s;
      for (let i = len - 1; i >= 0; i--) {
        out[i] = Number(v & 0xffn);
        v >>= 8n;
      }
      out[0] |= 1 << (8 - len);
      return out;
    }
  }
  throw new Error(`EBML size too large: ${size}`);
}

/**
 * Encode a track number VINT (supports 1..126).
 */
function encodeTrackVint(trackNumber) {
  if (trackNumber < 1 || trackNumber > 126) {
    throw new Error(`Unsupported track number: ${trackNumber}`);
  }
  return new Uint8Array([0x80 | trackNumber]);
}

function ebmlElement(idBytes, payload) {
  const id = idBytes instanceof Uint8Array ? idBytes : new Uint8Array(idBytes);
  const size = encodeVintSize(payload.byteLength);
  return concatBytes([id, size, payload]);
}

function ebmlUint(idBytes, value) {
  return ebmlElement(idBytes, encodeUint(value));
}

function ebmlString(idBytes, str) {
  return ebmlElement(idBytes, textEncoder.encode(str));
}

function ebmlFloat64(idBytes, value) {
  return ebmlElement(idBytes, encodeFloat64(value));
}

/**
 * Build standard 19-byte OpusHead CodecPrivate if AudioEncoder didn't emit one.
 */
function buildDefaultOpusHead(sampleRate = 48000, channels = 2) {
  const buf = new ArrayBuffer(19);
  const u8 = new Uint8Array(buf);
  const dv = new DataView(buf);
  u8.set(textEncoder.encode('OpusHead'), 0);
  u8[8] = 1; // version
  u8[9] = channels;
  dv.setUint16(10, 312, true); // pre-skip (6.5ms @ 48kHz)
  dv.setUint32(12, sampleRate, true);
  dv.setInt16(16, 0, true); // output gain
  u8[18] = 0; // channel mapping family 0
  return u8;
}

function buildEbmlHeader() {
  return ebmlElement([0x1a, 0x45, 0xdf, 0xa3], concatBytes([
    ebmlUint([0x42, 0x86], 1),      // EBMLVersion
    ebmlUint([0x42, 0xf7], 1),      // EBMLReadVersion
    ebmlUint([0x42, 0xf2], 4),      // EBMLMaxIDLength
    ebmlUint([0x42, 0xf3], 8),      // EBMLMaxSizeLength
    ebmlString([0x42, 0x82], 'webm'), // DocType
    ebmlUint([0x42, 0x87], 2),      // DocTypeVersion
    ebmlUint([0x42, 0x85], 2),      // DocTypeReadVersion
  ]));
}

function buildInfo(durationMs) {
  return ebmlElement([0x15, 0x49, 0xa9, 0x66], concatBytes([
    ebmlUint([0x2a, 0xd7, 0xb1], 1_000_000), // TimecodeScale: 1ms
    ebmlString([0x4d, 0x80], 'TabReplay'),
    ebmlString([0x57, 0x41], 'TabReplay'),
    ebmlFloat64([0x44, 0x89], Math.max(0, durationMs)),
  ]));
}

function buildTracks({ video, audio }) {
  const entries = [];

  if (video) {
    const codecId = video.codec.startsWith('vp09') || video.codec.startsWith('vp9')
      ? 'V_VP9'
      : video.codec.startsWith('av01')
        ? 'V_AV1'
        : 'V_VP8';

    entries.push(ebmlElement([0xae], concatBytes([
      ebmlUint([0xd7], 1),       // TrackNumber
      ebmlUint([0x73, 0xc5], 1), // TrackUID
      ebmlUint([0x83], 1),       // TrackType: video
      ebmlString([0x86], codecId),
      ebmlElement([0xe0], concatBytes([
        ebmlUint([0xb0], video.width),
        ebmlUint([0xba], video.height),
      ])),
    ])));
  }

  if (audio) {
    const codecPrivate = audio.description && audio.description.byteLength > 0
      ? new Uint8Array(audio.description)
      : buildDefaultOpusHead(audio.sampleRate, audio.numberOfChannels);

    entries.push(ebmlElement([0xae], concatBytes([
      ebmlUint([0xd7], 2),       // TrackNumber
      ebmlUint([0x73, 0xc5], 2), // TrackUID
      ebmlUint([0x83], 2),       // TrackType: audio
      ebmlString([0x86], 'A_OPUS'),
      ebmlElement([0x63, 0xa2], codecPrivate),
      ebmlUint([0x56, 0xaa], 6_500_000),   // CodecDelay: 6.5ms in ns
      ebmlUint([0x56, 0xbb], 80_000_000),  // SeekPreRoll: 80ms in ns
      ebmlElement([0xe1], concatBytes([
        ebmlFloat64([0xb5], audio.sampleRate),
        ebmlUint([0x9f], audio.numberOfChannels),
      ])),
    ])));
  }

  return ebmlElement([0x16, 0x54, 0xae, 0x6b], concatBytes(entries));
}

function buildSimpleBlock(trackNumber, relativeTimeMs, isKeyframe, payloadBytes) {
  const header = new Uint8Array(4);
  header[0] = encodeTrackVint(trackNumber)[0];
  const dv = new DataView(header.buffer);
  dv.setInt16(1, relativeTimeMs, false);
  header[3] = isKeyframe ? 0x80 : 0x00;

  return ebmlElement([0xa3], concatBytes([header, payloadBytes]));
}

function encodeUint32Fixed(value) {
  const buf = new ArrayBuffer(4);
  new DataView(buf).setUint32(0, value >>> 0, false);
  return new Uint8Array(buf);
}

function buildSeekHead(entries) {
  // Use fixed 4-byte SeekPosition values so SeekHead byteLength never changes across offset calculations.
  const seekItems = entries.map(({ id, position }) =>
    ebmlElement([0x4d, 0xbb], concatBytes([
      ebmlElement([0x53, 0xab], new Uint8Array(id)),
      ebmlElement([0x53, 0xac], encodeUint32Fixed(position)),
    ]))
  );
  return ebmlElement([0x11, 0x4d, 0x9b, 0x74], concatBytes(seekItems));
}

function buildCues(cueEntries) {
  // cueEntries: [{ timeMs, trackNumber, clusterPosition }]
  const points = cueEntries.map(({ timeMs, trackNumber, clusterPosition }) =>
    ebmlElement([0xbb], concatBytes([
      ebmlUint([0xb3], timeMs),
      ebmlElement([0xb7], concatBytes([
        ebmlUint([0xf7], trackNumber),
        ebmlUint([0xf1], clusterPosition),
      ])),
    ]))
  );
  return ebmlElement([0x1c, 0x53, 0xbb, 0x6b], concatBytes(points));
}

/**
 * Mux normalized video & audio chunks into a WebM Blob/Uint8Array.
 *
 * @param {Object} options
 * @param {{ codec: string, width: number, height: number }} options.video
 * @param {{ sampleRate: number, numberOfChannels: number, description?: Uint8Array } | null} [options.audio]
 * @param {Array<{ track: 'video'|'audio', type: 'key'|'delta', timeMs: number, data: Uint8Array }>} options.chunks
 * @returns {Uint8Array}
 */
export function muxWebM({ video, audio = null, chunks }) {
  if (!chunks || chunks.length === 0) {
    throw new Error('Cannot mux WebM with zero chunks.');
  }

  // Sort deterministically by timeMs, with video keyframes before audio at identical ms
  const sorted = [...chunks].sort((a, b) => {
    if (a.timeMs !== b.timeMs) return a.timeMs - b.timeMs;
    if (a.track !== b.track) return a.track === 'video' ? -1 : 1;
    if (a.type !== b.type) return a.type === 'key' ? -1 : 1;
    return 0;
  });

  const lastTimeMs = Math.max(0, sorted[sorted.length - 1].timeMs);
  const durationMs = Math.max(lastTimeMs + 33, 1);

  const infoBytes = buildInfo(durationMs);
  const tracksBytes = buildTracks({ video, audio });

  // Group chunks into clusters.
  // Start a new cluster on every video keyframe (after cluster start) or if relative time >= 30,000ms.
  const clusterGroups = [];
  let currentGroup = null;

  for (const item of sorted) {
    const t = Math.max(0, Math.round(item.timeMs));
    const isVideoKey = item.track === 'video' && item.type === 'key';
    const needNewCluster =
      !currentGroup ||
      (isVideoKey && t > currentGroup.startTimeMs && currentGroup.blocks.length > 0) ||
      (t - currentGroup.startTimeMs >= 30_000);

    if (needNewCluster) {
      currentGroup = {
        startTimeMs: t,
        hasVideoKey: false,
        blocks: [],
      };
      clusterGroups.push(currentGroup);
    }

    if (isVideoKey) {
      currentGroup.hasVideoKey = true;
    }

    const relTime = t - currentGroup.startTimeMs;
    const trackNumber = item.track === 'video' ? 1 : 2;
    const isKey = item.track === 'video' ? item.type === 'key' : true;
    currentGroup.blocks.push(buildSimpleBlock(trackNumber, relTime, isKey, item.data));
  }

  // Build cluster byte arrays
  const clusterBuffers = clusterGroups.map((grp) => ({
    startTimeMs: grp.startTimeMs,
    hasVideoKey: grp.hasVideoKey,
    bytes: ebmlElement([0x1f, 0x43, 0xb6, 0x75], concatBytes([
      ebmlUint([0xe7], grp.startTimeMs),
      ...grp.blocks,
    ])),
  }));

  // Compute exact SeekHead + Cues positions (SeekHead has fixed byte length)
  const placeholderEntries = [
    { id: [0x15, 0x49, 0xa9, 0x66], position: 0 },
    { id: [0x16, 0x54, 0xae, 0x6b], position: 0 },
  ];
  const hasAnyKeyCluster = clusterBuffers.some((c) => c.hasVideoKey);
  if (hasAnyKeyCluster) {
    placeholderEntries.push({ id: [0x1c, 0x53, 0xbb, 0x6b], position: 0 });
  }
  const seekHeadSize = buildSeekHead(placeholderEntries).byteLength;

  const infoPos = seekHeadSize;
  const tracksPos = infoPos + infoBytes.byteLength;
  let cursor = tracksPos + tracksBytes.byteLength;
  const cueEntries = [];
  for (const c of clusterBuffers) {
    if (c.hasVideoKey) {
      cueEntries.push({
        timeMs: c.startTimeMs,
        trackNumber: 1,
        clusterPosition: cursor,
      });
    }
    cursor += c.bytes.byteLength;
  }
  const cuesPos = cursor;
  const cuesBytes = cueEntries.length > 0 ? buildCues(cueEntries) : new Uint8Array(0);

  const seekEntries = [
    { id: [0x15, 0x49, 0xa9, 0x66], position: infoPos },
    { id: [0x16, 0x54, 0xae, 0x6b], position: tracksPos },
  ];
  if (cuesBytes.byteLength > 0) {
    seekEntries.push({ id: [0x1c, 0x53, 0xbb, 0x6b], position: cuesPos });
  }
  const seekHeadBytes = buildSeekHead(seekEntries);

  const segmentBody = concatBytes([
    seekHeadBytes,
    infoBytes,
    tracksBytes,
    ...clusterBuffers.map((c) => c.bytes),
    cuesBytes,
  ]);

  const ebmlHeader = buildEbmlHeader();
  const segment = ebmlElement([0x18, 0x53, 0x80, 0x67], segmentBody);

  return concatBytes([ebmlHeader, segment]);
}
