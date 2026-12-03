/* ==== src/formats/document.js — ZIP, Office and OpenDocument inspection & cleaning ==== */

import { addField } from '../classify.js';
import { loadLibrary, utf8Decoder, utf8Encoder } from '../utils.js';

function documentVersionFor(name) {
  const ext = name.split('.').pop()?.toLowerCase();
  if (!ext) return null;
  if (['docx', 'xlsx', 'pptx'].includes(ext)) return ext.toUpperCase();
  if (ext === 'odt') return 'OpenDocument Text';
  if (ext === 'ods') return 'OpenDocument Spreadsheet';
  if (ext === 'odp') return 'OpenDocument Presentation';
  return null;
}

async function textEntry(zip, path) {
  const entry = zip.file(path);
  if (!entry) return null;
  return entry.async('text');
}

function xmlDoc(text) {
  return new DOMParser().parseFromString(text, 'application/xml');
}

function addXmlFields(doc, fields, source, skipNamespaces = []) {
  if (!doc) return;
  Array.from(doc.getElementsByTagName('*')).forEach(el => {
    const local = el.localName || el.tagName;
    if (!local || skipNamespaces.includes(local)) return;
    if (el.children.length === 0 && el.textContent && el.textContent.trim()) {
      addField(fields, source, local, el.textContent.trim());
    }
  });
}

async function inspectOfficePackage(info, zip) {
  for (const path of ['docProps/core.xml', 'docProps/app.xml', 'docProps/custom.xml']) {
    const text = await textEntry(zip, path);
    if (text) {
      const doc = xmlDoc(text);
      Array.from(doc.getElementsByTagName('*')).forEach(el => {
        if (el.children.length === 0 && el.textContent && el.textContent.trim()) {
          addField(info.fields, `office:${path}`, el.localName, el.textContent.trim());
        }
      });
    }
  }

  const authors = new Map();
  for (const path of pathsUnder(zip, ['word/', 'xl/', 'ppt/'])) {
    if (!/\.xml$/.test(path)) continue;
    const text = await textEntry(zip, path);
    if (!text || text.length > 20 * 1024 * 1024) continue;
    const regex = /\b(w:author|w:date|w:initials|cp:lastModifiedBy|dc:creator)="([^"]*)"/g;
    let match;
    while ((match = regex.exec(text)) !== null) {
      if (!authors.has(match[1])) authors.set(match[1], new Set());
      authors.get(match[1]).add(match[2]);
    }
  }
  for (const [attribute, values] of authors.entries()) {
    const selected = Array.from(values).slice(0, 50).join(' | ');
    addField(info.fields, 'office:authorship', attribute, selected);
  }
  if (authors.size) {
    info.notes.push('Office authorship and date attributes will be cleared while visible comments and tracked-change text remain.');
  }
}

function pathsUnder(zip, prefixes) {
  const paths = [];
  zip.forEach(path => paths.push(path));
  return paths.filter(path => prefixes.some(prefix => path.startsWith(prefix)));
}

function clearXmlTagValues(xml, localNames) {
  let output = xml;
  for (const name of localNames) {
    output = output.replace(new RegExp(`(<[^>]*?${name}[^>]*>)[^<]*(</[^>]*?>)`, 'g'), '$1$2');
  }
  return output;
}

function clearXmlAttributes(xml, attributeNames) {
  let output = xml;
  for (const name of attributeNames) {
    output = output.replace(new RegExp(`\\s${name}="[^"]*"`, 'g'), '');
  }
  return output;
}

async function inspectOdfPackage(info, zip) {
  const text = await textEntry(zip, 'meta.xml');
  if (!text) return;
  const doc = xmlDoc(text);
  Array.from(doc.getElementsByTagName('*')).forEach(el => {
    if (el.children.length === 0 && el.textContent && el.textContent.trim()) {
      addField(info.fields, 'odf:meta', el.localName, el.textContent.trim());
    }
  });
}

function stripAllLeafText(xml) {
  return xml.replace(/>([^<]+)</g, (match, text) => (text.trim() ? '><' : match));
}

function removeThumbnailRelationships(xml) {
  return xml.replace(/<Relationship\b[^>]*Target="[^"]*thumbnail\.(?:jpe?g|png)"[^>]*\/>/gi, '');
}

function removeOdfThumbnailManifest(xml) {
  return xml.replace(/<manifest:file-entry\b[^>]*full-path="Thumbnails\/thumbnail\.(?:jpe?g|png)"[^>]*\/>/gi, '');
}

export async function inspectZipContainer(file) {
  const module = await loadLibrary('jszip');
  const JSZip = module.default;
  const buffer = await file.arrayBuffer();
  let zip;
  try {
    zip = await JSZip.loadAsync(buffer);
  } catch (error) {
    return {
      file,
      format: 'zip',
      category: 'archive',
      fields: [],
      canClean: false,
      notes: [`This ZIP package could not be parsed (${error.message || 'unknown ZIP error'}). Encrypted or unsupported archives are inspect-only.`]
    };
  }
  const paths = [];
  zip.forEach((path, entry) => {
    if (!entry.dir) paths.push(path);
  });

  let format = 'zip';
  if (zip.file('word/document.xml')) format = 'docx';
  else if (zip.file('xl/workbook.xml')) format = 'xlsx';
  else if (zip.file('ppt/presentation.xml')) format = 'pptx';
  else if (zip.file('mimetype') && zip.file('content.xml')) format = 'odf';

  const info = {
    file,
    format,
    category: format === 'zip' ? 'archive' : 'document',
    fields: [],
    canClean: true,
    notes: []
  };

  const comment = zip.comment || '';
  addField(info.fields, 'zip', 'Archive comment', comment);
  addField(info.fields, 'zip', 'Entry count', paths.length, { category: 'technical', risk: 'low' });
  addField(info.fields, 'zip', 'Entry names', paths.slice(0, 50).join(', '), { category: 'technical', risk: 'low' });
  if (documentVersionFor(file.name)) addField(info.fields, 'zip', 'Container type', documentVersionFor(file.name), { category: 'technical', risk: 'low' });

  const signatures = paths.filter(path => /^_xmlsignatures\//i.test(path) || /^META-INF\/.*(?:signature|documentsignature)/i.test(path));
  if (signatures.length) {
    addField(info.fields, 'zip', 'Digital signature parts', signatures.join(', '), { category: 'software', risk: 'high' });
    info.notes.push('This package contains digital signatures. Rewriting it would invalidate them, so cleaning is disabled.');
    info.canClean = false;
  }

  const thumbnails = paths.filter(path => /^(?:docProps\/thumbnail\.|Thumbnails\/thumbnail\.)/i.test(path));
  if (thumbnails.length) {
    addField(info.fields, 'zip', 'Embedded thumbnail', thumbnails.join(', '), { category: 'thumbnail', risk: 'high' });
    info.notes.push('The package thumbnail will be removed; it can reveal document content.');
  }

  if (format === 'docx' || format === 'xlsx' || format === 'pptx') {
    await inspectOfficePackage(info, zip);
  } else if (format === 'odf') {
    await inspectOdfPackage(info, zip);
  }

  return info;
}

export async function cleanZipFile(file) {
  const module = await loadLibrary('jszip');
  const JSZip = module.default;
  const zip = await JSZip.loadAsync(await file.arrayBuffer());
  const isOdf = !!zip.file('mimetype') && !!zip.file('content.xml');
  const inputEntries = [];
  zip.forEach((path, entry) => {
    if (!entry.dir) inputEntries.push({ path, entry });
  });

  const cleanedEntries = [];
  let cleanedXml = 0;
  let removedThumbnails = 0;
  const attributesToClear = [
    'w:author', 'w:date', 'w:initials', 'cp:lastModifiedBy', 'dc:creator',
    'meta:creation-date', 'meta:date', 'meta:printed-by', 'meta:initial-creator', 'meta:creator',
    'w:rsidRoot', 'w:rsid', 'w:rsidR', 'w:rsidRDefault', 'w:rsidRPr', 'w:rsidP', 'w:rsidDel', 'w:rsidSect'
  ];

  for (const { path, entry } of inputEntries) {
    if (/^(?:docProps\/thumbnail\.|Thumbnails\/thumbnail\.)/i.test(path)) {
      removedThumbnails++;
      continue;
    }
    let data = await entry.async('uint8array');
    if (/\.(xml|rels)$/i.test(path)) {
      const text = utf8Decoder.decode(data);
      let cleaned = clearXmlAttributes(text, attributesToClear);
      if (/(?:^|\/)(?:core|app|custom)\.xml$/i.test(path)) {
        cleaned = stripAllLeafText(cleaned);
      }
      if (/(?:^|\/)meta\.xml$/i.test(path)) {
        cleaned = stripAllLeafText(cleaned);
      }
      if (/\.rels$/i.test(path)) {
        cleaned = removeThumbnailRelationships(cleaned);
      }
      if (/(?:^|\/)META-INF\/manifest\.xml$/i.test(path)) {
        cleaned = removeOdfThumbnailManifest(cleaned);
      }
      if (cleaned !== text) cleanedXml++;
      data = utf8Encoder.encode(cleaned);
    }
    cleanedEntries.push({ path, data });
  }

  const output = new JSZip();
  if (isOdf) {
    const mimetype = cleanedEntries.find(item => item.path === 'mimetype');
    if (mimetype) output.file('mimetype', mimetype.data, { compression: 'STORE' });
  }
  for (const item of cleanedEntries) {
    if (isOdf && item.path === 'mimetype') continue;
    output.file(item.path, item.data);
  }

  const bytes = await output.generateAsync({
    type: 'uint8array',
    date: new Date(Date.UTC(1980, 0, 1)),
    compression: 'DEFLATE',
    compressionOptions: { level: 6 }
  });
  const actions = ['Removed archive comments and normalized ZIP entry timestamps'];
  if (cleanedXml) actions.push(`Cleared metadata and authorship data in ${cleanedXml} XML/relationship parts`);
  if (removedThumbnails) actions.push(`Removed ${removedThumbnails} embedded package thumbnail(s)`);
  actions.push('Preserved package content entries');
  return { bytes, actions, method: 'package rewrite' };
}
