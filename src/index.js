/* ==== src/index.js — MetaStrip UI & orchestration ==== */

import {
  classifyField, addField, mergeFieldMaps, residualSensitiveFields
} from './classify.js';
import {
  inspectPngChunks, inspectJpegSegments, inspectGifMetadata, inspectWebpChunks,
  inspectBmpMetadata, inspectSvgMetadata
} from './formats/image.js';
import {
  stripJpegSafe, stripPngSafe, stripWebpSafe, stripGifSafe,
  stripBmpTrailing, neutralizeTiffMetadata
} from './formats/image-clean.js';
import {
  cleanAudioBytes, parseAudioMedia, getId3v2Range, getId3v1Range, getApeTagRange,
  stripId3Tags, stripWavMetadata, stripFlacMetadata, stripOggVorbisComment
} from './formats/audio.js';
import {
  parseIsoMedia, cleanIsoBytes, xTargetVideoSize
} from './formats/iso.js';
import {
  inspectIsoMediaTracks, assessXUploadCompatibility, createXCompatibleMp4, cleanWebmFile
} from './formats/media.js';
import { inspectZipContainer, cleanZipFile } from './formats/document.js';
import { parsePdfDocument, cleanPdfFile } from './formats/pdf.js';
import { cleanSvgText } from './formats/svg-clean.js';
import {
  escapeHtml, formatBytes, asciiBytes, bytesEqual, displayValue,
  loadLibrary, MAX_INSPECT_BYTES, MAX_WEBM_BUFFER
} from './utils.js';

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

function loadLibraryLocal(name) {
  if (!libraryCache.has(name)) {
    libraryCache.set(name, import(CDN[name]));
  }
  return libraryCache.get(name);
}

const supportsSafeCleaning = (info) =>
  ['jpeg', 'png', 'gif', 'tiff', 'bmp', 'webp', 'svg',
    'mp3', 'wav', 'flac', 'ogg', 'm4a', 'mp4', 'mov', 'm4v', 'webm', 'mkv',
    'pdf', 'docx', 'xlsx', 'pptx', 'odf', 'zip'].includes(info.format);

async function readSome(file, max = MAX_INSPECT_BYTES) {
  if (file.size > max) {
    throw new Error(`This file is larger than the local inspection limit (${formatBytes(max)}). Slice or convert it first.`);
  }
  const buffer = await file.arrayBuffer();
  return new Uint8Array(buffer);
}

async function readHeader(file, length = 16) {
  const buffer = await file.slice(0, length).arrayBuffer();
  return new Uint8Array(buffer);
}

function $(id) {
  return document.getElementById(id);
}

function revokeUrl(url) {
  if (url) URL.revokeObjectURL(url);
}

let state = null;

function resetStateUI() {
  if (state && state.urls) state.urls.forEach(revokeUrl);
  state = null;
  ['fileSummary', 'previewGrid', 'metaSection', 'compatibilitySection', 'actionBar', 'resultSection', 'cleanedPanel'].forEach(id => {
    const el = $(id);
    if (el) el.classList.add('hidden');
  });
  const metaBody = $('metaBody');
  const reportBody = $('reportBody');
  if (metaBody) metaBody.innerHTML = '';
  if (reportBody) reportBody.innerHTML = '';
  const metaEmpty = $('metaEmpty');
  const reportEmpty = $('reportEmpty');
  if (metaEmpty) metaEmpty.classList.add('hidden');
  if (reportEmpty) reportEmpty.classList.add('hidden');
  const resultNotice = $('resultNotice');
  if (resultNotice) resultNotice.innerHTML = '';
  const originalPreview = $('originalPreview');
  const cleanedPreview = $('cleanedPreview');
  if (originalPreview) originalPreview.innerHTML = 'Preview unavailable';
  if (cleanedPreview) cleanedPreview.innerHTML = 'Preview unavailable';
  const fileInput = $('fileInput');
  if (fileInput) fileInput.value = '';
  const stripBtn = $('stripBtn');
  if (stripBtn) { stripBtn.disabled = false; stripBtn.innerHTML = 'Strip metadata safely'; }
  const downloadBtn = $('downloadBtn');
  if (downloadBtn) downloadBtn.disabled = false;
  const xExportBtn = $('xExportBtn');
  if (xExportBtn) { xExportBtn.disabled = true; xExportBtn.classList.add('hidden'); xExportBtn.textContent = 'Create X-compatible cleaned MP4'; }
}

function initEventHandlers() {
  const dropZone = $('dropZone');
  const fileInput = $('fileInput');

  ['dragenter', 'dragover'].forEach(evt => {
    dropZone.addEventListener(evt, e => {
      e.preventDefault();
      dropZone.classList.add('dragover');
    });
  });

  ['dragleave', 'drop'].forEach(evt => {
    dropZone.addEventListener(evt, e => {
      e.preventDefault();
      dropZone.classList.remove('dragover');
    });
  });

  dropZone.addEventListener('drop', e => {
    const files = e.dataTransfer.files;
    if (files && files.length) handleFile(files[0]);
  });

  dropZone.addEventListener('click', () => fileInput.click());

  fileInput.addEventListener('change', e => {
    if (e.target.files && e.target.files.length) handleFile(e.target.files[0]);
  });

  $('resetBtn').addEventListener('click', () => {
    resetStateUI();
  });

  $('stripBtn').addEventListener('click', handleStrip);
  $('xExportBtn').addEventListener('click', handleXCompatibleExport);
}

initEventHandlers();

async function handleFile(file) {
  resetStateUI();
  state = { file, urls: [] };

  $('fileSummary').classList.remove('hidden');
  $('fileName').textContent = file.name;
  $('fileMeta').textContent = `${file.type || 'unknown type'} · ${formatBytes(file.size)}`;
  setStatus('info', 'Inspecting');
  $('actionBar').classList.remove('hidden');
  $('stripBtn').disabled = true;

  try {
    const inspection = await inspectFile(file);
    state.inspection = inspection;
    renderInspection(inspection);
    setStatus(inspection.canClean ? 'ok' : 'warn', inspection.canClean ? 'Ready to clean' : 'Inspect only');
  } catch (error) {
    console.error(error);
    const metaEmpty = $('metaEmpty');
    if (metaEmpty) {
      metaEmpty.classList.remove('hidden');
      metaEmpty.textContent = error.message || 'Could not inspect this file.';
    }
    setStatus('danger', 'Inspection failed');
  }
}

function setStatus(kind, text) {
  const pill = $('fileStatus');
  if (pill) {
    pill.className = `status-pill ${kind}`;
    pill.textContent = text;
  }
}

function renderInspection(inspection) {
  const body = $('metaBody');
  body.innerHTML = '';
  if (!inspection.fields.length) {
    $('metaEmpty').classList.remove('hidden');
  } else {
    $('metaEmpty').classList.add('hidden');
    for (const field of inspection.fields) {
      const row = document.createElement('tr');
      row.innerHTML =
        `<td>${escapeHtml(field.category)}</td>` +
        `<td><strong>${escapeHtml(field.label)}</strong><div class="meta" style="color:var(--muted);font-size:.78rem;">${escapeHtml(field.source)}</div></td>` +
        `<td>${escapeHtml(field.value)}</td>` +
        `<td><span class="risk ${field.risk}">${escapeHtml(field.risk)}</span></td>`;
      body.appendChild(row);
    }
  }
  $('metaSection').classList.remove('hidden');
  const original = $('originalPreview');
  original.innerHTML = '';
  original.appendChild(makePreview(inspection.file, inspection));
  $('previewGrid').classList.remove('hidden');
  $('stripBtn').disabled = !inspection.canClean;
  $('stripBtn').innerHTML = inspection.canClean ? 'Strip metadata safely' : 'No safe cleaning available';
  renderCompatibility(inspection);
}

function renderCompatibility(inspection) {
  const section = $('compatibilitySection');
  const notice = $('compatibilityNotice');
  const button = $('xExportBtn');
  const compatibility = inspection.compatibility;
  if (!compatibility) {
    section.classList.add('hidden');
    button.classList.add('hidden');
    button.disabled = true;
    return;
  }

  section.classList.remove('hidden');
  const issues = compatibility.issues.length
    ? `<div><strong>Blocking issues:</strong><ul>${compatibility.issues.map(item => `<li>${escapeHtml(item)}</li>`).join('')}</ul></div>`
    : '';
  const recommendations = compatibility.recommendations.length
    ? `<div><strong>Checks:</strong><ul>${compatibility.recommendations.map(item => `<li>${escapeHtml(item)}</li>`).join('')}</ul></div>`
    : '';
  notice.className = compatibility.ok ? 'notice ok' : 'notice';
  notice.innerHTML = `<strong>${escapeHtml(compatibility.platform)}:</strong> ${escapeHtml(compatibility.summary)}${issues}${recommendations}`;
  if (compatibility.canLocalExport && inspection.canClean) {
    button.classList.remove('hidden');
    button.disabled = false;
    button.textContent = compatibility.ok ? 'Create X-compatible cleaned MP4' : 'Fix and create X-compatible MP4';
  } else {
    button.classList.add('hidden');
    button.disabled = true;
  }
}

/* ---- Detection and dispatch ---- */

function sniffKind(file, header, textHead) {
  if (bytesEqual(header, '\x89PNG\r\n\x1a\n')) return { category: 'image', format: 'png' };
  if (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) return { category: 'image', format: 'jpeg' };
  if (bytesEqual(header, 'GIF87a') || bytesEqual(header, 'GIF89a')) return { category: 'image', format: 'gif' };
  if (bytesEqual(header, 'II\x2a\x00') || bytesEqual(header, 'MM\x00\x2a')) return { category: 'image', format: 'tiff' };
  if (header[0] === 0x42 && header[1] === 0x4d) return { category: 'image', format: 'bmp' };
  if (bytesEqual(header, 'RIFF') && bytesEqual(header, 'WEBP', 8)) return { category: 'image', format: 'webp' };
  if (bytesEqual(header, 'OggS')) return { category: 'audio', format: 'ogg' };
  if (bytesEqual(header, 'fLaC')) return { category: 'audio', format: 'flac' };
  if (bytesEqual(header, 'RIFF') && bytesEqual(header, 'WAVE', 8)) return { category: 'audio', format: 'wav' };
  if (bytesEqual(header, '%PDF')) return { category: 'pdf', format: 'pdf' };
  if (bytesEqual(header, 'PK\x03\x04') || bytesEqual(header, 'PK\x05\x06')) return { category: 'archive', format: 'zip' };
  if (bytesEqual(header, 'ID3')) return { category: 'audio', format: 'mp3' };
  if (header[0] === 0xff && header[1] !== undefined && (header[1] & 0xe0) === 0xe0) {
    const versionBits = (header[1] >> 3) & 0x03;
    const layerBits = (header[1] >> 1) & 0x03;
    const bitrateIndex = header[2] === undefined ? 0x0f : (header[2] >> 4) & 0x0f;
    if (versionBits !== 0x01 && layerBits !== 0x00 && bitrateIndex !== 0x0f) {
      return { category: 'audio', format: 'mp3' };
    }
  }
  if (header[0] === 0x1a && header[1] === 0x45 && header[2] === 0xdf && header[3] === 0xa3) {
    const name = file.name.toLowerCase();
    if (name.endsWith('.mkv')) return { category: 'video', format: 'mkv' };
    return { category: 'video', format: 'webm' };
  }
  if (bytesEqual(header, 'ftyp', 4)) {
    const brand = asciiBytes(header, 8, 4).trim().toLowerCase();
    const name = file.name.toLowerCase();
    if (brand.startsWith('hei')) return { category: 'image', format: 'heic' };
    if (brand === 'avif' || brand === 'avis') return { category: 'image', format: 'avif' };
    if (brand === 'qt  ' || name.endsWith('.mov')) return { category: 'video', format: 'mov' };
    if (name.endsWith('.m4a') || brand === 'm4a ') return { category: 'audio', format: 'm4a' };
    if (name.endsWith('.m4v')) return { category: 'video', format: 'm4v' };
    return { category: 'video', format: 'mp4' };
  }
  if (textHead) {
    const trimmed = textHead.trim().toLowerCase();
    if (trimmed.startsWith('<?xml') && trimmed.includes('<svg')) return { category: 'image', format: 'svg' };
    if (trimmed.startsWith('<svg')) return { category: 'image', format: 'svg' };
  }
  return { category: 'unknown', format: 'unknown' };
}

async function inspectFile(file) {
  const header = await readHeader(file, 32);
  let textHead = '';
  let detectedInitial = sniffKind(file, header, '');
  if (detectedInitial.category === 'unknown') {
    const head = new Uint8Array(await file.slice(0, 4096).arrayBuffer());
    textHead = new TextDecoder('latin1').decode(head);
  }
  const detected = sniffKind(file, header, textHead);

  if (detected.category === 'unknown') {
    return {
      file,
      format: 'unknown',
      category: 'unknown',
      fields: [],
      canClean: false,
      notes: ['Unsupported file type. The inspector could not identify the container from its initial bytes.']
    };
  }

  if (bytesEqual(header, 'PK\x03\x04') || bytesEqual(header, 'PK\x05\x06')) {
    return inspectZipContainer(file);
  }

  const result = {
    file,
    format: detected.format,
    category: detected.category,
    fields: [],
    canClean: true,
    notes: []
  };

  if (detected.category === 'image') {
    await parseImage(result);
  } else if (detected.category === 'audio') {
    await parseAudioMedia(result);
  } else if (detected.category === 'video') {
    await parseVideoMedia(result);
  } else if (detected.category === 'pdf') {
    await parsePdfDocument(result);
  }

  result.canClean = result.canClean && supportsSafeCleaning(result);
  return result;
}

function makePreview(file, info) {
  const wrapper = document.createElement('div');
  const category = info.category;
  if (category === 'image' || category === 'video' || category === 'audio' || category === 'pdf') {
    const url = URL.createObjectURL(file);
    if (state) state.urls.push(url);
    const tag = category === 'audio' ? 'audio' : category === 'video' ? 'video' : category === 'pdf' ? 'iframe' : 'img';
    const element = document.createElement(tag);
    element.src = url;
    if (category === 'audio' || category === 'video') element.controls = true;
    if (category === 'image') element.alt = 'Original file preview';
    if (category === 'pdf') {
      element.style.width = '100%';
      element.style.height = '300px';
    }
    if (category === 'audio') element.style.width = '100%';
    element.onerror = () => {
      wrapper.innerHTML = '<span class="generic">Preview unavailable</span>';
    };
    wrapper.appendChild(element);
    return wrapper;
  }
  wrapper.innerHTML = '<span class="generic">Preview unavailable in browser</span>';
  return wrapper;
}

/* ---- Image inspection ---- */

async function parseImage(info) {
  const file = info.file;
  if (info.format === 'svg') {
    const text = await file.text();
    inspectSvgMetadata(info, text);
    return;
  }

  if (info.format === 'bmp') {
    const bytes = await readSome(file, 16 * 1024 * 1024);
    inspectBmpMetadata(info, bytes);
    return;
  }

  if (info.format === 'heic' || info.format === 'avif') {
    info.notes.push('This ISO-BMFF image format is inspected for metadata, but no safe byte-level metadata remover is implemented. The original file will not be offered as a cleaned copy.');
  }

  const bytes = await readSome(file);
  if (info.format === 'jpeg') inspectJpegSegments(info, bytes);
  else if (info.format === 'gif') inspectGifMetadata(info, bytes);
  else if (info.format === 'webp') inspectWebpChunks(info, bytes);
  else if (info.format === 'png') inspectPngChunks(info, bytes);
  try {
    const exifModule = await loadLibraryLocal('exifreader');
    const tags = exifModule.load(bytes.buffer, { expanded: true, includeUnknown: false });
    flattenExifResult(info, tags);
  } catch (error) {
    info.notes.push(`Metadata parser warning: ${error.message || 'unknown EXIF parser error'}`);
  }
}

function flattenExifResult(info, result) {
  if (!result || typeof result !== 'object') return;
  const thumbnailSections = new Set();
  const hasThumbnailData = (key, value) => {
    if (!/thumbnail/i.test(key)) return false;
    const numeric = value && typeof value === 'object' ? value.value : value;
    if (numeric === 0 || numeric === '0') return false;
    if (value && typeof value === 'object' && value.description === '0px') return false;
    return true;
  };
  Object.keys(result).forEach(section => {
    const values = result[section];
    if (!values || typeof values !== 'object') return;
    Object.keys(values).forEach(key => {
      if (key === '_raw' || key === 'base64') return;
      const value = values[key];
      if (value && typeof value === 'object' && (value.description || value.value)) {
        const label = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
        if (/thumbnail/i.test(label)) {
          if (hasThumbnailData(key, value) && !thumbnailSections.has(section)) {
            thumbnailSections.add(section);
            addField(info.fields, section, 'Embedded thumbnail', 'Present', { category: 'thumbnail', risk: 'high' });
          }
        } else {
          addField(info.fields, section, label, value.description || value.value);
        }
      } else if (/thumbnail/i.test(key)) {
        if (hasThumbnailData(key, value) && !thumbnailSections.has(section)) {
          thumbnailSections.add(section);
          addField(info.fields, section, 'Embedded thumbnail', 'Present', { category: 'thumbnail', risk: 'high' });
        }
      } else {
        const label = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
        addField(info.fields, section, label, value);
      }
    });
  });

  const latRaw = result.gps && result.gps.Latitude;
  const lonRaw = result.gps && result.gps.Longitude;
  const lat = latRaw && typeof latRaw === 'object' ? latRaw.value : latRaw;
  const lon = lonRaw && typeof lonRaw === 'object' ? lonRaw.value : lonRaw;
  if (typeof lat === 'number' && typeof lon === 'number') {
    addField(info.fields, 'gps', 'GPS location', `${lat.toFixed(6)}, ${lon.toFixed(6)}`, { category: 'location', risk: 'high' });
    addField(info.fields, 'gps', 'GPS map', `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=16/${lat}/${lon}`, { category: 'location', risk: 'high' });
  }
}

/* ---- Video inspection ---- */

async function parseVideoMedia(info) {
  if (['mp4', 'mov', 'm4v'].includes(info.format)) {
    await parseIsoMedia(info, { isVideo: true });
    await inspectIsoMediaTracks(info);
    return;
  }
  await cleanWebmFileParse(info);
}

async function cleanWebmFileParse(info) {
  try {
    const module = await loadLibraryLocal('mediabunny');
    const input = new module.Input({ formats: module.ALL_FORMATS, source: new module.BlobSource(info.file) });
    const tags = await input.getMetadataTags();
    const format = await input.getFormat();
    addField(info.fields, 'webm', 'Container', format.name, { category: 'technical', risk: 'low' });
    flattenMediaTags(tags, info.fields, 'webm');
  } catch (error) {
    info.notes.push(`WebM inspection warning: ${error.message}`);
  }
}

function flattenMediaTags(tags, fields, source) {
  if (!tags) return;
  for (const [key, value] of Object.entries(tags)) {
    if (value === null || value === undefined) continue;
    if (key === 'images' && Array.isArray(value)) {
      if (value.length) addField(fields, source, 'Embedded images', `${value.length} image(s)`, { category: 'thumbnail', risk: 'high' });
      continue;
    }
    const text = displayValue(value);
    if (text) addField(fields, source, key, text);
  }
  if (tags.raw) {
    for (const [key, value] of Object.entries(tags.raw)) {
      const text = displayValue(value);
      if (text) addField(fields, `${source}:raw`, key, text);
    }
  }
}

/* ---- Strip orchestration ---- */

async function cleanFileInfo(info) {
  const file = info.file;
  const originalBytesLength = file.size;
  if (info.format === 'svg') {
    const text = await file.text();
    const result = cleanSvgText(text);
    const bytes = new TextEncoder().encode(result.text);
    const blob = new Blob([bytes], { type: 'image/svg+xml' });
    return { blob, bytes, actions: result.actions, method: result.method, bytesRemoved: Math.max(originalBytesLength - bytes.length, 0) };
  }

  if (info.category === 'image') {
    const bytes = await readSome(file, 256 * 1024 * 1024);
    const result = cleanImageBytes(info.format, bytes);
    if (result.safe === false) throw new Error(result.reason || 'No safe metadata remover is available for this image variant.');
    const blob = new Blob([result.bytes], { type: mimeForFormat(info.format, file.type) });
    return { blob, bytes: result.bytes, actions: result.actions, method: result.method, bytesRemoved: Math.max(originalBytesLength - result.bytes.length, result.bytesRemoved || 0) };
  }

  if (info.category === 'audio' || info.category === 'video') {
    if (info.format === 'webm' || info.format === 'mkv') {
      const result = await cleanWebmFile(file, info.format);
      const blob = new Blob([result.bytes], { type: mimeForFormat(info.format, file.type) });
      return { blob, bytes: result.bytes, actions: result.actions, method: result.method, bytesRemoved: Math.max(originalBytesLength - result.bytes.length, 0) };
    }
    if (['mp4', 'mov', 'm4v', 'm4a'].includes(info.format)) {
      const bytes = await readSome(file, MAX_WEBM_BUFFER);
      const result = cleanIsoBytes(bytes);
      const blob = new Blob([result.bytes], { type: mimeForFormat(info.format, file.type) });
      return { blob, bytes: result.bytes, actions: result.actions, method: result.method, bytesRemoved: result.bytesRemoved || 0 };
    }
    const bytes = await readSome(file, 256 * 1024 * 1024);
    const result = cleanAudioBytes(info.format, bytes);
    if (result.safe === false) throw new Error(result.reason || 'No safe metadata remover is available for this audio variant.');
    const blob = new Blob([result.bytes], { type: mimeForFormat(info.format, file.type) });
    return { blob, bytes: result.bytes, actions: result.actions, method: result.method, bytesRemoved: Math.max(originalBytesLength - result.bytes.length, 0) };
  }

  if (info.category === 'pdf') {
    const result = await cleanPdfFile(file);
    const blob = new Blob([result.bytes], { type: 'application/pdf' });
    return { blob, bytes: result.bytes, actions: result.actions, method: result.method, bytesRemoved: Math.max(originalBytesLength - result.bytes.length, 0) };
  }

  if (info.category === 'document' || info.category === 'archive') {
    const result = await cleanZipFile(file);
    const blob = new Blob([result.bytes], { type: file.type || 'application/zip' });
    return { blob, bytes: result.bytes, actions: result.actions, method: result.method, bytesRemoved: Math.max(originalBytesLength - result.bytes.length, 0) };
  }

  throw new Error('This format is supported for inspection only.');
}

function cleanImageBytes(format, bytes) {
  if (format === 'jpeg') return stripJpegSafe(bytes);
  if (format === 'png') return stripPngSafe(bytes);
  if (format === 'webp') return stripWebpSafe(bytes);
  if (format === 'gif') return stripGifSafe(bytes);
  if (format === 'tiff') return neutralizeTiffMetadata(bytes);
  if (format === 'bmp') return stripBmpTrailing(bytes);
  return { bytes, actions: ['No binary metadata remover available; original returned.'], method: 'container check' };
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

async function handleStrip() {
  if (!state || !state.inspection || !state.inspection.canClean) return;
  const button = $('stripBtn');
  button.disabled = true;
  button.innerHTML = '<span class="spinner"></span> Cleaning…';
  setStatus('info', 'Cleaning');

  try {
    const original = state.file;
    const inspection = state.inspection;
    const cleaned = await cleanFileInfo(inspection);
    const cleanedFile = new File([cleaned.blob], original.name, { type: cleaned.blob.type });
    const after = await inspectFile(cleanedFile);
    const diff = mergeFieldMaps(inspection.fields, after.fields);
    const residual = residualSensitiveFields(after.fields);
    const beforeSize = original.size;
    const afterSize = cleaned.bytes.length;

    state.cleanedFile = cleanedFile;
    renderResult({
      original,
      cleaned,
      after,
      diff,
      residual,
      beforeSize,
      afterSize,
      inspection
    });
    setStatus(residual.length ? 'danger' : 'ok', residual.length ? 'Residual metadata' : 'Verified clean');
  } catch (error) {
    console.error(error);
    $('resultSection').classList.remove('hidden');
    $('resultNotice').innerHTML = `<div class="notice danger">${escapeHtml(error.message || 'Cleaning failed. The original file was not uploaded.')}</div>`;
    setStatus('danger', 'Cleaning failed');
  } finally {
    button.disabled = false;
    button.textContent = 'Strip metadata safely';
  }
}

async function handleXCompatibleExport() {
  if (!state || !state.inspection || !state.inspection.canClean) return;
  const button = $('xExportBtn');
  button.disabled = true;
  const originalButtonText = button.textContent;
  button.innerHTML = '<span class="spinner"></span> Creating X-compatible…';
  setStatus('info', 'Creating X export');

  try {
    const original = state.file;
    const inspection = state.inspection;
    const xExport = await createXCompatibleMp4(original, inspection);
    const after = await inspectFile(xExport.file);
    const diff = mergeFieldMaps(inspection.fields, after.fields);
    const residual = residualSensitiveFields(after.fields);

    state.cleanedFile = xExport.file;
    renderResult({
      original,
      cleaned: xExport,
      after,
      diff,
      residual,
      beforeSize: original.size,
      afterSize: xExport.bytes.length,
      inspection
    });
    renderCompatibility(after);
    setStatus(residual.length ? 'danger' : 'ok', residual.length ? 'Residual metadata' : 'Verified clean and X-compatible');
  } catch (error) {
    console.error(error);
    $('resultSection').classList.remove('hidden');
    $('resultNotice').innerHTML = `<div class="notice danger">${escapeHtml(error.message || 'X-compatible export failed. The original file was not uploaded.')}</div>`;
    setStatus('danger', 'X export failed');
  } finally {
    button.disabled = false;
    button.textContent = originalButtonText;
  }
}

function renderResult(result) {
  const { diff, residual } = result;
  $('resultSection').classList.remove('hidden');
  const reportRows = [];

  diff.removed.forEach(field => {
    reportRows.push({ outcome: 'Removed', field });
  });
  diff.kept.forEach(field => {
    reportRows.push({ outcome: 'Kept', field });
  });
  diff.changed.forEach(field => {
    reportRows.push({ outcome: 'Changed', field });
  });
  diff.added.forEach(field => {
    reportRows.push({ outcome: 'Added', field });
  });

  const body = $('reportBody');
  body.innerHTML = '';
  if (!reportRows.length) {
    $('reportEmpty').classList.remove('hidden');
  } else {
    $('reportEmpty').classList.add('hidden');
    for (const row of reportRows) {
      const field = row.field;
      const value = row.outcome === 'Changed'
        ? `${field.value} → ${field.afterValue}`
        : field.value;
      const tr = document.createElement('tr');
      tr.className = row.outcome.toLowerCase();
      tr.innerHTML =
        `<td><span class="outcome ${row.outcome.toLowerCase()}">${row.outcome}</span></td>` +
        `<td>${escapeHtml(field.category)}</td>` +
        `<td><strong>${escapeHtml(field.label)}</strong><div style="color:var(--muted);font-size:.78rem;">${escapeHtml(field.source)}</div></td>` +
        `<td>${escapeHtml(value)}</td>`;
      body.appendChild(tr);
    }
  }

  $('statMethod').textContent = result.cleaned.method;
  $('statRemoved').textContent = String(diff.removed.length);
  $('statKept').textContent = String(diff.kept.length);
  $('statSize').textContent = `${formatBytes(result.beforeSize)} → ${formatBytes(result.afterSize)}`;

  const actions = result.cleaned.actions && result.cleaned.actions.length
    ? `<div style="margin-bottom:12px;font-size:.85rem;color:var(--muted);">Actions: ${result.cleaned.actions.map(escapeHtml).join(' · ')}</div>`
    : '';
  const residualText = residual.length
    ? `<div class="notice danger"><strong>Verification blocked:</strong> ${residual.length} sensitive metadata field(s) were still found after cleaning.${residual.slice(0, 8).map(f => `<div>${escapeHtml(f.label)}: ${escapeHtml(f.value)}</div>`).join('')}</div>`
    : '<div class="notice ok"><strong>Verified locally:</strong> the cleaned file was read again and no unexpected sensitive metadata was found.</div>';

  const addedWarning = diff.added.length
    ? `<div class="notice">The cleaned file contains ${diff.added.length} newly detected metadata field(s).</div>`
    : '';

  const unchangedNotice = !diff.removed.length && !diff.changed.length && !diff.added.length
    ? '<div class="notice">No metadata fields changed. The cleaned copy preserves the original bytes for this format.</div>'
    : '';

  const xNotice = result.cleaned.compatibility && !result.cleaned.compatibility.ok
    ? `<div class="notice danger"><strong>X upload check failed:</strong> ${escapeHtml(result.cleaned.compatibility.issues.join(' '))}</div>`
    : result.cleaned.compatibility
      ? '<div class="notice ok"><strong>X upload check:</strong> the cleaned MP4 uses H.264 video and AAC-LC audio.</div>'
      : '';

  $('resultNotice').innerHTML = residualText + xNotice + addedWarning + unchangedNotice + actions;
  renderCompatibility(result.after);

  $('downloadBtn').disabled = residual.length > 0;
  $('cleanedPreview').innerHTML = '';
  $('cleanedPreview').appendChild(makePreview(result.after.file, result.after));
  $('cleanedPanel').classList.remove('hidden');
}

$('downloadBtn').addEventListener('click', () => {
  if (!state || !state.cleanedFile) return;
  const url = URL.createObjectURL(state.cleanedFile);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = state.cleanedFile.name || `stripped_${state.file.name || 'file.bin'}`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
});

