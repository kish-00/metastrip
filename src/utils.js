/* ==== src/utils.js — shared utilities ==== */

const utf8Decoder = new TextDecoder('utf-8');
const latin1Decoder = new TextDecoder('latin1');
const utf8Encoder = new TextEncoder();

const MAX_INSPECT_BYTES = 64 * 1024 * 1024;
const MAX_WEBM_BUFFER = 512 * 1024 * 1024;
const X_VIDEO_BITRATE = 5000000;
const X_AUDIO_BITRATE = 128000;

const CDN = {
  exifreader: 'https://cdn.jsdelivr.net/npm/exifreader@4.54.0/+esm',
  jszip: 'https://cdn.jsdelivr.net/npm/jszip@3.10.2/+esm',
  pdflib: 'https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/+esm',
  mediabunny: 'https://cdn.jsdelivr.net/npm/mediabunny@1.65.2/+esm',
  mediabunnyAac: 'https://cdn.jsdelivr.net/npm/@mediabunny/aac-encoder@1.66.0/+esm'
};

const libraryCache = new Map();

function loadLibrary(name) {
  if (!libraryCache.has(name)) {
    libraryCache.set(name, import(CDN[name]));
  }
  return libraryCache.get(name);
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatBytes(bytes) {
  if (typeof bytes !== 'number' || Number.isNaN(bytes) || bytes < 0) return '—';
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / Math.pow(1024, i);
  return `${value.toFixed(value >= 100 ? 0 : 2)} ${units[i]}`;
}

function asciiBytes(bytes, offset, length) {
  let out = '';
  const end = Math.min(offset + length, bytes.length);
  for (let i = offset; i < end; i++) out += String.fromCharCode(bytes[i]);
  return out;
}

function bytesEqual(bytes, signature, offset = 0) {
  if (typeof signature === 'string') {
    if (offset + signature.length > bytes.length) return false;
    for (let i = 0; i < signature.length; i++) {
      if (bytes[offset + i] !== signature.charCodeAt(i)) return false;
    }
    return true;
  }
  // Uint8Array signature
  if (offset + signature.length > bytes.length) return false;
  for (let i = 0; i < signature.length; i++) {
    if (bytes[offset + i] !== signature[i]) return false;
  }
  return true;
}

function clampText(value, max = 500) {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function cleanMetadataText(value) {
  return clampText(String(value ?? '').replace(/\0/g, '').trim());
}

function displayValue(value) {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return cleanMetadataText(value.join(', '));
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') {
    if (typeof value.description !== 'undefined') return cleanMetadataText(value.description);
    if (typeof value.value !== 'undefined') return cleanMetadataText(displayValue(value.value));
    return cleanMetadataText(JSON.stringify(value));
  }
  return cleanMetadataText(value);
}

function isNeutralIccValue(source, value) {
  if (String(source).toLowerCase() !== 'icc') return false;
  const text = displayValue(value).toLowerCase();
  return text === 'icc' || text === 'icc profile' || text === 'none' ||
    text === 'no copyright information' || text === '0' || text === '0000-00-00t00:00:00.000z' ||
    text === '1970-01-01t00:00:00.000z' || text === '1970-01-01t00:00:00z';
}

function dataViewFor(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function mimeForFormat(format, fallback) {
  const map = {
    jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp',
    tiff: 'image/tiff', heic: 'image/heic', avif: 'image/avif', svg: 'image/svg+xml',
    mp3: 'audio/mpeg', wav: 'audio/wav', flac: 'audio/flac', ogg: 'audio/ogg', m4a: 'audio/mp4',
    mp4: 'video/mp4', mov: 'video/quicktime', m4v: 'video/x-m4v', webm: 'video/webm', mkv: 'video/x-matroska'
  };
  return map[format] || fallback || 'application/octet-stream';
}

function md5(input) {
  const originalLength = input.length;
  let paddedLength = originalLength + 1;
  const remainder = paddedLength % 64;
  paddedLength += remainder <= 56 ? 56 - remainder : 64 - remainder + 56;
  const totalLength = paddedLength + 8;
  const message = new Uint8Array(totalLength);
  message.set(input, 0);
  message[originalLength] = 0x80;
  const bitLengthLow = (originalLength * 8) >>> 0;
  const bitLengthHigh = Math.floor((originalLength * 8) / 0x100000000);
  message[totalLength - 8] = bitLengthLow & 0xff;
  message[totalLength - 7] = (bitLengthLow >>> 8) & 0xff;
  message[totalLength - 6] = (bitLengthLow >>> 16) & 0xff;
  message[totalLength - 5] = (bitLengthLow >>> 24) & 0xff;
  message[totalLength - 4] = bitLengthHigh & 0xff;
  message[totalLength - 3] = (bitLengthHigh >>> 8) & 0xff;
  message[totalLength - 2] = (bitLengthHigh >>> 16) & 0xff;
  message[totalLength - 1] = (bitLengthHigh >>> 24) & 0xff;

  const s = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21
  ];
  const k = new Uint32Array([
    0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee,
    0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
    0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be,
    0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
    0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa,
    0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
    0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed,
    0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
    0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c,
    0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
    0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05,
    0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
    0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039,
    0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
    0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1,
    0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391
  ]);
  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  function rotateLeft(x, c) {
    return (x << c) | (x >>> (32 - c));
  }

  const words = new Uint32Array(16);
  for (let chunkOffset = 0; chunkOffset < totalLength; chunkOffset += 64) {
    for (let i = 0; i < 16; i++) {
      const at = chunkOffset + i * 4;
      words[i] = (message[at] | (message[at + 1] << 8) | (message[at + 2] << 16) | (message[at + 3] << 24)) >>> 0;
    }
    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;
    for (let i = 0; i < 64; i++) {
      let f;
      let g;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }
      f = (f + a + k[i] + words[g]) >>> 0;
      a = d;
      d = c;
      c = b;
      b = (b + rotateLeft(f, s[i])) >>> 0;
    }
    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }

  const output = new Uint8Array(16);
  let outputOffset = 0;
  for (const value of [a0, b0, c0, d0]) {
    output[outputOffset++] = value & 0xff;
    output[outputOffset++] = (value >>> 8) & 0xff;
    output[outputOffset++] = (value >>> 16) & 0xff;
    output[outputOffset++] = (value >>> 24) & 0xff;
  }
  return output;
}

const ICC_STRIP_TAGS = ['calt', 'dmdd', 'dmnd', 'meas', 'meta', 'psid', 'tech', 'vued'];

function writeIccAsciiNul(bytes, offset, text) {
  for (let i = 0; i < text.length; i++) bytes[offset + i] = text.charCodeAt(i) & 0xff;
  bytes[offset + text.length] = 0;
}

function writeUtf16beNul(bytes, offset, text) {
  let at = offset;
  for (let i = 0; i < text.length; i++) {
    bytes[at++] = 0;
    bytes[at++] = text.charCodeAt(i) & 0xff;
  }
  bytes[at++] = 0;
  bytes[at++] = 0;
}

function writeIccTextDescriptor(bytes, view, offset, size, text) {
  if (size < 8 + text.length + 1) return false;
  bytes.fill(0, offset, offset + size);
  for (let i = 0; i < 4; i++) {
    bytes[offset + i] = 'text'.charCodeAt(i);
    bytes[offset + 4 + i] = 0;
  }
  writeIccAsciiNul(bytes, offset + 8, text);
  return true;
}

function writeIccDescriptionDescriptor(bytes, view, offset, size, text) {
  const asciiLength = text.length + 1;
  const required = 12 + asciiLength + 2 + 4 + 2 + 1 + 67;
  if (size < required) return false;
  bytes.fill(0, offset, offset + size);
  for (let i = 0; i < 4; i++) bytes[offset + i] = 'desc'.charCodeAt(i);
  view.setUint32(offset + 8, asciiLength, false);
  writeIccAsciiNul(bytes, offset + 12, text);
  view.setUint16(offset + 12 + asciiLength, 0, false);
  view.setUint32(offset + 14 + asciiLength, 0, false);
  view.setUint16(offset + 18 + asciiLength, 0, false);
  bytes[offset + 20 + asciiLength] = 0;
  return true;
}

function writeIccLocalizedDescriptor(bytes, view, offset, size, text) {
  const utf16Length = (text.length + 1) * 2;
  const required = 16 + 12 + utf16Length;
  if (size < required) return false;
  bytes.fill(0, offset, offset + size);
  for (let i = 0; i < 4; i++) bytes[offset + i] = 'mluc'.charCodeAt(i);
  view.setUint32(offset + 8, 1, false);
  view.setUint32(offset + 12, 12, false);
  bytes[offset + 16] = 'e';
  bytes[offset + 17] = 'n';
  bytes[offset + 18] = 'U';
  bytes[offset + 19] = 'S';
  view.setUint32(offset + 20, utf16Length, false);
  view.setUint32(offset + 24, 28, false);
  writeUtf16beNul(bytes, offset + 28, text);
  return true;
}

function writeIccNeutralTag(bytes, view, profileOffset, tagSize, tagSignature) {
  const candidates = tagSignature === 'cprt'
    ? ['No copyright information', 'None']
    : ['ICC Profile', 'None', 'ICC'];
  const existingType = asciiBytes(bytes, profileOffset, 4);

  for (const text of candidates) {
    if (existingType === 'mluc') {
      if (writeIccLocalizedDescriptor(bytes, view, profileOffset, tagSize, text)) return true;
    } else if (tagSignature === 'desc' || existingType === 'desc') {
      if (writeIccDescriptionDescriptor(bytes, view, profileOffset, tagSize, text)) return true;
    } else if (writeIccTextDescriptor(bytes, view, profileOffset, tagSize, text)) {
      return true;
    }
  }
  return false;
}

export function sanitizeIccProfile(input) {
  if (input.length < 128) return null;
  if (asciiBytes(input, 36, 4) !== 'acsp') return null;
  const profile = input.slice();
  const view = dataViewFor(profile);

  profile.fill(0, 4, 8);
  profile.fill(0, 40, 44);
  profile.fill(0, 44, 48);
  profile.fill(0, 48, 56);
  profile.fill(0, 80, 100);
  view.setUint16(24, 1970, false);
  view.setUint16(26, 1, false);
  view.setUint16(28, 1, false);
  view.setUint16(30, 0, false);
  view.setUint16(32, 0, false);
  view.setUint16(34, 0, false);

  const tagCount = view.getUint32(128, false);
  if (tagCount > 4096 || 132 + (tagCount * 12) > profile.length) return null;

  const kept = [];
  for (let i = 0; i < tagCount; i++) {
    const entryOffset = 132 + (i * 12);
    const signature = asciiBytes(profile, entryOffset, 4);
    const tagOffset = view.getUint32(entryOffset + 4, false);
    const tagSize = view.getUint32(entryOffset + 8, false);
    if (tagOffset < 128 || tagSize < 8 || tagOffset + tagSize > profile.length) return null;

    if (ICC_STRIP_TAGS.includes(signature)) {
      profile.fill(0, tagOffset, tagOffset + tagSize);
      continue;
    }

    if (signature === 'desc' || signature === 'cprt') {
      if (!writeIccNeutralTag(profile, view, tagOffset, tagSize, signature)) return null;
    }
    kept.push({ signature, tagOffset, tagSize });
  }

  if (!kept.some(entry => entry.signature === 'desc') ||
      !kept.some(entry => entry.signature === 'cprt')) {
    return null;
  }

  view.setUint32(128, kept.length, false);
  for (let i = 0; i < kept.length; i++) {
    const entryOffset = 132 + (i * 12);
    for (let at = 0; at < 4; at++) profile[entryOffset + at] = kept[i].signature.charCodeAt(at);
    view.setUint32(entryOffset + 4, kept[i].tagOffset, false);
    view.setUint32(entryOffset + 8, kept[i].tagSize, false);
  }
  profile.fill(0, 132 + (kept.length * 12), 132 + (tagCount * 12));

  const hashProfile = profile.slice();
  hashProfile.fill(0, 44, 48);
  hashProfile.fill(0, 64, 68);
  hashProfile.fill(0, 84, 100);
  const profileId = md5(hashProfile);
  profile.set(profileId, 84);

  return profile;
}

export function planJpegIccProgressive(bytes) {
  const groups = new Map();
  let pos = 2;

  while (pos + 4 <= bytes.length && bytes[pos] === 0xff) {
    const marker = bytes[pos + 1];
    if (marker === 0xda || marker === 0xd9) break;
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      pos += 2;
      continue;
    }
    const segLength = (bytes[pos + 2] << 8) | bytes[pos + 3];
    const segmentTotal = 2 + segLength;
    if (segLength < 2 || pos + segmentTotal > bytes.length) break;
    if (marker === 0xe2 && segLength >= 14 && asciiBytes(bytes, pos + 4, 12).startsWith('ICC_PROFILE')) {
      const sequence = bytes[pos + 16];
      const totalChunks = bytes[pos + 17];
      const dataStart = pos + 18;
      if (sequence >= 1 && totalChunks >= 1 && sequence <= totalChunks) {
        const key = `c${totalChunks}`;
        if (!groups.has(key)) groups.set(key, { totalChunks, chunks: new Map() });
        groups.get(key).chunks.set(sequence, {
          pos,
          segmentTotal,
          data: bytes.subarray(dataStart, pos + segmentTotal)
        });
      }
    }
    pos += segmentTotal;
  }

  const replacementSegments = new Map();
  let sanitizedProfiles = 0;
  let unsafeProfiles = 0;

  for (const group of groups.values()) {
    if (group.chunks.size !== group.totalChunks) {
      unsafeProfiles++;
      continue;
    }
    const ordered = [];
    for (let sequence = 1; sequence <= group.totalChunks; sequence++) ordered.push(group.chunks.get(sequence));
    const originalLength = ordered.reduce((sum, chunk) => sum + chunk.data.length, 0);
    const joined = new Uint8Array(originalLength);
    let at = 0;
    for (const chunk of ordered) {
      joined.set(chunk.data, at);
      at += chunk.data.length;
    }

    const sanitized = sanitizeIccProfile(joined);
    if (!sanitized || sanitized.length !== originalLength) {
      unsafeProfiles++;
      continue;
    }

    sanitizedProfiles++;
    let profileOffset = 0;
    for (const chunk of ordered) {
      const segment = new Uint8Array(chunk.segmentTotal);
      segment.set(bytes.subarray(chunk.pos, chunk.pos + 18), 0);
      segment.set(sanitized.subarray(profileOffset, profileOffset + chunk.data.length), 18);
      profileOffset += chunk.data.length;
      replacementSegments.set(chunk.pos, segment);
    }
  }

  return { replacementSegments, sanitizedProfiles, unsafeProfiles };
}

export { escapeHtml, formatBytes, asciiBytes, bytesEqual, displayValue, isNeutralIccValue, dataViewFor, md5, loadLibrary, MAX_INSPECT_BYTES, MAX_WEBM_BUFFER, X_VIDEO_BITRATE, X_AUDIO_BITRATE, utf8Decoder, utf8Encoder };
