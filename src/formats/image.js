/* ==== src/formats/image.js — image inspection & cleaning ==== */

import { addField } from '../classify.js';
import { escapeHtml, formatBytes, asciiBytes, bytesEqual, displayValue, dataViewFor, sanitizeIccProfile, planJpegIccProgressive, md5 } from '../utils.js';

export function inspectPngChunks(info, bytes) {
  if (!bytesEqual(bytes, '\x89PNG\r\n\x1a\n')) return;
  const view = dataViewFor(bytes);
  let pos = 8;
  let sawIend = false;
  while (pos + 12 <= bytes.length) {
    const length = view.getUint32(pos, false);
    const type = asciiBytes(bytes, pos + 4, 4);
    const total = 12 + length;
    if (pos + total > bytes.length) break;
    if (type === 'C2PA') {
      addField(info.fields, 'png', 'C2PA manifest', `${length} bytes`, { category: 'software', risk: 'medium' });
    } else if (type === 'tIME') {
      const data = bytes.subarray(pos + 8, pos + 8 + length);
      if (data.length >= 7) {
        const stamp = `${data[0]}-${String(data[1]).padStart(2, '0')}-${String(data[2]).padStart(2, '0')}T${String(data[3]).padStart(2, '0')}:${String(data[4]).padStart(2, '0')}:${String(data[5]).padStart(2, '0')}Z`;
        addField(info.fields, 'png', 'Modification time', stamp);
      }
    }
    pos += total;
    if (type === 'IEND') { sawIend = true; break; }
  }
  if (sawIend && pos < bytes.length) {
    addField(info.fields, 'png', 'Trailing bytes', `${bytes.length - pos} bytes`, { category: 'other', risk: 'medium' });
  }
}

export function inspectGifMetadata(info, bytes) {
  if (bytes.length < 13) return;
  const flags = bytes[10];
  let pos = 13;
  if (flags & 0x80) pos += Math.pow(2, ((flags & 0x07) + 1)) * 3;
  let sawTrailer = false;
  while (pos < bytes.length) {
    const block = bytes[pos];
    if (block === 0x3b) { pos += 1; sawTrailer = true; break; }
    if (block === 0x21) {
      const label = bytes[pos + 1];
      const sub = readGifSubBlocks(bytes, pos + 2);
      if (label === 0xfe) {
        addField(info.fields, 'gif', 'Comment', new TextDecoder('latin1').decode(sub.data).replace(/\0+$/g, '').trim(), { category: 'other', risk: 'high' });
      } else if (label === 0x01) {
        addField(info.fields, 'gif', 'Plain text extension', new TextDecoder('latin1').decode(sub.data).replace(/\0+$/g, '').trim(), { category: 'other', risk: 'high' });
      } else if (label === 0xff) {
        const appId = new TextDecoder('latin1').decode(sub.data.subarray(0, 11)).trim();
        if (/XMP/i.test(appId)) {
          addField(info.fields, 'gif', 'XMP packet', new TextDecoder('latin1').decode(sub.data.subarray(11)).replace(/\0+$/g, ''), { category: 'identity', risk: 'high' });
        } else if (/ICC/i.test(appId)) {
          addField(info.fields, 'gif', 'ICC color profile', 'Present (preserved)', { category: 'technical', risk: 'low' });
        } else if (/NETSCAPE|ANIMEXTS/i.test(appId)) {
          addField(info.fields, 'gif', 'Animation extension', appId, { category: 'technical', risk: 'low' });
        } else if (appId) {
          addField(info.fields, 'gif', 'Application extension', appId, { category: 'other', risk: 'medium' });
        }
      }
      pos = sub.end;
    } else if (block === 0x2c) {
      const descriptorFlags = bytes[pos + 9];
      let at = pos + 10;
      if (descriptorFlags & 0x80) at += Math.pow(2, ((descriptorFlags & 0x07) + 1)) * 3;
      at += 1;
      const sub = readGifSubBlocks(bytes, at);
      pos = sub.end;
    } else {
      break;
    }
  }
  if (sawTrailer && pos < bytes.length) {
    addField(info.fields, 'gif', 'Trailing bytes', `${bytes.length - pos} bytes`, { category: 'other', risk: 'medium' });
  }
}

function readGifSubBlocks(bytes, start) {
  let at = start;
  const chunks = [];
  while (at < bytes.length) {
    const size = bytes[at];
    at += 1;
    if (size === 0) break;
    chunks.push(bytes.subarray(at, at + size));
    at += size;
  }
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const data = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.length; }
  return { end: at, data };
}

export function inspectJpegSegments(info, bytes) {
  let pos = 2;
  while (pos + 4 <= bytes.length && bytes[pos] === 0xff) {
    const marker = bytes[pos + 1];
    if (marker === 0xda || marker === 0xd9) break;
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      pos += 2;
      continue;
    }
    const length = (bytes[pos + 2] << 8) | bytes[pos + 3];
    const total = 2 + length;
    if (length < 2 || pos + total > bytes.length) break;
    const payload = bytes.subarray(pos + 4, pos + total);
    if (marker === 0xfe) {
      const text = new TextDecoder('latin1').decode(payload).replace(/\0+$/g, '').trim();
      addField(info.fields, 'jpeg', 'Comment', text, { category: 'other', risk: 'high' });
    } else if (marker === 0xe0) {
      if (asciiBytes(payload, 0, 5) === 'JFIF\0' && payload[12] && payload[13]) {
        addField(info.fields, 'jpeg', 'JFIF thumbnail', `${payload[12]}×${payload[13]}`, { category: 'thumbnail', risk: 'high' });
      }
    } else if (marker === 0xe1) {
      if (asciiBytes(payload, 0, 29) === 'http://ns.adobe.com/xap/1.0/\0') {
        addField(info.fields, 'jpeg', 'XMP packet', new TextDecoder('utf-8').decode(payload.subarray(29)), { category: 'identity', risk: 'high' });
      }
    } else if (marker === 0xe2) {
      if (asciiBytes(payload, 0, 12).startsWith('ICC_PROFILE')) {
        addField(info.fields, 'jpeg', 'ICC color profile', 'Present (preserved)', { category: 'technical', risk: 'low' });
      }
    } else if (marker === 0xed) {
      addField(info.fields, 'jpeg', 'IPTC/Photoshop APP13', 'Present', { category: 'identity', risk: 'high' });
    } else if (marker >= 0xe3 && marker <= 0xef) {
      addField(info.fields, 'jpeg', `APP${marker - 0xe0} segment`, `${length} bytes`, { category: 'other', risk: 'medium' });
    }
    pos += total;
  }
  if (pos < bytes.length && bytes[pos] === 0xff && bytes[pos + 1] === 0xda) {
    let end = bytes.length - 1;
    while (end > pos && !(bytes[end] === 0xd9 && bytes[end - 1] === 0xff)) end--;
    if (end > pos && bytes.length - (end + 1) > 0) {
      addField(info.fields, 'jpeg', 'Trailing bytes', `${bytes.length - (end + 1)} bytes`, { category: 'other', risk: 'medium' });
    }
  }
}

export function inspectWebpChunks(info, bytes) {
  if (!bytesEqual(bytes, 'RIFF') || !bytesEqual(bytes, 'WEBP', 8)) return;
  const view = dataViewFor(bytes);
  const declared = view.getUint32(4, true) + 8;
  let pos = 12;
  while (pos + 8 <= bytes.length) {
    const type = asciiBytes(bytes, pos, 4);
    const length = view.getUint32(pos + 4, true);
    const total = 8 + length + (length % 2);
    if (pos + total > bytes.length) break;
    if (type === 'XMP ') {
      addField(info.fields, 'webp', 'XMP packet', new TextDecoder('utf-8').decode(bytes.subarray(pos + 8, pos + 8 + length)).replace(/\0+$/g, ''), { category: 'identity', risk: 'high' });
    } else if (type === 'EXIF') {
      addField(info.fields, 'webp', 'EXIF segment', `${length} bytes`, { category: 'other', risk: 'medium' });
    } else if (type === 'C2PA') {
      addField(info.fields, 'webp', 'C2PA manifest', `${length} bytes`, { category: 'software', risk: 'medium' });
    } else if (type === 'ICCP') {
      addField(info.fields, 'webp', 'ICC color profile', 'Present (preserved)', { category: 'technical', risk: 'low' });
    }
    pos += total;
  }
  if (declared < bytes.length) {
    addField(info.fields, 'webp', 'Trailing bytes', `${bytes.length - declared} bytes`, { category: 'other', risk: 'medium' });
  }
}

export function readBmpInfo(bytes) {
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

export function bmpPixelEnd(info) {
  if (!info || !info.bitDepth || info.width <= 0 || info.height === 0) return null;
  if (info.compression !== 0 && info.compression !== 3) return null;
  const rowSize = Math.ceil((info.bitDepth * Math.abs(info.width)) / 32) * 4;
  return info.pixelOffset + (rowSize * Math.abs(info.height));
}

export function inspectBmpMetadata(info, bytes) {
  const bmp = readBmpInfo(bytes);
  if (!bmp) {
    info.notes.push('This BMP header variant could not be interpreted safely; cleaning is disabled.');
    info.canClean = false;
    return;
  }
  addField(info.fields, 'bmp', 'Width', Math.abs(bmp.width), { category: 'technical', risk: 'low' });
  addField(info.fields, 'bmp', 'Height', Math.abs(bmp.height), { category: 'technical', risk: 'low' });
  addField(info.fields, 'bmp', 'Bit depth', bmp.bitDepth, { category: 'technical', risk: 'low' });
  addField(info.fields, 'bmp', 'Compression', bmp.compression, { category: 'technical', risk: 'low' });
  const end = bmpPixelEnd(bmp);
  if (end === null) {
    info.notes.push('Compressed or unusual BMP pixel data prevents safe trailing-byte analysis; cleaning is disabled.');
    info.canClean = false;
    return;
  }
  if (info.file.size > end) {
    addField(info.fields, 'bmp', 'Trailing bytes', `${info.file.size - end} bytes`, { category: 'other', risk: 'medium' });
  }
}

export function inspectSvgMetadata(info, text) {
  try {
    const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
    const comments = text.match(/<!--[\s\S]*?-->/g) || [];
    if (comments.length) {
      addField(info.fields, 'svg', 'XML comments', comments.join(' | '));
    }
    const metadata = doc.getElementsByTagName('metadata');
    for (const node of Array.from(metadata)) {
      for (const child of Array.from(node.children)) {
        addField(info.fields, 'svg', child.localName || child.tagName, child.textContent);
      }
    }
    for (const localName of ['title', 'desc', 'creator', 'description', 'date', 'publisher', 'rights', 'subject']) {
      const nodes = Array.from(doc.getElementsByTagName('*')).filter(n => n.localName === localName);
      for (const node of nodes) {
        addField(info.fields, 'svg', localName, node.textContent);
      }
    }
    for (const el of Array.from(doc.getElementsByTagName('*'))) {
      for (const attr of Array.from(el.attributes || [])) {
        if (/^(inkscape|sodipodi|illustrator|adobe):/i.test(attr.name)) {
          addField(info.fields, 'svg', `Attribute ${attr.name}`, attr.value);
        }
      }
    }
    if (doc.getElementsByTagName('script').length) {
      info.notes.push('SVG contains script elements; the cleaned copy will remove scripts.');
    }
  } catch (error) {
    info.notes.push(`SVG parsing warning: ${error.message || 'invalid XML'}`);
  }
}

export function cleanImageBytes(format, bytes) {
  if (format === 'jpeg') return stripJpegSafe(bytes);
  if (format === 'png') return stripPngSafe(bytes);
  if (format === 'webp') return stripWebpSafe(bytes);
  if (format === 'gif') return stripGifSafe(bytes);
  if (format === 'tiff') return neutralizeTiffMetadata(bytes);
  if (format === 'bmp') return stripBmpTrailing(bytes);
  return { bytes, actions: ['No binary metadata remover available; original returned.'], method: 'container check' };
}
