/* ==== src/formats/audio.js — audio inspection & cleaning ==== */

import { addField } from '../classify.js';
import { asciiBytes, bytesEqual, dataViewFor, formatBytes } from '../utils.js';

export function parseAudioMedia(info) {
  if (info.format === 'm4a') {
    return;
  }
  const bytes = new Uint8Array(info._bytes);
  if (info.format === 'mp3') parseId3Metadata(bytes, info.fields);
  else if (info.format === 'wav') parseWavMetadata(bytes, info.fields);
  else if (info.format === 'flac') parseFlacMetadata(bytes, info.fields);
  else if (info.format === 'ogg') parseOggMetadata(bytes, info);
}

function decodeId3Text(data) {
  if (!data.length) return '';
  const encoding = data[0];
  const payload = data.subarray(1);
  if (encoding === 1) return new TextDecoder('utf-16le').decode(payload).replace(/\uFEFF/g, '');
  if (encoding === 2) return new TextDecoder('utf-16be').decode(payload).replace(/\uFEFF/g, '');
  if (encoding === 3) return new TextDecoder('utf-8').decode(payload).replace(/\0/g, '');
  return new TextDecoder('latin1').decode(payload).replace(/\0/g, '');
}

export function getId3v2Range(bytes, offset = 0) {
  if (offset + 10 > bytes.length || asciiBytes(bytes, offset, 3) !== 'ID3') return null;
  const version = bytes[offset + 3];
  const flags = bytes[offset + 5];
  const size = ((bytes[offset + 6] & 0x7f) << 21) | ((bytes[offset + 7] & 0x7f) << 14) | ((bytes[offset + 8] & 0x7f) << 7) | (bytes[offset + 9] & 0x7f);
  const footer = version === 4 && (flags & 0x10) ? 10 : 0;
  return { start: offset, end: offset + 10 + size + footer };
}

function parseId3Metadata(bytes, fields) {
  const range = getId3v2Range(bytes);
  if (range && range.end <= bytes.length) {
    const version = bytes[3];
    let pos = 10;
    while (pos + 10 < range.end) {
      let frameId = '';
      let headerSize = 6;
      let payloadSize = 0;
      if (version < 3) {
        frameId = asciiBytes(bytes, pos, 3);
        headerSize = 6;
        payloadSize = (bytes[pos + 3] << 16) | (bytes[pos + 4] << 8) | bytes[pos + 5];
      } else {
        frameId = asciiBytes(bytes, pos, 4);
        headerSize = 10;
        payloadSize = version === 4
          ? (((bytes[pos + 4] & 0x7f) << 21) | ((bytes[pos + 5] & 0x7f) << 14) | ((bytes[pos + 6] & 0x7f) << 7) | (bytes[pos + 7] & 0x7f))
          : ((bytes[pos + 4] << 24) | (bytes[pos + 5] << 16) | (bytes[pos + 6] << 8) | bytes[pos + 7]);
      }
      if (!/^[A-Z0-9]{3,4}$/.test(frameId) || payloadSize <= 0 || pos + headerSize + payloadSize > range.end) break;
      const data = bytes.subarray(pos + headerSize, pos + headerSize + payloadSize);
      const frameEnd = pos + headerSize + payloadSize;
      if (frameId === 'APIC') {
        addField(fields, 'id3', 'Cover art', 'Present', { category: 'thumbnail', risk: 'high' });
      } else {
        const value = decodeId3Text(data).trim();
        addField(fields, 'id3', frameId, value);
      }
      pos = frameEnd;
    }
  }

  if (bytes.length >= 128 && asciiBytes(bytes, bytes.length - 128, 3) === 'TAG') {
    const start = bytes.length - 128;
    addField(fields, 'id3v1', 'Title', new TextDecoder('latin1').decode(bytes.subarray(start + 3, start + 33)));
    addField(fields, 'id3v1', 'Artist', new TextDecoder('latin1').decode(bytes.subarray(start + 33, start + 63)));
    addField(fields, 'id3v1', 'Album', new TextDecoder('latin1').decode(bytes.subarray(start + 63, start + 93)));
    addField(fields, 'id3v1', 'Year', new TextDecoder('latin1').decode(bytes.subarray(start + 93, start + 97)));
  }
}

function parseWavMetadata(bytes, fields) {
  const view = dataViewFor(bytes);
  let pos = 12;
  while (pos + 8 <= bytes.length) {
    const type = asciiBytes(bytes, pos, 4);
    const size = view.getUint32(pos + 4, true);
    if (size > bytes.length - pos - 8) break;
    const chunkEnd = pos + 8 + size;
    if (type === 'LIST' && asciiBytes(bytes, pos + 8, 4) === 'INFO') {
      let at = pos + 12;
      while (at + 8 <= chunkEnd) {
        const infoId = asciiBytes(bytes, at, 4);
        const infoLen = view.getUint32(at + 4, true);
        if (infoLen > chunkEnd - at - 8) break;
        addField(fields, 'wav:info', infoId, new TextDecoder('latin1').decode(bytes.subarray(at + 8, at + 8 + infoLen)).replace(/\0+$/g, ''));
        at += 8 + infoLen + (infoLen % 2);
      }
    } else if (['id3 ', 'bext', 'iXML', 'guano', 'C2PA'].includes(type)) {
      addField(fields, 'wav', `${type.trim()} metadata chunk`, `${size} bytes`, { category: 'software', risk: 'medium' });
    }
    pos = chunkEnd + (size % 2);
  }
}

function parseVorbisCommentData(bytes, start, end, fields) {
  const view = dataViewFor(bytes);
  let at = start;
  if (at + 4 > end) return;
  const vendorLength = view.getUint32(at, true);
  at += 4 + vendorLength;
  if (at + 4 > end) return;
  const count = view.getUint32(at, true);
  at += 4;
  for (let i = 0; i < count && at + 4 <= end; i++) {
    const len = view.getUint32(at, true);
    at += 4;
    if (len < 0 || at + len > end) break;
    const comment = new TextDecoder('utf-8').decode(bytes.subarray(at, at + len));
    at += len;
    const eq = comment.indexOf('=');
    if (eq > 0) addField(fields, 'comment', comment.slice(0, eq), comment.slice(eq + 1));
  }
}

function parseFlacMetadata(bytes, fields) {
  let pos = 4;
  while (pos + 4 <= bytes.length) {
    const last = bytes[pos] & 0x80;
    const type = bytes[pos] & 0x7f;
    const length = (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3];
    if (type === 4 && pos + 4 + length <= bytes.length) parseVorbisCommentData(bytes, pos + 4, pos + 4 + length, fields);
    if (type === 6) addField(fields, 'flac', 'Embedded picture', 'Present', { category: 'thumbnail', risk: 'high' });
    if (type !== 0) addField(fields, 'flac', `Metadata block ${type}`, `${length} bytes`, { category: 'software', risk: 'low' });
    pos += 4 + length;
    if (last) break;
  }
}

function readOggPage(bytes, offset) {
  if (offset + 27 > bytes.length || !bytesEqual(bytes, 'OggS', offset)) return null;
  const segments = bytes[offset + 26];
  if (offset + 27 + segments > bytes.length) return null;
  let bodySize = 0;
  for (let i = 0; i < segments; i++) bodySize += bytes[offset + 27 + i];
  return { offset, headerSize: 27 + segments, bodySize, pageSize: 27 + segments + bodySize, segments };
}

function parseOggMetadata(bytes, info) {
  const fields = info.fields;
  const page1 = readOggPage(bytes, 0);
  if (!page1) return;
  let pos = page1.pageSize;
  const page2 = readOggPage(bytes, pos);
  if (!page2) return;
  const bodyStart = pos + page2.headerSize;
  let vorbisStart = bodyStart;
  if (bytesEqual(bytes, '\x03vorbis', bodyStart)) vorbisStart = bodyStart + 7;
  else if (bytesEqual(bytes, 'OpusTags', bodyStart)) vorbisStart = bodyStart + 8;
  else {
    info.notes.push('The second Ogg page is not a recognised Vorbis/Opus comment header; safe comment rewriting is unavailable.');
    info.canClean = false;
    return;
  }
  parseVorbisCommentData(bytes, vorbisStart, bodyStart + page2.bodySize, fields);

  let packetEnds = false;
  for (let i = 0; i < page2.segments; i++) {
    if (bytes[pos + 27 + i] < 255) { packetEnds = true; break; }
  }
  if (!packetEnds) {
    info.notes.push('The Vorbis/Opus comment packet spans multiple Ogg pages; safe comment rewriting is unavailable.');
    info.canClean = false;
  }
}

/* ---- Audio cleaning ---- */

export function cleanAudioBytes(format, bytes) {
  if (format === 'mp3') return stripId3Tags(bytes);
  if (format === 'wav') return stripWavMetadata(bytes);
  if (format === 'flac') return stripFlacMetadata(bytes);
  if (format === 'ogg') return stripOggVorbisComment(bytes);
  return { bytes, actions: [], method: 'container check' };
}

export function getId3v1Range(bytes) {
  if (bytes.length >= 128 && asciiBytes(bytes, bytes.length - 128, 3) === 'TAG') return { start: bytes.length - 128, end: bytes.length };
  return null;
}

export function getApeTagRange(bytes) {
  const searchStart = Math.max(0, bytes.length - 65536);
  for (let pos = bytes.length - 32; pos >= searchStart; pos--) {
    if (asciiBytes(bytes, pos, 8) === 'APETAGEX') {
      const view = dataViewFor(bytes);
      const size = view.getUint32(pos + 12, false);
      let start = pos + 32 - size;
      if (start < 0) start = pos;
      return { start, end: pos + 32 };
    }
  }
  return null;
}

export function stripId3Tags(bytes) {
  let start = 0;
  let id3v2Count = 0;
  while (true) {
    const range = getId3v2Range(bytes, start);
    if (!range || range.end <= start || range.end > bytes.length) break;
    start = range.end;
    id3v2Count++;
  }
  const id3v1 = getId3v1Range(bytes);
  const ape = getApeTagRange(bytes);
  const tailStarts = [];
  if (id3v1) tailStarts.push(id3v1.start);
  if (ape) tailStarts.push(ape.start);
  let end = bytes.length;
  if (tailStarts.length) {
    end = Math.min(...tailStarts);
    if (end < start) end = bytes.length;
  }
  if (!id3v2Count && !id3v1 && !ape) return { bytes, actions: [], method: 'byte surgery' };
  if (start >= end) return { bytes, actions: [], method: 'byte surgery' };
  const out = bytes.slice(start, end);
  const actions = [];
  if (id3v2Count) actions.push(`Removed ${id3v2Count} ID3v2 header section${id3v2Count === 1 ? '' : 's'}`);
  if (id3v1) actions.push('Removed ID3v1 trailer');
  if (ape) actions.push('Removed APEv2 tag');
  actions.push(`Removed ${formatBytes(bytes.length - out.length)} of audio tag bytes`);
  return { bytes: out, actions, method: 'byte surgery', bytesRemoved: bytes.length - out.length };
}

export function stripWavMetadata(bytes) {
  const view = dataViewFor(bytes);
  const chunks = [];
  let pos = 12;
  let removedBytes = 0;
  while (pos + 8 <= bytes.length) {
    const type = asciiBytes(bytes, pos, 4);
    const size = view.getUint32(pos + 4, true);
    if (size > bytes.length - pos - 8) break;
    const chunkTotal = 8 + size;
    const paddedTotal = chunkTotal + (size % 2);
    let keep = true;
    if (type === 'LIST' && asciiBytes(bytes, pos + 8, 4) === 'INFO') keep = false;
    if (['id3 ', 'bext', 'iXML', 'guano', 'C2PA'].includes(type)) keep = false;
    if (keep) chunks.push(bytes.slice(pos, Math.min(pos + paddedTotal, bytes.length)));
    else removedBytes += Math.min(paddedTotal, bytes.length - pos);
    pos += paddedTotal;
  }
  if (!removedBytes) return { bytes, actions: [], method: 'byte surgery' };
  const bodyLength = 4 + chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(8 + bodyLength);
  const outView = new DataView(out.buffer);
  out.set([0x52, 0x49, 0x46, 0x46], 0);
  outView.setUint32(4, bodyLength, true);
  out.set([0x57, 0x41, 0x56, 0x45], 8);
  let offset = 12;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
  return { bytes: out, actions: [`Removed RIFF LIST/INFO, ID3, BWF and XML metadata chunks`, `Removed ${formatBytes(removedBytes)}`], method: 'byte surgery' };
}

export function stripFlacMetadata(bytes) {
  if (!bytesEqual(bytes, 'fLaC')) return { bytes, actions: [], method: 'container check' };
  const parts = [bytes.subarray(0, 4)];
  let pos = 4;
  let streamInfo = null;
  let removedBlocks = 0;
  let removedBytes = 0;
  let frameStart = bytes.length;
  while (pos + 4 <= bytes.length) {
    const last = bytes[pos] & 0x80;
    const type = bytes[pos] & 0x7f;
    const length = (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3];
    const data = bytes.subarray(pos + 4, pos + 4 + length);
    if (type === 0 && !streamInfo) streamInfo = data;
    else {
      removedBlocks++;
      removedBytes += 4 + length;
    }
    pos += 4 + length;
    frameStart = pos;
    if (last) break;
  }
  if (!streamInfo || (!removedBlocks && pos >= bytes.length)) return { bytes, actions: [], method: 'byte surgery' };
  const streamInfoHeader = new Uint8Array([
    0x80,
    (streamInfo.length >> 16) & 0xff,
    (streamInfo.length >> 8) & 0xff,
    streamInfo.length & 0xff
  ]);
  parts.push(streamInfoHeader);
  parts.push(streamInfo);
  if (frameStart < bytes.length) parts.push(bytes.subarray(frameStart));
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return {
    bytes: out,
    actions: [`Removed ${removedBlocks} FLAC metadata blocks`, 'Preserved STREAMINFO and all audio frames'],
    method: 'byte surgery'
  };
}

export function oggCrc32(data) {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let j = 0; j < 8; j++) r = (r & 0x80000000) ? ((r << 1) ^ 0x04c11db7) : (r << 1);
    table[i] = r >>> 0;
  }
  let crc = 0;
  for (let i = 0; i < data.length; i++) crc = ((crc << 8) ^ table[((crc >>> 24) ^ data[i]) & 0xff]) >>> 0;
  return crc >>> 0;
}

function buildOggPage(original, offset, newBody, presetSegments = null) {
  let segments = presetSegments;
  if (!segments) {
    segments = [];
    let remaining = newBody.length;
    while (remaining >= 255) {
      segments.push(255);
      remaining -= 255;
    }
    segments.push(remaining);
  }
  const headerSize = 27 + segments.length;
  const page = new Uint8Array(headerSize + newBody.length);
  page.set(original.subarray(offset, offset + 27), 0);
  page[26] = segments.length;
  for (let i = 0; i < segments.length; i++) page[27 + i] = segments[i];
  page.set(newBody, headerSize);
  page[22] = page[23] = page[24] = page[25] = 0;
  const crc = oggCrc32(page);
  page[22] = crc & 0xff;
  page[23] = (crc >>> 8) & 0xff;
  page[24] = (crc >>> 16) & 0xff;
  page[25] = (crc >>> 24) & 0xff;
  return page;
}

export function stripOggVorbisComment(bytes) {
  const page1 = readOggPage(bytes, 0);
  if (!page1) return { bytes, actions: [], method: 'container check' };
  const page2Offset = page1.pageSize;
  const page2 = readOggPage(bytes, page2Offset);
  if (!page2) return { bytes, actions: [], method: 'container check' };
  const bodyStart = page2Offset + page2.headerSize;
  let prefixLength = 0;
  if (bytesEqual(bytes, '\x03vorbis', bodyStart)) prefixLength = 7;
  else if (bytesEqual(bytes, 'OpusTags', bodyStart)) prefixLength = 8;
  else return { bytes, actions: [], method: 'container check' };

  let packetEnd = null;
  let packetEndSegment = -1;
  let consumed = 0;
  for (let i = 0; i < page2.segments; i++) {
    const lace = bytes[page2Offset + 27 + i];
    consumed += lace;
    if (lace < 255) {
      packetEnd = bodyStart + consumed;
      packetEndSegment = i;
      break;
    }
  }
  if (packetEnd === null) {
    return {
      bytes,
      actions: [],
      method: 'container check',
      safe: false,
      reason: 'The Vorbis/Opus comment packet spans multiple Ogg pages, so it cannot be rewritten safely by this tool.'
    };
  }

  const empty = new Uint8Array(8);
  const newComment = new Uint8Array(prefixLength + empty.length);
  newComment.set(bytes.subarray(bodyStart, bodyStart + prefixLength), 0);
  newComment.set(empty, prefixLength);
  const page2End = page2Offset + page2.pageSize;
  const remainingBody = bytes.subarray(packetEnd, page2End);
  const remainingSegments = [];
  for (let i = packetEndSegment + 1; i < page2.segments; i++) remainingSegments.push(bytes[page2Offset + 27 + i]);
  const newBody = new Uint8Array(newComment.length + remainingBody.length);
  newBody.set(newComment, 0);
  newBody.set(remainingBody, newComment.length);
  const rebuilt = buildOggPage(bytes, page2Offset, newBody, [newComment.length, ...remainingSegments]);
  const parts = [bytes.subarray(0, page2Offset), rebuilt, bytes.subarray(page2End)];
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return { bytes: out, actions: ['Replaced the Vorbis/Opus comment header with an empty one', 'Preserved packet boundaries and recalculated the Ogg page checksum'], method: 'byte surgery' };
}
