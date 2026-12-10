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
  parseIsoMedia, cleanIsoBytes
} from './formats/iso.js';
import {
  inspectIsoMediaTracks, inspectWebmMedia, createSocialCompatibleMp4, cleanWebmFile
} from './formats/media.js';
import { inspectZipContainer, cleanZipFile } from './formats/document.js';
import { parsePdfDocument, cleanPdfFile } from './formats/pdf.js';
import { cleanSvgText } from './formats/svg-clean.js';
import {
  escapeHtml, formatBytes, asciiBytes, bytesEqual, displayValue,
  loadLibrary, MAX_INSPECT_BYTES, MAX_WEBM_BUFFER
} from './utils.js';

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

/* ==== UI helpers: motion, announcements, toasts ==== */

const OUTCOME_LABEL = { removed: 'Removed', changed: 'Changed', added: 'Added', kept: 'Kept' };
const STEPS = ['select', 'review', 'clean', 'download'];
let currentStep = 'select';
let announceTimer = null;

const prefersReducedMotion = () =>
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const scrollMode = () => (prefersReducedMotion() ? 'auto' : 'smooth');

function announce(text) {
  const region = $('liveRegion');
  if (!region) return;
  clearTimeout(announceTimer);
  region.textContent = '';
  announceTimer = setTimeout(() => { region.textContent = text; }, 60);
}

function showToast(message, kind = 'info') {
  const wrap = $('toastWrap');
  if (!wrap) return;
  const toast = document.createElement('div');
  toast.className = `toast ${kind}`;
  toast.textContent = message;
  wrap.appendChild(toast);
  setTimeout(() => {
    toast.classList.add('hide');
    setTimeout(() => toast.remove(), 260);
  }, 2400);
}

function flashElement(el) {
  if (!el || prefersReducedMotion()) return;
  el.classList.remove('pulse');
  // Force a reflow so the animation restarts on repeat flashes.
  void el.offsetWidth;
  el.classList.add('pulse');
  setTimeout(() => el.classList.remove('pulse'), 2300);
}

const COPY_ICON =
  '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';

function valueCellHtml(value) {
  const text = String(value ?? '');
  const copy = `<button type="button" class="copy-btn" data-copy="${escapeHtml(text)}" title="Copy value" aria-label="Copy value">${COPY_ICON}</button>`;
  if (/^https?:\/\/\S+$/i.test(text)) {
    return `<a class="value-link" href="${escapeHtml(text)}" target="_blank" rel="noopener noreferrer">${escapeHtml(text)}</a>${copy}`;
  }
  return `<span class="value-text">${escapeHtml(text)}</span>${copy}`;
}

/* ==== Step mini-nav ==== */

function renderStepNav() {
  const idx = STEPS.indexOf(currentStep);
  document.querySelectorAll('#stepNav .step').forEach(btn => {
    const i = STEPS.indexOf(btn.dataset.step);
    btn.classList.toggle('is-done', i < idx);
    if (i === idx) btn.setAttribute('aria-current', 'step');
    else btn.removeAttribute('aria-current');
  });
}

function setStep(name) {
  if (!STEPS.includes(name)) return;
  currentStep = name;
  renderStepNav();
}

function focusStep(name) {
  const behavior = scrollMode();
  if (name === 'select') {
    window.scrollTo({ top: 0, behavior });
    const zone = $('dropZone');
    if (zone) zone.focus({ preventScroll: true });
    return;
  }
  if (name === 'review') {
    const section = $('metaSection');
    if (section && !section.classList.contains('hidden')) {
      section.scrollIntoView({ behavior, block: 'start' });
    } else {
      window.scrollTo({ top: 0, behavior });
    }
    return;
  }
  if (name === 'clean') {
    const strip = $('stripBtn');
    if (strip && !strip.classList.contains('hidden') && !strip.disabled) {
      strip.focus({ preventScroll: true });
      flashElement(strip);
    } else if (state && state.cleanedFile) {
      focusStep('download');
    } else {
      focusStep('review');
    }
    return;
  }
  if (name === 'download') {
    const section = $('resultSection');
    if (section && !section.classList.contains('hidden')) {
      section.scrollIntoView({ behavior, block: 'start' });
      section.focus({ preventScroll: true });
    } else {
      focusStep('clean');
    }
  }
}

/* ==== Sticky action bar state machine ==== */

function updateActionBar() {
  const bar = $('actionBar');
  const stripBtn = $('stripBtn');
  const downloadBtn = $('downloadBtn');
  const resetBtn = $('resetBtn');
  if (!bar || !stripBtn || !downloadBtn || !resetBtn) return;

  if (!state || !state.file) {
    bar.classList.add('hidden');
    return;
  }
  bar.classList.remove('hidden');

  const cleaned = !!state.cleanedFile;
  const inspection = state.inspection;
  const canClean = !!(inspection && inspection.canClean);
  const residual = state.residualCount || 0;

  $('barFileName').textContent = state.file.name;
  $('barFileMeta').textContent = state.contextLine || formatBytes(state.file.size);

  /* Strip button: visible until a cleaned copy exists. */
  const stripVisible = !cleaned;
  stripBtn.classList.toggle('hidden', !stripVisible);
  stripBtn.disabled = state.cleaning || !canClean;
  if (state.cleaning) {
    stripBtn.classList.add('btn-primary');
    stripBtn.classList.remove('btn-outline');
    stripBtn.innerHTML = '<span class="spinner"></span> Cleaning…';
  } else {
    stripBtn.textContent = inspection ? stripButtonLabel(inspection) : 'Strip metadata safely';
  }

  /* Download: only once a cleaned copy exists. */
  downloadBtn.classList.toggle('hidden', !cleaned);
  downloadBtn.disabled = residual > 0;
  downloadBtn.title = residual > 0
    ? 'Blocked: sensitive metadata remains in the cleaned file'
    : '';

  /* Exactly one primary button at a time. */
  const downloadIsPrimary = cleaned && residual === 0;
  const stripIsPrimary = stripVisible && !state.cleaning && canClean;
  stripBtn.classList.toggle('btn-primary', stripIsPrimary);
  stripBtn.classList.toggle('btn-outline', stripVisible && !stripIsPrimary);
  downloadBtn.classList.toggle('btn-primary', downloadIsPrimary);
  downloadBtn.classList.toggle('btn-outline', cleaned && !downloadIsPrimary);
}

function resetReportChips() {
  const chips = $('reportChips');
  if (!chips) return;
  chips.classList.add('hidden');
  chips.querySelectorAll('.chip').forEach(chip => {
    const active = chip.dataset.outcome === 'all';
    chip.classList.toggle('is-active', active);
    chip.setAttribute('aria-pressed', String(active));
    const count = chip.querySelector('.chip-count');
    if (count) count.textContent = '0';
  });
}

function setActiveChip(outcome) {
  document.querySelectorAll('#reportChips .chip').forEach(chip => {
    const active = chip.dataset.outcome === outcome;
    chip.classList.toggle('is-active', active);
    chip.setAttribute('aria-pressed', String(active));
  });
}

function resetStateUI() {
  if (state && state.urls) state.urls.forEach(revokeUrl);
  state = null;
  currentStep = 'select';
  renderStepNav();
  ['fileSummary', 'previewGrid', 'metaSection', 'compatibilitySection', 'resultSection', 'cleanedPanel', 'metaInspecting', 'filterEmpty'].forEach(id => {
    const el = $(id);
    if (el) el.classList.add('hidden');
  });
  const metaBody = $('metaBody');
  const reportBody = $('reportBody');
  const techBody = $('techBody');
  if (metaBody) metaBody.innerHTML = '';
  if (reportBody) reportBody.innerHTML = '';
  if (techBody) techBody.innerHTML = '';
  const privacySummary = $('privacySummary');
  if (privacySummary) { privacySummary.classList.add('hidden'); privacySummary.textContent = ''; }
  const sensitiveWrap = $('sensitiveWrap');
  if (sensitiveWrap) sensitiveWrap.classList.add('hidden');
  const technicalDetails = $('technicalDetails');
  if (technicalDetails) technicalDetails.classList.add('hidden');
  const metaEmpty = $('metaEmpty');
  const reportEmpty = $('reportEmpty');
  if (metaEmpty) metaEmpty.classList.add('hidden');
  if (reportEmpty) reportEmpty.classList.add('hidden');
  const metaFilter = $('metaFilter');
  if (metaFilter) { metaFilter.value = ''; metaFilter.classList.add('hidden'); }
  const filterCount = $('filterCount');
  if (filterCount) { filterCount.textContent = ''; filterCount.classList.add('hidden'); }
  resetReportChips();
  const resultNotice = $('resultNotice');
  if (resultNotice) resultNotice.innerHTML = '';
  const originalPreview = $('originalPreview');
  const cleanedPreview = $('cleanedPreview');
  if (originalPreview) originalPreview.innerHTML = 'Preview unavailable';
  if (cleanedPreview) cleanedPreview.innerHTML = 'Preview unavailable';
  const fileInput = $('fileInput');
  if (fileInput) fileInput.value = '';
  const dropZone = $('dropZone');
  if (dropZone) {
    dropZone.classList.remove('compact');
    dropZone.setAttribute('aria-label', 'Choose a media file to inspect');
  }
  updateActionBar();
}

function openFilePicker() {
  const input = $('fileInput');
  if (input) input.click();
}

function resetAll() {
  const hadFile = !!(state && state.file);
  resetStateUI();
  window.scrollTo({ top: 0, behavior: scrollMode() });
  const zone = $('dropZone');
  if (zone) zone.focus({ preventScroll: true });
  if (hadFile) announce('Cleared. Choose a new file.');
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

  dropZone.addEventListener('dragleave', () => {
    dropZone.classList.remove('dragover');
  });

  dropZone.addEventListener('click', () => openFilePicker());

  dropZone.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
      e.preventDefault();
      openFilePicker();
    }
  });

  fileInput.addEventListener('change', e => {
    if (e.target.files && e.target.files.length) handleFile(e.target.files[0]);
  });

  $('resetBtn').addEventListener('click', resetAll);
  $('stripBtn').addEventListener('click', handleStrip);
  $('downloadBtn').addEventListener('click', downloadCleaned);

  $('metaFilter').addEventListener('input', applyMetaFilter);

  $('reportChips').addEventListener('click', e => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    setActiveChip(chip.dataset.outcome);
    applyReportFilter(chip.dataset.outcome);
  });

  $('stepNav').addEventListener('click', e => {
    const step = e.target.closest('.step');
    if (step) focusStep(step.dataset.step);
  });

  const dialog = $('shortcutsDialog');
  $('shortcutsHelpBtn').addEventListener('click', () => {
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
    const closeBtn = $('shortcutsCloseBtn');
    if (closeBtn) closeBtn.focus();
  });
  $('shortcutsCloseBtn').addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', e => {
    if (e.target === dialog) dialog.close();
  });
  dialog.addEventListener('close', () => {
    const helpBtn = $('shortcutsHelpBtn');
    if (helpBtn) helpBtn.focus();
  });

  document.addEventListener('click', onDelegatedClick);
  document.addEventListener('keydown', onGlobalKeyDown);
  initWindowDragDrop();
}

initEventHandlers();

async function handleFile(file) {
  resetStateUI();
  state = { file, urls: [] };

  const dropZone = $('dropZone');
  dropZone.classList.add('compact');
  dropZone.setAttribute('aria-label', 'Replace file — drop another or click to browse');

  $('fileSummary').classList.remove('hidden');
  $('fileName').textContent = file.name;
  $('fileMeta').textContent = `${file.type || 'unknown type'} · ${formatBytes(file.size)}`;
  $('metaInspecting').classList.remove('hidden');
  setStep('review');
  setStatus('info', 'Inspecting');
  $('fileSummary').focus({ preventScroll: true });

  try {
    const inspection = await inspectFile(file);
    state.inspection = inspection;
    $('metaInspecting').classList.add('hidden');
    renderInspection(inspection);
    const suffix = state.sensitiveCount
      ? ` · ${state.sensitiveCount} sensitive`
      : '';
    setStatus(inspection.canClean ? 'ok' : 'warn',
      inspection.canClean ? `Ready to clean${suffix}` : 'Inspect only');
  } catch (error) {
    console.error(error);
    $('metaInspecting').classList.add('hidden');
    const metaEmpty = $('metaEmpty');
    if (metaEmpty) {
      metaEmpty.classList.remove('hidden');
      metaEmpty.textContent = error.message || 'Could not inspect this file.';
    }
    setStatus('danger', 'Inspection failed');
    showToast(error.message || 'Could not inspect this file.', 'danger');
  }
}

function setStatus(kind, text) {
  const pill = $('fileStatus');
  if (pill) {
    pill.className = `status-pill ${kind}`;
    pill.textContent = text;
  }
  if (state) state.contextLine = text;
  updateActionBar();
  announce(text);
}

function renderInspection(inspection) {
  state.metaRows = [];
  const body = $('metaBody');
  const techBody = $('techBody');
  body.innerHTML = '';
  techBody.innerHTML = '';
  const sensitive = inspection.fields.filter(field => field.risk === 'high' || field.risk === 'medium');
  const technical = inspection.fields.filter(field => field.risk !== 'high' && field.risk !== 'medium');
  state.sensitiveCount = sensitive.length;
  const privacySummary = $('privacySummary');
  const sensitiveWrap = $('sensitiveWrap');
  const technicalDetails = $('technicalDetails');
  const metaFilter = $('metaFilter');
  const filterCount = $('filterCount');

  if (!inspection.fields.length) {
    $('metaEmpty').classList.remove('hidden');
    privacySummary.classList.add('hidden');
    sensitiveWrap.classList.add('hidden');
    technicalDetails.classList.add('hidden');
    metaFilter.classList.add('hidden');
    filterCount.classList.add('hidden');
  } else {
    $('metaEmpty').classList.add('hidden');
    if (sensitive.length) {
      privacySummary.textContent = `${sensitive.length} sensitive field${sensitive.length === 1 ? '' : 's'} found — review before sharing.`;
      privacySummary.classList.remove('hidden');
      sensitiveWrap.classList.remove('hidden');
      for (const field of sensitive) {
        const row = document.createElement('tr');
        row.innerHTML =
          `<td><div class="field-name"><strong>${escapeHtml(field.label)}</strong>` +
          `<span class="risk-badge ${escapeHtml(field.risk)}">${escapeHtml(field.risk)}</span></div>` +
          `<div class="meta-sub">${escapeHtml(field.source)}</div></td>` +
          `<td class="value-cell">${valueCellHtml(field.value)}</td>`;
        body.appendChild(row);
        state.metaRows.push({
          row,
          text: `${field.label} ${field.value} ${field.source} ${field.risk}`.toLowerCase(),
          groupHeader: null
        });
      }
    } else {
      privacySummary.textContent = 'No sensitive metadata found. Only technical details were detected.';
      privacySummary.classList.remove('hidden');
      sensitiveWrap.classList.add('hidden');
    }
    if (technical.length) {
      technicalDetails.classList.remove('hidden');
      $('techCount').textContent = String(technical.length);
      const groups = new Map();
      for (const field of technical) {
        const key = field.source || 'other';
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(field);
      }
      for (const [source, fields] of groups) {
        const headerRow = document.createElement('tr');
        headerRow.className = 'group-row';
        headerRow.innerHTML = `<td colspan="2">${escapeHtml(source)}</td>`;
        techBody.appendChild(headerRow);
        for (const field of fields) {
          const row = document.createElement('tr');
          row.innerHTML =
            `<td>${escapeHtml(field.label)}</td>` +
            `<td class="value-cell">${valueCellHtml(field.value)}</td>`;
          techBody.appendChild(row);
          state.metaRows.push({
            row,
            text: `${field.label} ${field.value} ${source}`.toLowerCase(),
            groupHeader: headerRow
          });
        }
      }
    } else {
      technicalDetails.classList.add('hidden');
    }
    metaFilter.classList.remove('hidden');
    applyMetaFilter();
  }
  $('metaSection').classList.remove('hidden');
  const original = $('originalPreview');
  original.innerHTML = '';
  original.appendChild(makePreview(inspection.file, inspection));
  $('previewGrid').classList.remove('hidden');
  updateActionBar();
  renderCompatibility(inspection);
}

function applyMetaFilter() {
  const input = $('metaFilter');
  if (!input || !state || !state.metaRows) return;
  const query = input.value.trim().toLowerCase();
  let visible = 0;
  const groupVisible = new Map();
  for (const item of state.metaRows) {
    const match = !query || item.text.includes(query);
    item.row.classList.toggle('hidden', !match);
    if (match) {
      visible++;
      if (item.groupHeader) {
        groupVisible.set(item.groupHeader, (groupVisible.get(item.groupHeader) || 0) + 1);
      }
    }
  }
  for (const item of state.metaRows) {
    if (item.groupHeader) {
      item.groupHeader.classList.toggle('hidden', !groupVisible.get(item.groupHeader));
    }
  }
  const total = state.metaRows.length;
  const filterCount = $('filterCount');
  filterCount.textContent = query
    ? `Showing ${visible} of ${total} fields`
    : `${total} field${total === 1 ? '' : 's'}`;
  filterCount.classList.remove('hidden');
  const filterEmpty = $('filterEmpty');
  filterEmpty.classList.toggle('hidden', !(query && visible === 0));
}

function stripButtonLabel(inspection) {
  if (!inspection.canClean) return 'No safe cleaning available';
  return inspection.category === 'video' ? 'Strip metadata & make compatible' : 'Strip metadata safely';
}

function renderCompatibility(inspection) {
  const section = $('compatibilitySection');
  const notice = $('compatibilityNotice');
  const compatibility = inspection.compatibility;
  if (!compatibility) {
    section.classList.add('hidden');
    updateActionBar();
    return;
  }

  section.classList.remove('hidden');
  const detailItems = [];
  if (compatibility.issues.length) {
    detailItems.push(`<div><strong>Blocking issues</strong><ul>${compatibility.issues.map(item => `<li>${escapeHtml(item)}</li>`).join('')}</ul></div>`);
  }
  if (compatibility.capabilities && compatibility.capabilities.length) {
    detailItems.push(`<div><strong>Local limits</strong><ul>${compatibility.capabilities.map(item => `<li>${escapeHtml(item)}</li>`).join('')}</ul></div>`);
  }
  if (compatibility.recommendations.length) {
    detailItems.push(`<div><strong>Notes</strong><ul>${compatibility.recommendations.map(item => `<li>${escapeHtml(item)}</li>`).join('')}</ul></div>`);
  }
  const verdict = compatibility.ok
    ? `This file meets the shared social baseline — compatible with ${compatibility.platforms.join(', ')}.`
    : `Some platforms may reject this file — ${compatibility.issues[0]}` +
      (compatibility.issues.length > 1 ? ` (+${compatibility.issues.length - 1} more — see details)` : '');
  notice.className = compatibility.ok ? 'notice ok' : 'notice';
  notice.innerHTML =
    `<strong>Social media:</strong> ${escapeHtml(verdict)}` +
    (detailItems.length ? `<details class="compat-details"><summary>Details</summary>${detailItems.join('')}</details>` : '');
  updateActionBar();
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
  await inspectWebmMedia(info);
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
  if (!state || !state.inspection || !state.inspection.canClean || state.cleanedFile) return;
  state.cleaning = true;
  setStep('clean');
  updateActionBar();
  setStatus('info', 'Cleaning');

  try {
    const original = state.file;
    const inspection = state.inspection;
    let cleaned = null;
    let fallbackNotice = null;

    if (inspection.category === 'video') {
      const compatibility = inspection.compatibility;
      if (compatibility && !compatibility.ok && compatibility.canLocalExport) {
        try {
          cleaned = await createSocialCompatibleMp4(original, inspection);
        } catch (error) {
          console.warn('Social-compatible conversion failed; falling back to lossless cleaning.', error);
          fallbackNotice = error.message || 'conversion unavailable';
        }
      } else if (compatibility && !compatibility.ok && compatibility.capabilities && compatibility.capabilities.length) {
        fallbackNotice = compatibility.capabilities.join(' ');
      }
    }

    if (!cleaned) cleaned = await cleanFileInfo(inspection);

    const cleanedFile = new File([cleaned.blob],
      cleaned.compatibility ? cleaned.file.name : original.name,
      { type: cleaned.blob.type });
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
      fallbackNotice,
      inspection
    });
    setStatus(residual.length ? 'danger' : 'ok',
      residual.length
        ? `${residual.length} residual field${residual.length === 1 ? '' : 's'} — download blocked`
        : (cleaned.compatibility ? 'Verified clean & social-ready' : 'Verified clean'));
  } catch (error) {
    console.error(error);
    $('resultSection').classList.remove('hidden');
    $('resultNotice').innerHTML = `<div class="notice danger">${escapeHtml(error.message || 'Cleaning failed. The original file was not uploaded.')}</div>`;
    setStatus('danger', 'Cleaning failed');
    showToast(error.message || 'Cleaning failed.', 'danger');
  } finally {
    state.cleaning = false;
    updateActionBar();
  }
}

function renderResult(result) {
  const { diff, residual } = result;
  state.residualCount = residual.length;
  const section = $('resultSection');
  section.classList.remove('hidden');
  setStep('download');

  const rows = [
    ...diff.removed.map(field => ({ outcome: 'removed', field })),
    ...diff.changed.map(field => ({ outcome: 'changed', field })),
    ...diff.added.map(field => ({ outcome: 'added', field })),
    ...diff.kept.map(field => ({ outcome: 'kept', field }))
  ];

  const body = $('reportBody');
  body.innerHTML = '';
  state.reportRows = [];
  for (const row of rows) {
    const field = row.field;
    const value = row.outcome === 'changed' ? `${field.value} → ${field.afterValue}` : field.value;
    const cls = row.outcome;
    const tr = document.createElement('tr');
    tr.className = cls;
    tr.dataset.outcome = cls;
    tr.innerHTML =
      `<td><span class="outcome ${cls}">${OUTCOME_LABEL[cls]}</span></td>` +
      `<td><strong>${escapeHtml(field.label)}</strong></td>` +
      `<td class="value-cell">${valueCellHtml(value)}</td>`;
    body.appendChild(tr);
    state.reportRows.push({ row: tr, outcome: cls });
  }

  for (const key of ['removed', 'changed', 'added', 'kept']) {
    const chip = document.querySelector(`#reportChips .chip[data-outcome="${key}"]`);
    if (chip) {
      const count = chip.querySelector('.chip-count');
      if (count) count.textContent = String(diff[key].length);
    }
  }
  const chips = $('reportChips');
  chips.classList.toggle('hidden', rows.length === 0);
  setActiveChip('all');
  applyReportFilter('all');

  $('statMethod').textContent = result.cleaned.method;
  $('statRemoved').textContent = String(diff.removed.length);
  $('statKept').textContent = String(diff.kept.length);
  $('statSize').textContent = `${formatBytes(result.beforeSize)} → ${formatBytes(result.afterSize)}`;

  const actions = result.cleaned.actions && result.cleaned.actions.length
    ? `<details class="compat-details"><summary>What was done</summary><ul>${result.cleaned.actions.map(item => `<li>${escapeHtml(item)}</li>`).join('')}</ul></details>`
    : '';
  const residualText = residual.length
    ? `<div class="notice danger"><strong>Verification blocked:</strong> ${residual.length} sensitive metadata field(s) were still found after cleaning.${residual.slice(0, 8).map(f => `<div>${escapeHtml(f.label)}: ${escapeHtml(f.value)}</div>`).join('')}</div>`
    : '<div class="notice ok"><strong>Verified locally:</strong> the cleaned file was read again and no unexpected sensitive metadata was found.</div>';

  const riskyAdded = diff.added.filter(field => field.risk === 'high' || field.risk === 'medium');
  const addedWarning = riskyAdded.length
    ? `<div class="notice">The cleaned file contains ${riskyAdded.length} newly detected sensitive field(s).</div>`
    : '';

  const unchangedNotice = !diff.removed.length && !diff.changed.length && !diff.added.length
    ? '<div class="notice">No metadata fields changed. The cleaned copy preserves the original bytes for this format.</div>'
    : '';

  const social = (result.after && result.after.compatibility) || result.cleaned.compatibility;
  const socialNotice = social
    ? (social.ok
      ? `<div class="notice ok"><strong>Social-ready:</strong> verified compatible with ${escapeHtml(social.platforms.join(', '))}.</div>`
      : `<div class="notice danger"><strong>Social compatibility check failed:</strong> ${escapeHtml(social.issues.join(' '))}</div>`)
    : '';
  const fallbackText = result.fallbackNotice
    ? `<div class="notice"><strong>Social-compatible conversion was not possible:</strong> ${escapeHtml(result.fallbackNotice)} The lossless cleaned copy was returned instead.</div>`
    : '';

  $('resultNotice').innerHTML = residualText + socialNotice + fallbackText + addedWarning + unchangedNotice + actions;
  renderCompatibility(result.after);

  $('cleanedPreview').innerHTML = '';
  $('cleanedPreview').appendChild(makePreview(result.after.file, result.after));
  $('cleanedPanel').classList.remove('hidden');

  section.scrollIntoView({ behavior: scrollMode(), block: 'start' });
  section.focus({ preventScroll: true });
  const downloadBtn = $('downloadBtn');
  if (downloadBtn && !downloadBtn.classList.contains('hidden') && !downloadBtn.disabled) {
    flashElement(downloadBtn);
  }
}

function applyReportFilter(outcome) {
  const rows = state.reportRows || [];
  let visible = 0;
  for (const item of rows) {
    const show = outcome === 'all' ? item.outcome !== 'kept' : item.outcome === outcome;
    item.row.classList.toggle('hidden', !show);
    if (show) visible++;
  }
  const empty = $('reportEmpty');
  if (!rows.length || visible === 0) {
    empty.classList.remove('hidden');
    empty.textContent = !rows.length || outcome === 'all'
      ? 'No metadata fields changed.'
      : `No ${OUTCOME_LABEL[outcome].toLowerCase()} fields.`;
  } else {
    empty.classList.add('hidden');
  }
}

function downloadCleaned() {
  if (!state || !state.cleanedFile) return;
  const button = $('downloadBtn');
  if (button.disabled) {
    showToast('Download is blocked until residual metadata is resolved.', 'danger');
    return;
  }
  const url = URL.createObjectURL(state.cleanedFile);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = state.cleanedFile.name || `stripped_${state.file.name || 'file.bin'}`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  showToast('Download started', 'ok');
}

/* ==== Delegated interactions ==== */

async function onDelegatedClick(event) {
  const button = event.target.closest('.copy-btn');
  if (!button) return;
  event.preventDefault();
  event.stopPropagation();
  const text = button.getAttribute('data-copy') || '';
  let copied = false;
  try {
    await navigator.clipboard.writeText(text);
    copied = true;
  } catch {
    try {
      const helper = document.createElement('textarea');
      helper.value = text;
      helper.style.position = 'fixed';
      helper.style.opacity = '0';
      document.body.appendChild(helper);
      helper.select();
      copied = document.execCommand('copy');
      helper.remove();
    } catch {
      copied = false;
    }
  }
  showToast(copied ? 'Value copied to clipboard' : 'Could not copy value', copied ? 'ok' : 'danger');
}

function onGlobalKeyDown(event) {
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  const target = event.target;
  if (target instanceof HTMLElement &&
      (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' || target.isContentEditable)) return;
  const dialog = $('shortcutsDialog');
  if (dialog && dialog.open) return; // Esc and Tab are handled natively while open
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  if (key === '?') {
    event.preventDefault();
    $('shortcutsHelpBtn').click();
    return;
  }
  if (key === 'o') {
    event.preventDefault();
    openFilePicker();
    return;
  }
  if (key === 's') {
    const strip = $('stripBtn');
    if (strip && !strip.classList.contains('hidden') && !strip.disabled) {
      event.preventDefault();
      handleStrip();
    }
    return;
  }
  if (key === 'd') {
    const download = $('downloadBtn');
    if (download && !download.classList.contains('hidden')) {
      event.preventDefault();
      downloadCleaned();
    }
    return;
  }
  if (key === 'n') {
    event.preventDefault();
    resetAll();
  }
}

/* ==== Page-wide drag & drop ==== */

const hasDragFiles = (event) =>
  !!(event.dataTransfer && Array.from(event.dataTransfer.types || []).includes('Files'));

let dragDepth = 0;

function hideDropOverlay() {
  dragDepth = 0;
  const overlay = $('dropOverlay');
  if (overlay) overlay.classList.add('hidden');
}

function initWindowDragDrop() {
  window.addEventListener('dragenter', event => {
    if (!hasDragFiles(event)) return;
    event.preventDefault();
    dragDepth++;
    const overlay = $('dropOverlay');
    if (overlay) overlay.classList.remove('hidden');
  });

  window.addEventListener('dragover', event => {
    if (hasDragFiles(event)) event.preventDefault();
  });

  window.addEventListener('dragleave', event => {
    if (!hasDragFiles(event)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) hideDropOverlay();
  });

  window.addEventListener('drop', event => {
    if (!hasDragFiles(event)) return;
    event.preventDefault();
    hideDropOverlay();
    const files = event.dataTransfer.files;
    if (files && files.length) handleFile(files[0]);
  });

  window.addEventListener('blur', hideDropOverlay);
}

/* ==== Initial paint ==== */

renderStepNav();
updateActionBar();

