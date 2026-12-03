/* ==== src/formats/image-clean.js — image byte-level cleaning ==== */

import { asciiBytes, bytesEqual, dataViewFor, formatBytes, md5, sanitizeIccProfile, planJpegIccProgressive } from '../utils.js';

export function stripJpegSafe(bytes) {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return { bytes, actions: [], method: 'container check' };
  const orientation = readJpegOrientation(bytes);
  const iccPlan = planJpegIccProgressive(bytes);
  const parts = [bytes.subarray(0, 2)];
  let pos = 2;
  let stripped = false;
  let removedBytes = 0;
  let preservedIcc = false;
  let removedJfifThumbnail = false;
  let insertedOrientation = false;

  while (pos + 1 < bytes.length) {
    if (bytes[pos] !== 0xff) break;
    const marker = bytes[pos + 1];
    if (marker === 0xda) break;
    if (marker === 0xd9) break;

    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      parts.push(bytes.subarray(pos, pos + 2));
      pos += 2;
      continue;
    }

    if (pos + 4 > bytes.length) break;
    const segLength = (bytes[pos + 2] << 8) | bytes[pos + 3];
    const segmentTotal = 2 + segLength;
    if (segmentTotal <= 0 || pos + segmentTotal > bytes.length) break;
    const isApp0 = marker === 0xe0;
    const isAdobe = marker === 0xee;
    const isIcc = marker === 0xe2 && asciiBytes(bytes, pos + 4, 12).startsWith('ICC_PROFILE');
    const isMetadataApp = marker >= 0xe1 && marker <= 0xef;
    let jfifThumbnailRemoved = false;

    if (isApp0 && asciiBytes(bytes, pos + 4, 5) === 'JFIF\0' && bytes[pos + 16] && bytes[pos + 17]) {
      const trimmedApp0 = new Uint8Array(18);
      trimmedApp0.set(bytes.subarray(pos, pos + 18), 0);
      trimmedApp0[2] = 0;
      trimmedApp0[3] = 16;
      trimmedApp0[16] = 0;
      trimmedApp0[17] = 0;
      parts.push(trimmedApp0);
      stripped = true;
      removedJfifThumbnail = true;
      removedBytes += segmentTotal - 18;
    } else if (isApp0 && asciiBytes(bytes, pos + 4, 5) === 'JFXX\0') {
      stripped = true;
      removedBytes += segmentTotal;
    } else if (isMetadataApp && !isIcc) {
      stripped = true;
      removedBytes += segmentTotal;
    } else if (marker === 0xfe) {
      stripped = true;
      removedBytes += segmentTotal;
    } else if (isIcc) {
      preservedIcc = true;
      parts.push(iccPlan.replacementSegments.get(pos) || bytes.subarray(pos, pos + segmentTotal));
    } else if (isApp0 || isAdobe || marker < 0xe0) {
      parts.push(bytes.subarray(pos, pos + segmentTotal));
    }
    pos += segmentTotal;

    if (!insertedOrientation && orientation && orientation !== 1 && (isApp0 || (!isMetadataApp && marker < 0xe0))) {
      if (isApp0) {
        parts.push(makeOrientationApp1(orientation));
        insertedOrientation = true;
      }
    }
  }

  if (pos < bytes.length && bytes[pos] === 0xff && bytes[pos + 1] === 0xda) {
    let end = bytes.length - 1;
    while (end > pos && !(bytes[end - 1] === 0xff && bytes[end] === 0xd9)) end--;
    if (end <= pos) end = bytes.length - 1;
    parts.push(bytes.subarray(pos, end + 1));
    const trailing = bytes.length - (end + 1);
    if (trailing > 0) {
      stripped = true;
      removedBytes += trailing;
    }
  }

  if (!stripped && !insertedOrientation && !iccPlan.sanitizedProfiles) return { bytes, actions: [], method: 'byte surgery' };
  if (orientation && orientation !== 1 && !insertedOrientation) {
    parts.splice(1, 0, makeOrientationApp1(orientation));
    insertedOrientation = true;
  }

  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  const actions = ['Removed EXIF/XMP/IPTC/comment APP segments'];
  if (removedJfifThumbnail) actions.push('Removed the JFIF thumbnail');
  if (preservedIcc) {
    actions.push(iccPlan.sanitizedProfiles
      ? `Sanitized ${iccPlan.sanitizedProfiles} ICC profile(s) while preserving color transforms`
      : 'Preserved ICC color profile');
    if (iccPlan.unsafeProfiles) actions.push('Some ICC profiles were malformed and could not be sanitized safely');
  }
  if (insertedOrientation) actions.push('Preserved image orientation');
  if (removedBytes > 0) actions.push(`Removed or neutralized ${formatBytes(removedBytes)} of metadata and trailing bytes`);
  return { bytes: out, actions, method: 'byte surgery' };
}

function readJpegOrientation(bytes) {
  let pos = 2;
  while (pos + 4 < bytes.length && bytes[pos] === 0xff) {
    const marker = bytes[pos + 1];
    if (marker === 0xda) break;
    const segLength = (bytes[pos + 2] << 8) | bytes[pos + 3];
    if (marker === 0xe1 && pos + 2 + segLength <= bytes.length) {
      const payload = bytes.subarray(pos + 4, pos + 2 + segLength);
      return readTiffOrientation(payload);
    }
    pos += 2 + segLength;
  }
  return null;
}

function readTiffOrientation(payload) {
  let start = 0;
  if (asciiBytes(payload, 0, 6).startsWith('Exif')) start = 6;
  if (start + 8 > payload.length) return null;
  const littleEndian = !(payload[start] === 0x4d && payload[start + 1] === 0x4d);
  const view = new DataView(payload.buffer, payload.byteOffset + start, payload.length - start);
  const ifdOffset = view.getUint32(4, littleEndian);
  if (ifdOffset + 2 > view.byteLength) return null;
  const entries = view.getUint16(ifdOffset, littleEndian);
  for (let i = 0; i < entries; i++) {
    const entry = ifdOffset + 2 + (i * 12);
    if (entry + 12 > view.byteLength) break;
    if (view.getUint16(entry, littleEndian) === 274) {
      const valueOffset = entry + 8;
      return view.getUint16(valueOffset, littleEndian);
    }
  }
  return null;
}

function makeOrientationApp1(orientation) {
  const out = new Uint8Array(36);
  out.set([0xff, 0xe1], 0);
  out[2] = 0; out[3] = 32;
  out.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 4);
  out.set([0x4d, 0x4d, 0x00, 0x2a], 10);
  out.set([0x00, 0x00, 0x00, 0x08], 14);
  out[18] = 0; out[19] = 1;
  out[20] = 0x01; out[21] = 0x12;
  out[22] = 0; out[23] = 3;
  out[24] = 0; out[25] = 0; out[26] = 0; out[27] = 1;
  out[28] = 0; out[29] = orientation;
  out[30] = 0; out[31] = 0;
  out[32] = 0; out[33] = 0; out[34] = 0; out[35] = 0;
  return out;
}

export function stripPngSafe(bytes) {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i++) if (bytes[i] !== signature[i]) return { bytes, actions: [], method: 'container check' };
  const view = dataViewFor(bytes);
  const removed = new Set(['tEXt', 'iTXt', 'zTXt', 'eXIf', 'tIME', 'caBX', 'C2PA']);
  const parts = [bytes.subarray(0, 8)];
  let pos = 8;
  let stripped = false;
  let removedBytes = 0;
  let sawIend = false;
  while (pos + 12 <= bytes.length) {
    const len = view.getUint32(pos, false);
    const type = asciiBytes(bytes, pos + 4, 4);
    const total = 12 + len;
    if (len < 0 || pos + total > bytes.length) break;
    if (removed.has(type)) {
      stripped = true;
      removedBytes += total;
    } else {
      parts.push(bytes.subarray(pos, pos + total));
    }
    pos += total;
    if (type === 'IEND') { sawIend = true; break; }
  }
  let trailing = 0;
  if (sawIend && pos < bytes.length) trailing = bytes.length - pos;
  if (trailing > 0) {
    stripped = true;
    removedBytes += trailing;
  }
  if (!stripped) return { bytes, actions: [], method: 'byte surgery' };
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return {
    bytes: out,
    actions: ['Removed PNG textual metadata, EXIF, timestamps and C2PA chunks', `Removed ${formatBytes(removedBytes)}`],
    method: 'byte surgery'
  };
}

export function stripWebpSafe(bytes) {
  if (!bytesEqual(bytes, 'RIFF') || !bytesEqual(bytes, 'WEBP', 8)) return { bytes, actions: [], method: 'container check' };
  const view = dataViewFor(bytes);
  const removed = new Set(['EXIF', 'XMP ', 'C2PA']);
  const chunks = [];
  let pos = 12;
  let stripped = false;
  while (pos + 8 <= bytes.length) {
    const type = asciiBytes(bytes, pos, 4);
    const len = view.getUint32(pos + 4, true);
    const total = 8 + len + (len % 2);
    if (len < 0 || pos + total > bytes.length) break;
    chunks.push({ type, start: pos, total });
    if (removed.has(type)) stripped = true;
    pos += total;
  }
  if (!stripped) return { bytes, actions: [], method: 'byte surgery' };
  const keep = chunks.filter(chunk => !removed.has(chunk.type));
  const bodySize = keep.reduce((sum, chunk) => sum + chunk.total, 0);
  const out = new Uint8Array(12 + bodySize);
  out.set(bytes.subarray(0, 12), 0);
  const outView = new DataView(out.buffer);
  outView.setUint32(4, 4 + bodySize, true);
  let offset = 12;
  for (const chunk of keep) {
    out.set(bytes.subarray(chunk.start, chunk.start + chunk.total), offset);
    if (chunk.type === 'VP8X' && chunk.total >= 18) {
      out[offset + 8] &= ~0x08;
      out[offset + 8] &= ~0x04;
      out[offset + 8] &= ~0x01;
    }
    offset += chunk.total;
  }
  return { bytes: out, actions: ['Removed EXIF and XMP chunks', 'Kept ICC color profile when present', 'Corrected VP8X feature flags'], method: 'byte surgery' };
}

export function stripGifSafe(bytes) {
  if (!bytesEqual(bytes, 'GIF8')) return { bytes, actions: [], method: 'container check' };
  const flags = bytes[10];
  const globalTableSize = Math.pow(2, ((flags & 0x07) + 1));
  let pos = 13;
  if (flags & 0x80) pos += globalTableSize * 3;
  const parts = [bytes.subarray(0, pos)];
  let stripped = false;
  let removedBytes = 0;
  let stopped = false;

  function readSubBlocks(start) {
    let at = start;
    const blocks = [];
    while (at < bytes.length) {
      const size = bytes[at];
      at += 1;
      if (size === 0) { at += 0; break; }
      const total = size;
      blocks.push(bytes.subarray(at, at + total));
      at += total;
    }
    return { end: at, blocks };
  }

  while (pos < bytes.length && !stopped) {
    const block = bytes[pos];
    if (block === 0x3b) {
      parts.push(bytes.subarray(pos, pos + 1));
      pos += 1;
      stopped = true;
      break;
    }
    if (block === 0x21) {
      const label = bytes[pos + 1];
      const sub = readSubBlocks(pos + 2);
      const allBytes = bytes.subarray(pos + 2, sub.end);
      let keep = true;
      if (label === 0xfe) keep = false;
      if (label === 0x01) keep = false;
      if (label === 0xff) {
        const first = allBytes.subarray(1, 12);
        const appId = new TextDecoder('latin1').decode(first).trim();
        keep = /NETSCAPE|ANIMEXTS|ICC/i.test(appId);
      }
      if (keep) parts.push(bytes.subarray(pos, sub.end));
      else {
        stripped = true;
        removedBytes += sub.end - pos;
      }
      pos = sub.end;
    } else if (block === 0x2c) {
      const descriptorLen = 10;
      const localFlags = bytes[pos + 9];
      let len = descriptorLen;
      if (localFlags & 0x80) len += Math.pow(2, ((localFlags & 0x07) + 1)) * 3;
      let at = pos + len;
      at += 1;
      const sub = readSubBlocks(at);
      parts.push(bytes.subarray(pos, sub.end));
      pos = sub.end;
    } else {
      stripped = true;
      removedBytes += 1;
      pos += 1;
    }
  }

  if (pos < bytes.length) {
    stripped = true;
    removedBytes += bytes.length - pos;
  }

  if (!stopped && parts[parts.length - 1].length !== 1) {
    parts.push(new Uint8Array([0x3b]));
  }
  if (!stripped) return { bytes, actions: [], method: 'byte surgery' };
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return {
    bytes: out,
    actions: ['Removed comments, plain-text and non-animation application extensions', `Removed ${formatBytes(removedBytes)}`],
    method: 'byte surgery'
  };
}

export function stripBmpTrailing(bytes) {
  if (bytes[0] !== 0x42 || bytes[1] !== 0x4d) return { bytes, actions: [], method: 'container check' };
  const bmp = readBmpInfoLocal(bytes);
  const end = bmpPixelEndLocal(bmp);
  if (end === null) {
    return { bytes, actions: [], method: 'container check', safe: false };
  }
  if (end >= bytes.length) return { bytes, actions: [], method: 'byte surgery' };
  const out = bytes.slice(0, end);
  const outView = new DataView(out.buffer);
  outView.setUint32(2, out.length, true);
  return { bytes: out, actions: [`Removed ${formatBytes(bytes.length - end)} of trailing bytes`], method: 'byte surgery' };
}

function readBmpInfoLocal(bytes) {
  if (bytes.length < 26) return null;
  const view = dataViewFor(bytes);
  const pixelOffset = view.getUint32(10, true);
  const dibSize = view.getUint32(14, true);
  let width;
  let height;
  let bitDepth;
  let compression = 0;
  if (dibSize === 12) {
    width = view.getUint16(18, true);
    height = view.getUint16(20, true);
    bitDepth = view.getUint16(24, true);
  } else if (dibSize >= 40 && bytes.length >= 34) {
    width = view.getInt32(18, true);
    height = view.getInt32(22, true);
    bitDepth = view.getUint16(28, true);
    compression = view.getUint32(30, true);
  } else {
    return null;
  }
  return { pixelOffset, dibSize, width, height, bitDepth, compression };
}

function bmpPixelEndLocal(info) {
  if (!info || !info.bitDepth || info.width <= 0 || info.height === 0) return null;
  if (info.compression !== 0 && info.compression !== 3) return null;
  const rowSize = Math.ceil((info.bitDepth * Math.abs(info.width)) / 32) * 4;
  return info.pixelOffset + (rowSize * Math.abs(info.height));
}

export function neutralizeTiffMetadata(bytes) {
  if (!bytesEqual(bytes, 'II\x2a\x00') && !bytesEqual(bytes, 'MM\x00\x2a')) {
    return { bytes, actions: [], method: 'container check' };
  }
  const out = bytes.slice();
  const view = dataViewFor(out);
  const littleEndian = out[0] !== 0x4d;
  const u16 = (offset) => view.getUint16(offset, littleEndian);
  const u32 = (offset) => view.getUint32(offset, littleEndian);
  const keepTags = new Set([254, 256, 257, 258, 259, 262, 273, 274, 277, 278, 279, 282, 283, 284, 296, 320, 322, 323, 324, 325, 339, 34675]);
  const subIfdTags = new Map([[34665, 'exif'], [34853, 'gps'], [40965, 'interop']]);
  const visited = new Set();
  let neutralizedBytes = 0;
  let neutralizedTags = 0;

  function neutralizeIfd(ifdOffset, structural) {
    if (ifdOffset + 2 > out.length || visited.has(ifdOffset)) return;
    visited.add(ifdOffset);
    const count = u16(ifdOffset);
    const entryStart = ifdOffset + 2;
    for (let i = 0; i < count; i++) {
      const entry = entryStart + (i * 12);
      if (entry + 12 > out.length) break;
      const tag = u16(entry);
      const type = view.getUint16(entry + 2, littleEndian);
      if (!tag || !type) continue;
      const tagCount = u32(entry + 4);
      const typeSize = tiffTypeSize(type);
      if (!typeSize || tagCount <= 0 || tagCount > 1e7) continue;
      const size = typeSize * tagCount;
      const valueOffset = size <= 4 ? entry + 8 : u32(entry + 8);
      if (subIfdTags.has(tag) && valueOffset + 2 <= out.length) {
        neutralizeIfd(valueOffset, false);
      }
      if (structural && keepTags.has(tag) && !subIfdTags.has(tag) && !(tag === 700)) {
        continue;
      }
      if (valueOffset >= 0 && size > 0 && valueOffset + size <= out.length) {
        for (let b = valueOffset; b < valueOffset + size; b++) out[b] = 0;
        neutralizedBytes += size;
      }
      view.setUint16(entry, 0, littleEndian);
      view.setUint16(entry + 2, 0, littleEndian);
      neutralizedTags++;
    }
    const nextIfd = u32(entryStart + (count * 12));
    if (nextIfd && nextIfd + 2 <= out.length) neutralizeIfd(nextIfd, structural);
  }

  neutralizeIfd(u32(4), true);
  if (!neutralizedTags) return { bytes, actions: [], method: 'byte surgery' };
  return {
    bytes: out,
    actions: [`Neutralized ${neutralizedTags} TIFF metadata tags in place`, `Zeroed ${formatBytes(neutralizedBytes)} of metadata value bytes`, 'Preserved structural image tags and ICC/Orientation data'],
    method: 'in-place erase'
  };
}

function tiffTypeSize(type) {
  return {
    1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 4, 9: 8, 10: 4, 11: 8, 12: 8, 16: 8, 17: 8, 18: 8, 19: 4
  }[type] || null;
}
