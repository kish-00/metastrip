/* ==== src/formats/pdf.js — PDF metadata inspection & cleaning ==== */

import { addField } from '../classify.js';
import { loadLibrary, utf8Decoder } from '../utils.js';

function pdfValueToText(value) {
  if (!value) return '';
  if (typeof value.decodeText === 'function') {
    try { return value.decodeText(); } catch (_) {}
  }
  if (typeof value.asString === 'function') return value.asString();
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function parseXmpXml(text, fields) {
  if (!text) return;
  try {
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    const elements = Array.from(doc.getElementsByTagName('*')).filter(el => el.children.length === 0);
    for (const el of elements) {
      const label = `${el.prefix ? el.prefix + ':' : ''}${el.localName}`;
      addField(fields, 'pdf:xmp', label, el.textContent);
      for (const attr of Array.from(el.attributes || [])) {
        addField(fields, 'pdf:xmp', `${label} @${attr.name}`, attr.value);
      }
    }
  } catch (_) {
    addField(fields, 'pdf:xmp', 'Raw XMP', text);
  }
}

function isPdfRefObject(obj) {
  return !!obj && typeof obj === 'object' && typeof obj.tag === 'string' && /^\d+ \d+ R$/u.test(obj.tag);
}

function pdfDictEntry(obj, name) {
  if (!obj || typeof obj.entries !== 'function') return null;
  for (const [key, value] of obj.entries()) {
    if (key.asString && key.asString() === `/${name}`) return value;
  }
  return null;
}

function walkPdfObject(obj, context, seen, callback) {
  if (!obj) return;
  if (isPdfRefObject(obj)) {
    if (seen.has(obj.tag)) return;
    seen.add(obj.tag);
    const looked = context.lookup(obj);
    walkPdfObject(looked, context, seen, callback);
    return;
  }
  if (typeof obj.entries === 'function') {
    callback(obj);
    for (const [key, value] of obj.entries()) walkPdfObject(value, context, seen, callback);
    if (obj.dict) walkPdfObject(obj.dict, context, seen, callback);
  } else if (typeof obj.asArray === 'function') {
    callback(obj);
    for (const value of obj.asArray()) walkPdfObject(value, context, seen, callback);
  } else if (obj.dict && typeof obj.dict.entries === 'function') {
    callback(obj);
    walkPdfObject(obj.dict, context, seen, callback);
  }
}

function pdfHasSignature(pdf) {
  const found = [];
  walkPdfObject(pdf.context.trailerInfo.Root, pdf.context, new Set(), obj => {
    if (typeof obj.entries !== 'function') return;
    const subtype = pdfDictEntry(obj, 'Subtype');
    const subtypeText = pdfValueToText(subtype).trim();
    const fieldType = pdfValueToText(pdfDictEntry(obj, 'FT')).trim();
    if (subtypeText === '/Sig' || fieldType === '/Sig' || subtypeText === '/DocMDP') found.push(subtypeText);
  });
  return found.length > 0;
}

export async function parsePdfDocument(info) {
  const module = await loadLibrary('pdflib');
  const { PDFDocument } = module;
  const bytes = await readSomePdf(info.file, 256 * 1024 * 1024);
  let pdf;
  try {
    pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  } catch (error) {
    throw new Error(`PDF could not be parsed locally: ${error.message}`);
  }

  try {
    const pageCount = pdf.getPageCount();
    addField(info.fields, 'pdf', 'Page count', pageCount, { category: 'technical', risk: 'low' });
    const standard = {
      Title: pdf.getTitle(),
      Author: pdf.getAuthor(),
      Subject: pdf.getSubject(),
      Creator: pdf.getCreator(),
      Producer: pdf.getProducer(),
      CreationDate: pdf.getCreationDate(),
      ModificationDate: pdf.getModificationDate(),
      Keywords: (() => {
        const keywords = pdf.getKeywords();
        if (!keywords) return null;
        return Array.isArray(keywords) ? keywords.join(', ') : String(keywords);
      })()
    };
    Object.entries(standard).forEach(([key, value]) => addField(info.fields, 'pdf', key, value));

    const infoRef = pdf.context.trailerInfo.Info;
    const infoDict = infoRef ? pdf.context.lookup(infoRef) : null;
    if (infoDict && typeof infoDict.entries === 'function') {
      for (const [name, value] of infoDict.entries()) {
        addField(info.fields, 'pdf:info', name.asString().replace(/^\//, ''), pdfValueToText(value));
      }
    }

    const rootDict = pdf.context.lookup(pdf.context.trailerInfo.Root);
    if (rootDict && typeof rootDict.entries === 'function') {
      for (const [name, value] of rootDict.entries()) {
        const key = name.asString().replace(/^\//, '');
        if (key === 'Metadata') {
          const stream = pdf.context.lookup(value);
          if (stream && typeof stream.getContents === 'function') {
            addField(info.fields, 'pdf:xmp', 'XMP packet', 'Present', { category: 'software', risk: 'medium' });
            parseXmpXml(utf8Decoder.decode(stream.getContents()), info.fields);
          }
        }
      }
    }

    if (pdfHasSignature(pdf)) {
      addField(info.fields, 'pdf', 'Digital signature', 'Present', { category: 'software', risk: 'medium' });
      info.notes.push('This PDF has a digital signature. Rewriting may invalidate it; cleaning is disabled.');
      info.canClean = false;
    }
    if (pdf.isEncrypted) {
      info.notes.push('This PDF is encrypted; its metadata cannot be safely rewritten without the original password.');
      info.canClean = false;
    }
  } catch (error) {
    info.notes.push(`PDF inspection warning: ${error.message}`);
  }
}

async function readSomePdf(file, max) {
  if (file.size > max) {
    throw new Error(`This file is larger than the local inspection limit.`);
  }
  const buffer = await file.arrayBuffer();
  return new Uint8Array(buffer);
}

export async function cleanPdfFile(file) {
  const module = await loadLibrary('pdflib');
  const { PDFDocument, PDFName } = module;
  const bytes = await readSomePdf(file, 256 * 1024 * 1024);
  const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  if (pdf.isEncrypted) throw new Error('This PDF is encrypted; MetaStrip will not write an encrypted copy.');
  if (pdfHasSignature(pdf)) throw new Error('This PDF has a digital signature. Rewriting may invalidate it.');

  const infoRef = pdf.context.trailerInfo.Info;
  const infoDict = infoRef ? pdf.context.lookup(infoRef) : null;
  if (infoDict && typeof infoDict.entries === 'function') {
    for (const [key] of infoDict.entries()) infoDict.delete(key);
  }
  pdf.context.trailerInfo.Info = undefined;
  pdf.context.trailerInfo.ID = undefined;
  if (isPdfRefObject(infoRef)) pdf.context.delete(infoRef);

  const rootDict = pdf.context.lookup(pdf.context.trailerInfo.Root);
  if (rootDict && typeof rootDict.entries === 'function') {
    for (const name of ['Metadata', 'PieceInfo', 'Perms', 'MarkInfo']) {
      rootDict.delete(PDFName.of(name));
    }
  }

  walkPdfObject(pdf.context.trailerInfo.Root, pdf.context, new Set(), obj => {
    if (typeof obj.entries !== 'function') return;
    const subtype = pdfValueToText(pdfDictEntry(obj, 'Subtype')).trim();
    if (['/Text', '/FreeText', '/Widget', '/Line', '/Square', '/Circle', '/Polygon', '/PolyLine', '/Ink', '/Stamp'].includes(subtype)) {
      for (const name of ['T', 'M']) {
        const key = pdfDictEntry(obj, name);
        if (key) obj.delete(PDFName.of(name));
      }
    }
  });

  const seen = new Set();
  walkPdfObject(pdf.context.trailerInfo.Root, pdf.context, seen, () => {});
  if (pdf.context.trailerInfo.Encrypt) walkPdfObject(pdf.context.trailerInfo.Encrypt, pdf.context, seen, () => {});
  for (const [ref] of pdf.context.enumerateIndirectObjects()) {
    if (!seen.has(ref.tag)) pdf.context.delete(ref);
  }

  const output = await pdf.save({ useObjectStreams: true, updateMetadata: false });
  return {
    bytes: new Uint8Array(output),
    actions: ['Cleared PDF info dictionary', 'Removed catalog XMP and PieceInfo', 'Removed unreferenced objects', 'Cleared annotation author and date fields'],
    method: 'PDF rewrite'
  };
}
