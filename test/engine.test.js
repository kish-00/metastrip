'use strict';

import {
  formatBytes, asciiBytes, bytesEqual
} from '../src/utils.js';
import {
  classifyField, mergeFieldMaps, residualSensitiveFields
} from '../src/classify.js';
import {
  getId3v2Range, getId3v1Range, getApeTagRange, stripId3Tags,
  stripWavMetadata, oggCrc32
} from '../src/formats/audio.js';
import { stripPngSafe } from '../src/formats/image-clean.js';
import { socialTargetVideoSize } from '../src/formats/iso.js';
import { assessSocialCompatibility } from '../src/formats/media.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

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
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1024), '1.00 KB');
  assert.equal(formatBytes(1536), '1.50 KB');
  assert.equal(formatBytes(-1), '—');
  assert.equal(formatBytes(Number.NaN), '—');
});

test('bytesEqual and asciiBytes operate on raw byte arrays', () => {
  const bytes = Uint8Array.from([0x49, 0x44, 0x33, 0x04, 0x00]);
  assert.equal(bytesEqual(bytes, 'ID3'), true);
  assert.equal(bytesEqual(bytes, 'ID3', 0), true);
  assert.equal(bytesEqual(bytes, 'TAG'), false);
  assert.equal(bytesEqual(bytes, 'ID3', 3), false, 'truncated signature must not match');
  assert.equal(asciiBytes(bytes, 0, 3), 'ID3');
});

test('classifyField flags location, device and identity metadata as high risk', () => {
  assert.deepEqual(plain(classifyField('exif', 'GPSLatitude', '51.5')), { category: 'location', risk: 'high' });
  assert.deepEqual(plain(classifyField('exif', 'BodySerialNumber', 'ABC123')), { category: 'device', risk: 'high' });
  assert.deepEqual(plain(classifyField('xmp', 'Creator', 'Jane Doe')), { category: 'identity', risk: 'high' });
  assert.deepEqual(plain(classifyField('exif', 'ExposureTime', '1/250')), { category: 'technical', risk: 'low' });
  assert.deepEqual(plain(classifyField('icc', 'Profile Description', 'ICC')), { category: 'technical', risk: 'low' });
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
  const result = mergeFieldMaps(before, after);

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
  assert.deepEqual(residualSensitiveFields(fields).map(f => f.id), ['a', 'b']);
});

test('getId3 helpers detect ID3v2 headers and ID3v1 trailers', () => {
  const payload = Uint8Array.from([1, 2, 3, 4, 5]);
  const header = Uint8Array.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x05]);
  const v2 = concat(header, payload);
  const v1 = new Uint8Array(128);
  v1.set(Buffer.from('TAG', 'ascii'));

  assert.deepEqual(plain(getId3v2Range(v2)), { start: 0, end: 15 });
  assert.deepEqual(plain(getId3v1Range(concat(payload, v1))), { start: 5, end: 133 });
  assert.equal(getId3v1Range(payload), null);
});

test('stripId3Tags removes ID3v2 and ID3v1 tags while preserving audio bytes', () => {
  const payload = Uint8Array.from([1, 2, 3, 4, 5]);
  const header = Uint8Array.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x05]);
  const audio = Uint8Array.from([0xff, 0xfb, 0x90, 0x64, 0x11, 0x22, 0x33, 0x44]);
  const v1 = new Uint8Array(128);
  v1.set(Buffer.from('TAG', 'ascii'));
  const input = concat(header, payload, audio, v1);

  const result = stripId3Tags(input);

  assert.deepEqual(Array.from(result.bytes), Array.from(audio));
  assert.equal(result.method, 'byte surgery');
  assert.equal(result.bytesRemoved, header.length + payload.length + v1.length);
  assert.ok(result.actions.some(action => action.includes('ID3v2')));
  assert.ok(result.actions.some(action => action.includes('ID3v1 trailer')));
});

test('stripId3Tags leaves tag-free audio untouched', () => {
  const audio = Uint8Array.from([0xff, 0xfb, 0x90, 0x64]);
  const result = stripId3Tags(audio);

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

  const result = stripPngSafe(input);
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
  const result = stripPngSafe(input);
  assert.equal(result.bytes, input);
  assert.deepEqual(plain(result.actions), []);
});

test('stripWavMetadata removes LIST/INFO chunks and keeps fmt/data chunks', () => {
  const fmt = wavChunk('fmt ', new Uint8Array(16));
  const list = wavChunk('LIST', Buffer.from('INFOIART\x05\x00\x00\x00Jane\x00', 'latin1'));
  const data = wavChunk('data', Uint8Array.from([1, 2, 3, 4]));
  const input = wavFile(fmt, list, data);

  const result = stripWavMetadata(input);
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
  assert.equal(oggCrc32(Uint8Array.from([])), 0x0);
  assert.equal(oggCrc32(Buffer.from('123456789', 'latin1')), 0x89a1897f);
  assert.equal(oggCrc32(Buffer.from('OggS', 'latin1')), 0x5fb0a94f);
});

test('socialTargetVideoSize keeps the 1080p baseline and scales oversized video', () => {
  assert.equal(socialTargetVideoSize(1920, 1080), null);
  assert.equal(socialTargetVideoSize(1080, 1920), null);
  assert.equal(socialTargetVideoSize(640, 480), null);
  assert.deepEqual(plain(socialTargetVideoSize(2560, 1440)), { width: 1920, height: 1080, fit: 'contain' });
  assert.deepEqual(plain(socialTargetVideoSize(16, 16)), { width: 32, height: 32, fit: 'contain' });
});

const stubEncoderModule = {
  canEncodeVideo: async () => true,
  canEncodeAudio: async () => true,
  Quality: class {}
};

function compliantMedia() {
  return {
    duration: 7,
    video: {
      codec: 'avc', codecParameter: 'avc1.640028', canDecode: true,
      width: 1920, height: 1080, pixelAspectRatio: { num: 1, den: 1 },
      frameRate: 30, bitrate: 6000000
    },
    audio: {
      codec: 'aac', codecParameter: 'mp4a.40.2', canDecode: true,
      channels: 2, sampleRate: 48000, bitrate: 128000
    }
  };
}

test('assessSocialCompatibility passes a baseline MP4 for every platform', async () => {
  const result = await assessSocialCompatibility(stubEncoderModule, { canClean: true }, compliantMedia());
  assert.equal(result.ok, true);
  assert.equal(result.canLocalExport, true);
  assert.deepEqual(result.platforms, ['X', 'YouTube', 'Instagram', 'TikTok', 'Facebook', 'WhatsApp']);
  assert.deepEqual(result.capabilities, []);
});

test('assessSocialCompatibility flags codec, dimensions, audio and duration problems', async () => {
  const result = await assessSocialCompatibility(stubEncoderModule, { canClean: true }, {
    duration: 0.2,
    video: {
      codec: 'vp9', codecParameter: null, canDecode: true,
      width: 2560, height: 1440, pixelAspectRatio: { num: 1, den: 1 },
      frameRate: 90, bitrate: 1000000
    },
    audio: {
      codec: 'opus', codecParameter: null, canDecode: true,
      channels: 6, sampleRate: 48000, bitrate: 100000
    }
  });
  assert.equal(result.ok, false);
  const all = result.issues.join(' ');
  assert.match(all, /H\.264/);
  assert.match(all, /60 fps/);
  assert.match(all, /2560×1440/);
  assert.match(all, /0\.5 seconds/);
  assert.match(all, /AAC-LC/);
  assert.match(all, /channels/);
});

test('assessSocialCompatibility reports local limits separately from compliance', async () => {
  const noEncodeModule = {
    canEncodeVideo: async () => false,
    canEncodeAudio: async () => false,
    Quality: class {}
  };
  const media = compliantMedia();
  media.video.codec = 'vp9';
  const result = await assessSocialCompatibility(noEncodeModule, { canClean: true }, media);
  assert.equal(result.ok, false);
  assert.equal(result.issues.some(issue => issue.includes('H.264/AVC')), true);
  assert.equal(result.capabilities.length >= 1, true);
  assert.equal(result.canLocalExport, false);
});

test('every static import in src/index.js resolves to a real export', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { pathToFileURL, fileURLToPath } = await import('node:url');
  const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
  const source = fs.readFileSync(path.join(srcDir, 'index.js'), 'utf8');
  const importPattern = /import\s*\{([^}]+)\}\s*from\s*'([^']+)'/g;
  const checks = [];
  let match;
  while ((match = importPattern.exec(source)) !== null) {
    const names = match[1].split(',').map(item => item.trim()).filter(Boolean);
    checks.push({ names, href: pathToFileURL(path.resolve(srcDir, match[2])).href });
  }
  assert.ok(checks.length >= 5, 'expected the static import block of src/index.js');
  for (const { names, href } of checks) {
    const mod = await import(href);
    for (const name of names) {
      assert.ok(name in mod, `${name} is not exported by ${href.split('/').pop()}`);
    }
  }
});
