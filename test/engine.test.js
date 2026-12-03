'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const INDEX = path.join(__dirname, '..', 'index.html');

const EXPORTS = [
  'formatBytes',
  'asciiBytes',
  'bytesEqual',
  'classifyField',
  'mergeFieldMaps',
  'residualSensitiveFields',
  'getId3v2Range',
  'getId3v1Range',
  'getApeTagRange',
  'stripId3Tags',
  'stripPngSafe',
  'stripWavMetadata',
  'oggCrc32',
  'xTargetVideoSize'
];

function makeElement() {
  const element = {
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    style: {},
    value: '',
    textContent: '',
    innerHTML: '',
    disabled: false,
    addEventListener() {},
    removeEventListener() {},
    appendChild() {},
    removeChild() {},
    setAttribute() {},
    removeAttribute() {},
    click() {},
    remove() {}
  };
  return new Proxy(element, {
    get(target, prop) {
      if (prop in target) return target[prop];
      return () => {};
    },
    set(target, prop, value) {
      target[prop] = value;
      return true;
    }
  });
}

function loadEngine() {
  const html = fs.readFileSync(INDEX, 'utf8');
  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match, 'inline engine script should exist in index.html');

  const hook = `\n  Object.assign(globalThis.__metastripEngine, { ${EXPORTS.join(', ')} });\n`;
  const source = match[1].replace(/\}\)\(\);\s*$/, `${hook}})();`);
  assert.ok(source.includes('__metastripEngine'), 'test hook should be injected into the engine');

  const context = vm.createContext({
    __metastripEngine: {},
    console,
    TextDecoder,
    TextEncoder,
    URL,
    Blob,
    setTimeout,
    clearTimeout,
    document: {
      getElementById: () => makeElement(),
      createElement: () => makeElement(),
      querySelector: () => makeElement(),
      body: makeElement(),
      documentElement: makeElement(),
      addEventListener() {}
    },
    window: {},
    navigator: { userAgent: 'node-test' }
  });

  vm.runInContext(source, context, { filename: 'metastrip-engine.js' });
  return context.__metastripEngine;
}

const engine = loadEngine();

function concat(...parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function u8(buffer) {
  return new Uint8Array(buffer);
}

// Values built inside the vm context have a different prototype chain, so
// normalise them before structural assertions.
function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function ascii(bytes) {
  return Buffer.from(bytes).toString('latin1');
}

function pngChunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  Buffer.from(data).copy(out, 8);
  // stripPngSafe does not validate CRCs, so zeroed CRCs are fine.
  return u8(out);
}

function wavChunk(type, data) {
  const out = Buffer.alloc(8 + data.length + (data.length % 2));
  out.write(type, 0, 'ascii');
  out.writeUInt32LE(data.length, 4);
  Buffer.from(data).copy(out, 8);
  return u8(out);
}

function wavFile(...chunks) {
  const body = concat(...chunks);
  const out = new Uint8Array(12 + body.length);
  out.set(Buffer.from('RIFF', 'ascii'), 0);
  new DataView(out.buffer).setUint32(4, 4 + body.length, true);
  out.set(Buffer.from('WAVE', 'ascii'), 8);
  out.set(body, 12);
  return out;
}

test('formatBytes renders human-readable sizes and rejects invalid input', () => {
  assert.equal(engine.formatBytes(0), '0 B');
  assert.equal(engine.formatBytes(1024), '1.00 KB');
  assert.equal(engine.formatBytes(1536), '1.50 KB');
  assert.equal(engine.formatBytes(-1), '—');
  assert.equal(engine.formatBytes(Number.NaN), '—');
});

test('bytesEqual and asciiBytes operate on raw byte arrays', () => {
  const bytes = Uint8Array.from([0x49, 0x44, 0x33, 0x04, 0x00]);
  assert.equal(engine.bytesEqual(bytes, 'ID3'), true);
  assert.equal(engine.bytesEqual(bytes, 'ID3', 0), true);
  assert.equal(engine.bytesEqual(bytes, 'TAG'), false);
  assert.equal(engine.bytesEqual(bytes, 'ID3', 3), false, 'truncated signature must not match');
  assert.equal(engine.asciiBytes(bytes, 0, 3), 'ID3');
});

test('classifyField flags location, device and identity metadata as high risk', () => {
  assert.deepEqual(plain(engine.classifyField('exif', 'GPSLatitude', '51.5')), { category: 'location', risk: 'high' });
  assert.deepEqual(plain(engine.classifyField('exif', 'BodySerialNumber', 'ABC123')), { category: 'device', risk: 'high' });
  assert.deepEqual(plain(engine.classifyField('xmp', 'Creator', 'Jane Doe')), { category: 'identity', risk: 'high' });
  assert.deepEqual(plain(engine.classifyField('exif', 'ExposureTime', '1/250')), { category: 'technical', risk: 'low' });
  assert.deepEqual(plain(engine.classifyField('icc', 'Profile Description', 'ICC')), { category: 'technical', risk: 'low' });
});

test('mergeFieldMaps separates removed, kept, changed and added fields', () => {
  const before = [
    { id: 'exif:Author', value: 'Jane' },
    { id: 'exif:Software', value: 'Editor 1' },
    { id: 'exif:GPSLatitude', value: '51.5' }
  ];
  const after = [
    { id: 'exif:Software', value: 'Editor 2' },
    { id: 'exif:Orientation', value: '1' }
  ];
  const result = engine.mergeFieldMaps(before, after);

  assert.deepEqual(result.removed.map(f => f.id), ['exif:Author', 'exif:GPSLatitude']);
  assert.deepEqual(result.kept, []);
  assert.deepEqual(result.changed.map(f => [f.id, f.afterValue]), [['exif:Software', 'Editor 2']]);
  assert.deepEqual(result.added.map(f => f.id), ['exif:Orientation']);
});

test('residualSensitiveFields keeps only medium and high risk fields', () => {
  const fields = [
    { id: 'a', risk: 'high' },
    { id: 'b', risk: 'medium' },
    { id: 'c', risk: 'low' },
    { id: 'd', risk: 'technical' }
  ];
  assert.deepEqual(engine.residualSensitiveFields(fields).map(f => f.id), ['a', 'b']);
});

test('getId3 helpers detect ID3v2 headers and ID3v1 trailers', () => {
  const payload = Uint8Array.from([1, 2, 3, 4, 5]);
  const header = Uint8Array.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x05]);
  const v2 = concat(header, payload);
  const v1 = new Uint8Array(128);
  v1.set(Buffer.from('TAG', 'ascii'));

  assert.deepEqual(plain(engine.getId3v2Range(v2)), { start: 0, end: 15 });
  assert.deepEqual(plain(engine.getId3v1Range(concat(payload, v1))), { start: 5, end: 133 });
  assert.equal(engine.getId3v1Range(payload), null);
});

test('stripId3Tags removes ID3v2 and ID3v1 tags while preserving audio bytes', () => {
  const payload = Uint8Array.from([1, 2, 3, 4, 5]);
  const header = Uint8Array.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x05]);
  const audio = Uint8Array.from([0xff, 0xfb, 0x90, 0x64, 0x11, 0x22, 0x33, 0x44]);
  const v1 = new Uint8Array(128);
  v1.set(Buffer.from('TAG', 'ascii'));
  const input = concat(header, payload, audio, v1);

  const result = engine.stripId3Tags(input);

  assert.deepEqual(Array.from(result.bytes), Array.from(audio));
  assert.equal(result.method, 'byte surgery');
  assert.equal(result.bytesRemoved, header.length + payload.length + v1.length);
  assert.ok(result.actions.some(action => action.includes('ID3v2')));
  assert.ok(result.actions.some(action => action.includes('ID3v1 trailer')));
});

test('stripId3Tags leaves tag-free audio untouched', () => {
  const audio = Uint8Array.from([0xff, 0xfb, 0x90, 0x64]);
  const result = engine.stripId3Tags(audio);

  assert.equal(result.bytes, audio);
  assert.deepEqual(plain(result.actions), []);
});

test('stripPngSafe removes textual/EXIF/timestamp chunks and trailing bytes', () => {
  const signature = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = pngChunk('IHDR', new Uint8Array(13));
  const text = pngChunk('tEXt', Buffer.from('Author\0Jane', 'latin1'));
  const idat = pngChunk('IDAT', Uint8Array.from([1, 2, 3, 4]));
  const iend = pngChunk('IEND', new Uint8Array(0));
  const trailing = Uint8Array.from([9, 9, 9]);
  const input = concat(signature, ihdr, text, idat, iend, trailing);

  const result = engine.stripPngSafe(input);
  const output = ascii(result.bytes);

  assert.equal(result.method, 'byte surgery');
  assert.equal(result.actions.length, 2);
  assert.ok(output.includes('IHDR'));
  assert.ok(output.includes('IDAT'));
  assert.ok(output.includes('IEND'));
  assert.ok(!output.includes('tEXt'), 'textual metadata chunk must be removed');
  assert.equal(result.bytes.length, signature.length + ihdr.length + idat.length + iend.length);
  assert.deepEqual(Array.from(result.bytes.slice(result.bytes.length - 4)), [0, 0, 0, 0]);
});

test('stripPngSafe is a no-op for non-PNG input', () => {
  const input = Uint8Array.from([1, 2, 3, 4]);
  const result = engine.stripPngSafe(input);
  assert.equal(result.bytes, input);
  assert.deepEqual(plain(result.actions), []);
});

test('stripWavMetadata removes LIST/INFO chunks and keeps fmt/data chunks', () => {
  const fmt = wavChunk('fmt ', new Uint8Array(16));
  const list = wavChunk('LIST', Buffer.from('INFOIART\x05\x00\x00\x00Jane\x00', 'latin1'));
  const data = wavChunk('data', Uint8Array.from([1, 2, 3, 4]));
  const input = wavFile(fmt, list, data);

  const result = engine.stripWavMetadata(input);
  const output = ascii(result.bytes);

  assert.equal(result.method, 'byte surgery');
  assert.ok(output.includes('fmt '));
  assert.ok(output.includes('data'));
  assert.ok(!output.includes('LIST'), 'LIST/INFO metadata chunk must be removed');
  assert.equal(result.bytes.length, 12 + fmt.length + data.length);
  assert.equal(output.slice(0, 4), 'RIFF');
  assert.equal(output.slice(8, 12), 'WAVE');
});

test('oggCrc32 matches the Ogg CRC-32 reference values', () => {
  assert.equal(engine.oggCrc32(Uint8Array.from([])), 0x0);
  assert.equal(engine.oggCrc32(Buffer.from('123456789', 'latin1')), 0x89a1897f);
  assert.equal(engine.oggCrc32(Buffer.from('OggS', 'latin1')), 0x5fb0a94f);
});

test('xTargetVideoSize scales oversized video and leaves in-bounds video alone', () => {
  assert.deepEqual(plain(engine.xTargetVideoSize(1920, 1080)), { width: 1280, height: 720, fit: 'contain' });
  assert.equal(engine.xTargetVideoSize(640, 480), null);
  assert.deepEqual(plain(engine.xTargetVideoSize(16, 16)), { width: 32, height: 32, fit: 'contain' });
});
