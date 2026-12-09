/* ==== src/formats/iso.js — ISO-BMFF (MP4/MOV/M4A) inspection & cleaning ==== */

import { asciiBytes, bytesEqual, dataViewFor, formatBytes, loadLibrary } from '../utils.js';

const C2PA_UUID = new Uint8Array([
  0xd8, 0xfe, 0xc3, 0xd6, 0x1b, 0x0e, 0x48, 0x3c,
  0x92, 0x97, 0x58, 0x28, 0x87, 0x7e, 0xc4, 0x81
]);

function* isoAtoms(bytes, view, start, end) {
  let offset = start;
  while (offset + 8 <= end) {
    let size = view.getUint32(offset, false);
    const type = asciiBytes(bytes, offset + 4, 4);
    let headerSize = 8;
    if (size === 1 && offset + 16 <= end) {
      size = view.getUint32(offset + 8, false) * 4294967296 + view.getUint32(offset + 12, false);
      headerSize = 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (size < headerSize || offset + size > end) break;
    yield { type, offset, size, headerSize };
    offset += size;
  }
}

function isC2paUuid(bytes, offset) {
  if (offset + C2PA_UUID.length > bytes.length) return false;
  for (let i = 0; i < C2PA_UUID.length; i++) {
    if (bytes[offset + i] !== C2PA_UUID[i]) return false;
  }
  return true;
}

function isoCodecLabel(codec, codecParameter) {
  const names = {
    avc: 'H.264/AVC', hevc: 'H.265/HEVC', vp8: 'VP8', vp9: 'VP9', av1: 'AV1',
    aac: 'AAC', opus: 'Opus', mp3: 'MP3', vorbis: 'Vorbis'
  };
  const name = names[codec] || codec || 'unknown';
  return codecParameter ? `${name} (${codecParameter})` : name;
}

function parseIsoKeys(bytes, view, start, end) {
  if (end - start < 8) return [];
  const count = view.getUint32(start + 4, false);
  const keys = [];
  let at = start + 8;
  for (let i = 0; i < count && at + 8 <= end; i++) {
    const size = view.getUint32(at, false);
    if (size < 8 || at + size > end) break;
    keys.push(new TextDecoder('utf-8').decode(bytes.subarray(at + 8, at + size)).trim());
    at += size;
  }
  return keys;
}

function parseIsoIlst(bytes, view, start, end, keys, fields) {
  for (const atom of isoAtoms(bytes, view, start, end)) {
    const index = keys ? view.getUint32(atom.offset + 4, false) - 1 : -1;
    const key = keys && index >= 0 && index < keys.length ? keys[index] : null;
    for (const inner of isoAtoms(bytes, view, atom.offset + atom.headerSize, atom.offset + atom.size)) {
      if (inner.type !== 'data' || inner.size <= inner.headerSize + 8) continue;
      const dataType = view.getUint32(inner.offset + inner.headerSize + 4, false);
      const valueStart = inner.offset + inner.headerSize + 8;
      const valueEnd = inner.offset + inner.size;
      let value;
      if (dataType === 0) value = 'Binary data';
      else value = new TextDecoder('utf-8').decode(bytes.subarray(valueStart, valueEnd));
      if (key) addFieldIso(fields, 'iso', key, value);
      else addFieldIso(fields, 'iso', atom.type, value);
    }
  }
}

function parseIsoMetaBox(bytes, view, start, end, fields) {
  let keys = null;
  let ilst = null;
  for (const atom of isoAtoms(bytes, view, start, end)) {
    if (atom.type === 'keys') keys = parseIsoKeys(bytes, view, atom.offset + atom.headerSize, atom.offset + atom.size);
    if (atom.type === 'ilst') ilst = atom;
  }
  if (!ilst) return;
  if (keys && keys.length > 0) parseIsoIlst(bytes, view, ilst.offset + ilst.headerSize, ilst.offset + ilst.size, keys, fields);
  else {
    for (const atom of isoAtoms(bytes, view, ilst.offset + ilst.headerSize, ilst.offset + ilst.size)) {
      for (const inner of isoAtoms(bytes, view, atom.offset + atom.headerSize, atom.offset + atom.size)) {
        if (inner.type !== 'data' || inner.size <= inner.headerSize + 8) continue;
        const value = new TextDecoder('utf-8').decode(bytes.subarray(inner.offset + inner.headerSize + 8, inner.offset + inner.size));
        addFieldIso(fields, 'iso', atom.type, value);
      }
    }
  }
}

function parseIsoUdta(bytes, view, start, end, fields) {
  for (const atom of isoAtoms(bytes, view, start, end)) {
    if (atom.type === 'meta') {
      parseIsoMetaBox(bytes, view, atom.offset + atom.headerSize + 4, atom.offset + atom.size, fields);
      continue;
    }
    const textLength = view.getUint16(atom.offset + atom.headerSize, false);
    const valueStart = atom.offset + atom.headerSize + 4;
    const valueEnd = Math.min(valueStart + textLength, atom.offset + atom.size);
    if (valueEnd > valueStart) {
      const value = new TextDecoder('utf-8').decode(bytes.subarray(valueStart, valueEnd)).trim();
      if (value) addFieldIso(fields, 'iso', atom.type, value);
    }
  }
}

function addFieldIso(fields, source, label, value, options = {}) {
  const text = displayValue(value);
  if (!text) return;
  const baseId = options.id || `${source}:${label}`.replace(/[^\w:.-]+/g, '_');
  let id = baseId;
  let suffix = 2;
  while (fields.some(field => field.id === id)) id = `${baseId}#${suffix++}`;
  fields.push({
    id,
    label: String(label),
    value: text,
    source,
    category: options.category || 'technical',
    risk: options.risk || 'low'
  });
}

function displayValue(value) {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return value.join(', ');
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') {
    if (typeof value.description !== 'undefined') return String(value.description);
    if (typeof value.value !== 'undefined') return displayValue(value.value);
    return JSON.stringify(value);
  }
  return String(value);
}

async function getIsoMoov(file) {
  let offset = 0;
  let ftyp = null;
  let moov = null;
  while (offset + 8 <= file.size) {
    const header = new Uint8Array(await file.slice(offset, offset + 16).arrayBuffer());
    if (header.length < 8) break;
    const view = dataViewFor(header);
    let size = view.getUint32(0, false);
    const type = asciiBytes(header, 4, 4);
    let headerSize = 8;
    if (size === 1 && header.length >= 16) {
      size = view.getUint32(8, false) * 4294967296 + view.getUint32(12, false);
      headerSize = 16;
    } else if (size === 0) {
      size = file.size - offset;
    }
    if (size < headerSize || offset + size > file.size) break;
    if (type === 'ftyp' && !ftyp) {
      const ftypBytes = new Uint8Array(await file.slice(offset, offset + Math.min(size, 4096)).arrayBuffer());
      ftyp = {
        majorBrand: asciiBytes(ftypBytes, 8, 4).trim(),
        compatibleBrands: []
      };
      for (let at = 16; at + 4 <= ftypBytes.length; at += 4) {
        const brand = asciiBytes(ftypBytes, at, 4).trim();
        if (brand && !/[\x00-\x1f]/.test(brand)) ftyp.compatibleBrands.push(brand);
      }
    }
    if (type === 'moov') {
      const moovBytes = new Uint8Array(await file.slice(offset, offset + size).arrayBuffer());
      moov = moovBytes;
      return { ftyp, moov };
    }
    offset += size;
  }
  return { ftyp, moov: null };
}

async function findIsoC2paBoxes(file) {
  const boxes = [];
  let offset = 0;
  while (offset + 8 <= file.size) {
    const header = new Uint8Array(await file.slice(offset, offset + 32).arrayBuffer());
    if (header.length < 8) break;
    const view = dataViewFor(header);
    let size = view.getUint32(0, false);
    const type = asciiBytes(header, 4, 4);
    let headerSize = 8;
    if (size === 1 && header.length >= 16) {
      size = view.getUint32(8, false) * 4294967296 + view.getUint32(12, false);
      headerSize = 16;
    } else if (size === 0) {
      size = file.size - offset;
    }
    if (size < headerSize || offset + size > file.size) break;
    if (type === 'uuid' && size >= headerSize + 16 && isC2paUuid(header, headerSize)) {
      boxes.push({ offset, size, headerSize });
    }
    offset += size;
  }
  return boxes;
}

function parseIsoMvhd(bytes, view, atom, fields) {
  const p = atom.offset + atom.headerSize;
  if (atom.size < 20) return;
  const version = bytes[p];
  const e = 2082844800;
  if (version === 0 && atom.size >= 20) {
    const ct = view.getUint32(p + 4, false);
    const mt = view.getUint32(p + 8, false);
    const scale = view.getUint32(p + 12, false);
    const duration = view.getUint32(p + 16, false);
    addFieldIso(fields, 'iso', 'Creation time', ct ? new Date((ct - e) * 1000) : null);
    addFieldIso(fields, 'iso', 'Modification time', mt ? new Date((mt - e) * 1000) : null);
    addFieldIso(fields, 'iso', 'Duration seconds', scale ? duration / scale : null, { category: 'technical', risk: 'low' });
  } else if (version === 1 && atom.size >= 32) {
    const ct = view.getUint32(p + 4, false) * 4294967296 + view.getUint32(p + 8, false);
    const mt = view.getUint32(p + 12, false) * 4294967296 + view.getUint32(p + 16, false);
    const scale = view.getUint32(p + 20, false);
    const duration = view.getUint32(p + 24, false) * 4294967296 + view.getUint32(p + 28, false);
    addFieldIso(fields, 'iso', 'Creation time', ct ? new Date((ct - e) * 1000) : null);
    addFieldIso(fields, 'iso', 'Modification time', mt ? new Date((mt - e) * 1000) : null);
    addFieldIso(fields, 'iso', 'Duration seconds', scale ? duration / scale : null, { category: 'technical', risk: 'low' });
  }
}

export async function parseIsoMedia(info, { isVideo }) {
  const iso = await getIsoMoov(info.file);
  if (!iso.ftyp && !iso.moov) {
    info.notes.push('No ISO BMFF metadata box was found.');
    return;
  }
  if (iso.ftyp) {
    addFieldIso(info.fields, 'iso', 'Major brand', iso.ftyp.majorBrand);
    addFieldIso(info.fields, 'iso', 'Compatible brands', iso.ftyp.compatibleBrands.filter(Boolean).join(', '));
  }
  const c2paBoxes = await findIsoC2paBoxes(info.file);
  if (c2paBoxes.length) {
    addFieldIso(info.fields, 'iso', 'C2PA manifest', `${c2paBoxes.length} box(es), ${c2paBoxes[0].size} bytes`, { category: 'software', risk: 'medium' });
  }
  if (!iso.moov) return;
  const bytes = iso.moov;
  const view = dataViewFor(bytes);
  let tracks = 0;
  for (const atom of isoAtoms(bytes, view, 8, bytes.length)) {
    if (atom.type === 'mvhd') parseIsoMvhd(bytes, view, atom, info.fields);
    if (atom.type === 'trak') tracks++;
    if (atom.type === 'meta') parseIsoMetaBox(bytes, view, atom.offset + atom.headerSize + 4, atom.offset + atom.size, info.fields);
    if (atom.type === 'udta') parseIsoUdta(bytes, view, atom.offset + atom.headerSize, atom.offset + atom.size, info.fields);
  }
  if (tracks) addFieldIso(info.fields, 'iso', 'Track count', tracks);
  addFieldIso(info.fields, 'iso', 'Media kind', isVideo ? 'Video' : 'Audio');
}

function zeroIsoTimestamps(bytes, view, atom) {
  const p = atom.offset + atom.headerSize;
  if (atom.type === 'mvhd' || atom.type === 'tkhd' || atom.type === 'mdhd') {
    const version = bytes[p];
    if (version === 0 && p + 12 < atom.offset + atom.size) {
      view.setUint32(p + 4, 0, false);
      view.setUint32(p + 8, 0, false);
    } else if (version === 1 && p + 20 < atom.offset + atom.size) {
      view.setUint32(p + 4, 0, false);
      view.setUint32(p + 8, 0, false);
      view.setUint32(p + 12, 0, false);
      view.setUint32(p + 16, 0, false);
    }
  }
}

function setAtomType(bytes, offset, type) {
  for (let i = 0; i < 4; i++) bytes[offset + 4 + i] = type.charCodeAt(i);
}

function processIsoContainer(bytes, view, start, end, allowReplace, stats) {
  for (const atom of isoAtoms(bytes, view, start, end)) {
    const isC2pa = atom.type === 'uuid' && atom.size >= atom.headerSize + 16 &&
      isC2paUuid(bytes, atom.offset + atom.headerSize);
    if ((atom.type === 'udta' || atom.type === 'meta' || isC2pa) && allowReplace) {
      bytes.fill(0, atom.offset + atom.headerSize, atom.offset + atom.size);
      setAtomType(bytes, atom.offset, 'free');
      stats.neutralizedBytes += atom.size - atom.headerSize;
      stats.atoms++;
      if (isC2pa) stats.c2pa = (stats.c2pa || 0) + 1;
      continue;
    }
    if (['mvhd', 'tkhd', 'mdhd'].includes(atom.type)) {
      zeroIsoTimestamps(bytes, view, atom);
      stats.timestamps++;
    }
    if (atom.type === 'trak' || atom.type === 'mdia' || atom.type === 'minf' || atom.type === 'moov') {
      processIsoContainer(bytes, view, atom.offset + atom.headerSize, atom.offset + atom.size, true, stats);
    }
  }
}

export function cleanIsoBytes(bytes) {
  const out = bytes.slice();
  const view = dataViewFor(out);
  const stats = { neutralizedBytes: 0, atoms: 0, timestamps: 0 };
  processIsoContainer(out, view, 0, out.length, true, stats);
  const actions = [];
  if (stats.atoms) actions.push(`Replaced ${stats.atoms} metadata atoms with empty free boxes`);
  if (stats.c2pa) actions.push(`Neutralized ${stats.c2pa} C2PA provenance box(es)`);
  if (stats.timestamps) actions.push(`Zeroed timestamps in ${stats.timestamps} header boxes`);
  if (!actions.length) return { bytes: out, actions: [], method: 'in-place erase' };
  actions.push('Media sample data and chunk offsets were not moved');
  return { bytes: out, actions, method: 'in-place erase', bytesRemoved: stats.neutralizedBytes };
}

export function socialTargetVideoSize(width, height) {
  const minWidth = 32;
  const minHeight = 32;
  const landscape = width >= height;
  const maxWidth = landscape ? 1920 : 1200;
  const maxHeight = landscape ? 1200 : 1920;
  if (width < minWidth || height < minHeight || width > maxWidth || height > maxHeight) {
    const scale = Math.min(maxWidth / width, maxHeight / height, 1);
    const scaledWidth = Math.max(minWidth, Math.floor((width * scale) / 2) * 2);
    const scaledHeight = Math.max(minHeight, Math.floor((height * scale) / 2) * 2);
    return { width: scaledWidth, height: scaledHeight, fit: 'contain' };
  }
  return null;
}

