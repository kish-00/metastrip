/* ==== src/formats/media.js — mediabunny-dependent media functions ==== */

export { inspectIsoMediaTracks, inspectWebmMedia, assessSocialCompatibility, createSocialCompatibleMp4, cleanWebmFile };

import { cleanIsoBytes, socialTargetVideoSize } from './iso.js';
import { formatBytes, loadLibrary } from '../utils.js';

const SOCIAL_VIDEO_BITRATE = 5000000;
const SOCIAL_AUDIO_BITRATE = 128000;

// Shared social-media baseline: MP4 faststart, H.264 (High recommended), yuv420p,
// AAC-LC mono/stereo, <= 60 fps, 1:1 pixels. Each platform only differs in the
// accepted dimension box (both orientations allowed).
const SOCIAL_PLATFORMS = [
  { name: 'X', maxWidth: 1920, maxHeight: 1200 },
  { name: 'YouTube', maxWidth: 3840, maxHeight: 2160 },
  { name: 'Instagram', maxWidth: 1080, maxHeight: 1920 },
  { name: 'TikTok', maxWidth: 1080, maxHeight: 1920 },
  { name: 'Facebook', maxWidth: 1920, maxHeight: 1080 },
  { name: 'WhatsApp', maxWidth: 1920, maxHeight: 1080 }
];

function fitsPlatform(width, height, platform) {
  if (width < 32 || height < 32) return false;
  return (width <= platform.maxWidth && height <= platform.maxHeight) ||
    (width <= platform.maxHeight && height <= platform.maxWidth);
}

function safeMediaCall(action, fallback = null) {
  try {
    const value = action ? action() : null;
    return value === undefined ? fallback : value;
  } catch (error) {
    return fallback;
  }
}

async function inspectIsoMediaTracks(info, source = 'iso') {
  let module;
  try {
    module = await loadLibrary('mediabunny');
  } catch (error) {
    info.notes.push('Media codec details were unavailable because Mediabunny could not load.');
    return null;
  }

  try {
    const input = new module.Input({
      formats: module.ALL_FORMATS,
      source: new module.BlobSource(info.file)
    });
    if (!(await input.canRead())) {
      info.notes.push('Mediabunny could not read this media file, so codec compatibility was not checked.');
      return null;
    }

    const media = await collectMediaTracks(input);
    addTrackFields(info, media, source);
    info.mediaTracks = media;
    info.compatibility = await assessSocialCompatibility(module, info, media);
    return media;
  } catch (error) {
    info.notes.push(`Codec inspection warning: ${error.message || 'unknown media parser error'}`);
    return null;
  }
}

async function collectMediaTracks(input) {
  const duration = await safeMediaCall(() => input.computeDuration(), null);
  const media = { duration, video: null, audio: null, mimeType: await safeMediaCall(() => input.getMimeType(), null) };
  const tracks = await input.getTracks();

  for (const track of tracks) {
    if (track.isVideoTrack() && !media.video) {
      const packetStats = await safeMediaCall(() => track.computePacketStats(50), null);
      media.video = {
        id: track.id,
        type: 'video',
        codec: await safeMediaCall(() => track.getCodec(), null),
        codecParameter: await safeMediaCall(() => track.getCodecParameterString(), null),
        canDecode: await safeMediaCall(() => track.canDecode(), false),
        width: await safeMediaCall(() => track.getDisplayWidth(), null),
        height: await safeMediaCall(() => track.getDisplayHeight(), null),
        pixelAspectRatio: await safeMediaCall(() => track.getPixelAspectRatio(), null),
        frameRate: await safeMediaCall(async () => (await track.computeFrameRateMetrics()).bestGuessFrameRate, null),
        duration: await safeMediaCall(() => track.computeDuration(), null),
        bitrate: await safeMediaCall(() => track.getBitrate(), packetStats ? packetStats.averageBitrate : null)
      };
    } else if (track.isAudioTrack() && !media.audio) {
      const packetStats = await safeMediaCall(() => track.computePacketStats(50), null);
      media.audio = {
        id: track.id,
        type: 'audio',
        codec: await safeMediaCall(() => track.getCodec(), null),
        codecParameter: await safeMediaCall(() => track.getCodecParameterString(), null),
        canDecode: await safeMediaCall(() => track.canDecode(), false),
        channels: await safeMediaCall(() => track.getNumberOfChannels(), null),
        sampleRate: await safeMediaCall(() => track.getSampleRate(), null),
        duration: await safeMediaCall(() => track.computeDuration(), null),
        bitrate: await safeMediaCall(() => track.getBitrate(), packetStats ? packetStats.averageBitrate : null)
      };
    }
  }
  return media;
}

function flattenMediaTags(tags, fields, source) {
  if (!tags) return;
  for (const [key, value] of Object.entries(tags)) {
    if (value === null || value === undefined) continue;
    if (key === 'images' && Array.isArray(value)) {
      if (value.length) addFieldIso(fields, source, 'Embedded images', `${value.length} image(s)`, { category: 'thumbnail', risk: 'high' });
      continue;
    }
    const text = displayValue(value);
    if (text) addFieldIso(fields, source, key, text);
  }
  if (tags.raw) {
    for (const [key, value] of Object.entries(tags.raw)) {
      const text = displayValue(value);
      if (text) addFieldIso(fields, `${source}:raw`, key, text);
    }
  }
}

async function inspectWebmMedia(info) {
  let module;
  try {
    module = await loadLibrary('mediabunny');
  } catch (error) {
    info.notes.push('Media codec details were unavailable because Mediabunny could not load.');
    return null;
  }

  try {
    const input = new module.Input({
      formats: module.ALL_FORMATS,
      source: new module.BlobSource(info.file)
    });
    if (!(await input.canRead())) {
      info.notes.push('Mediabunny could not read this media file, so codec compatibility was not checked.');
      return null;
    }

    const tags = await input.getMetadataTags();
    const format = await input.getFormat();
    addFieldIso(info.fields, 'webm', 'Container', format.name, { category: 'technical', risk: 'low' });
    flattenMediaTags(tags, info.fields, 'webm');

    const media = await collectMediaTracks(input);
    addTrackFields(info, media, 'webm');
    info.mediaTracks = media;
    info.compatibility = await assessSocialCompatibility(module, info, media);
    return media;
  } catch (error) {
    info.notes.push(`WebM inspection warning: ${error.message || 'unknown media parser error'}`);
    return null;
  }
}

function addTrackFields(info, media, source) {
  if (media.video) {
    const video = media.video;
    addFieldIso(info.fields, source, 'Video codec', isoCodecLabel(video.codec, video.codecParameter), { category: 'technical', risk: 'low' });
    if (video.width && video.height) addFieldIso(info.fields, source, 'Video dimensions', `${video.width}×${video.height}`, { category: 'technical', risk: 'low' });
    if (video.frameRate) addFieldIso(info.fields, source, 'Video frame rate', `${Math.round(video.frameRate * 100) / 100} fps`, { category: 'technical', risk: 'low' });
    if (video.bitrate) addFieldIso(info.fields, source, 'Video bitrate', `${Math.round(video.bitrate / 1000)} kbps`, { category: 'technical', risk: 'low' });
  }
  if (media.audio) {
    const audio = media.audio;
    addFieldIso(info.fields, source, 'Audio codec', isoCodecLabel(audio.codec, audio.codecParameter), { category: 'technical', risk: 'low' });
    if (audio.channels) addFieldIso(info.fields, source, 'Audio channels', String(audio.channels), { category: 'technical', risk: 'low' });
    if (audio.sampleRate) addFieldIso(info.fields, source, 'Audio sample rate', `${audio.sampleRate} Hz`, { category: 'technical', risk: 'low' });
    if (audio.bitrate) addFieldIso(info.fields, source, 'Audio bitrate', `${Math.round(audio.bitrate / 1000)} kbps`, { category: 'technical', risk: 'low' });
  }
  if (media.duration !== null && Number.isFinite(media.duration)) {
    addFieldIso(info.fields, source, 'Media duration seconds', String(Math.round(media.duration * 1000) / 1000), { category: 'technical', risk: 'low' });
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

function isoCodecLabel(codec, codecParameter) {
  const names = {
    avc: 'H.264/AVC', hevc: 'H.265/HEVC', vp8: 'VP8', vp9: 'VP9', av1: 'AV1',
    aac: 'AAC', opus: 'Opus', mp3: 'MP3', vorbis: 'Vorbis'
  };
  const name = names[codec] || codec || 'unknown';
  return codecParameter ? `${name} (${codecParameter})` : name;
}

async function assessSocialCompatibility(module, info, media) {
  const issues = [];
  const capabilities = [];
  const recommendations = [];
  const platformNames = SOCIAL_PLATFORMS.map(platform => platform.name);

  if (media.video && media.video.codec !== 'avc') {
    issues.push(`Video uses ${isoCodecLabel(media.video.codec, media.video.codecParameter)}; every platform accepts H.264/AVC.`);
  }
  if (media.video && media.video.frameRate && media.video.frameRate > 60) {
    issues.push(`Video frame rate is ${Math.round(media.video.frameRate * 100) / 100} fps; every platform accepts up to 60 fps.`);
  }
  if (media.video && media.video.pixelAspectRatio && (media.video.pixelAspectRatio.num !== 1 || media.video.pixelAspectRatio.den !== 1)) {
    issues.push('Video pixels must use a 1:1 pixel aspect ratio.');
  }
  if (media.video && media.video.width && media.video.height) {
    const failing = SOCIAL_PLATFORMS.filter(platform => !fitsPlatform(media.video.width, media.video.height, platform));
    if (failing.length) {
      issues.push(`Video dimensions ${media.video.width}×${media.video.height} exceed the limits of ${failing.map(platform => platform.name).join(', ')}; the export rescales video to fit.`);
    }
  }
  if (media.duration !== null && Number.isFinite(media.duration) && media.duration < 0.5) {
    issues.push('Media duration is below 0.5 seconds.');
  }

  if (media.video && media.video.codec === 'avc' && media.video.codecParameter && !/^avc1\.64/.test(media.video.codecParameter)) {
    recommendations.push('H.264 High Profile is recommended for the widest compatibility; this file uses a lower profile.');
  }
  if (media.video && media.video.bitrate && media.video.bitrate < SOCIAL_VIDEO_BITRATE) {
    recommendations.push(`Video bitrate is ${Math.round(media.video.bitrate / 1000)} kbps; ${Math.round(SOCIAL_VIDEO_BITRATE / 1000)} kbps is recommended for quality. Encoders treat this as a target, not a guarantee.`);
  }

  if (media.audio) {
    if (media.audio.codec !== 'aac') {
      issues.push(`Audio uses ${isoCodecLabel(media.audio.codec, media.audio.codecParameter)}; every platform accepts AAC-LC.`);
    } else if (media.audio.codecParameter && media.audio.codecParameter !== 'mp4a.40.2') {
      issues.push(`Audio is ${media.audio.codecParameter}; AAC-LC (mp4a.40.2) is required.`);
    }
    if (media.audio.channels && media.audio.channels > 2) {
      issues.push(`Audio has ${media.audio.channels} channels; every platform accepts mono or stereo.`);
    }
    if (!media.audio.canDecode) {
      recommendations.push('This browser cannot decode the source audio track, but the file may still be cleaned.');
    }
  }

  if (media.video && !media.video.canDecode) {
    capabilities.push('This browser cannot decode the source video, so local conversion is unavailable.');
  }
  if (media.video && media.video.canDecode) {
    let canEncode = false;
    try {
      canEncode = await module.canEncodeVideo('avc', {
        width: media.video.width || 576,
        height: media.video.height || 1024,
        frameRate: media.video.frameRate && media.video.frameRate > 60 ? 60 : media.video.frameRate || 30,
        quality: new module.Quality({ bitrate: SOCIAL_VIDEO_BITRATE, bitrateMode: 'constant' })
      });
    } catch (error) {
      canEncode = false;
    }
    if (!canEncode) {
      capabilities.push('This browser cannot encode H.264 video, so local conversion is unavailable.');
    }
  }

  if (media.audio && (!media.audio.canDecode || media.audio.codec !== 'aac' || (media.audio.codecParameter && media.audio.codecParameter !== 'mp4a.40.2') || media.audio.channels > 2)) {
    let canEncode = false;
    try {
      canEncode = await module.canEncodeAudio('aac', {
        numberOfChannels: Math.min(2, media.audio.channels || 2),
        sampleRate: media.audio.sampleRate || 48000,
        quality: new module.Quality({ bitrate: SOCIAL_AUDIO_BITRATE, bitrateMode: 'constant' })
      });
    } catch (error) {
      canEncode = false;
    }
    if (!canEncode) {
      try {
        const aacModule = await loadLibrary('mediabunnyAac');
        aacModule.registerAacEncoder();
        canEncode = await module.canEncodeAudio('aac', {
          numberOfChannels: Math.min(2, media.audio.channels || 2),
          sampleRate: media.audio.sampleRate || 48000,
          quality: new module.Quality({ bitrate: SOCIAL_AUDIO_BITRATE, bitrateMode: 'constant' })
        });
      } catch (error) {
        canEncode = false;
      }
    }
    if (!canEncode) {
      capabilities.push('AAC-LC audio cannot be encoded in this browser, so local conversion is unavailable.');
    }
  }

  if (!media.video && !media.audio) {
    issues.push('No video or audio track was found, so social-media compatibility could not be checked.');
  }

  const ok = issues.length === 0;
  return {
    platform: 'Social media compatibility',
    target: 'social',
    ok,
    issues,
    capabilities,
    recommendations,
    platforms: platformNames,
    summary: ok
      ? `This file meets the shared social-media baseline and is compatible with ${platformNames.join(', ')}.`
      : `Some platforms may reject this file. Stripping metadata will also convert it to a shared baseline (H.264 video, AAC-LC audio) compatible with ${platformNames.join(', ')}.`,
    canLocalExport: Boolean(info.canClean) && capabilities.length === 0
  };
}

async function createSocialCompatibleMp4(file, inspection) {
  const module = await loadLibrary('mediabunny');
  const input = new module.Input({
    formats: module.ALL_FORMATS,
    source: new module.BlobSource(file)
  });
  if (!(await input.canRead())) throw new Error('Social-compatible export could not read this video file.');

  const videoTrack = await input.getPrimaryVideoTrack();
  const audioTrack = await input.getPrimaryAudioTrack();
  if (!videoTrack) throw new Error('Social-compatible export requires a video track.');

  const sourceDuration = await safeMediaCall(() => input.computeDuration(), null);
  const videoCodec = await safeMediaCall(() => videoTrack.getCodec(), null);
  const videoCodecParameter = await safeMediaCall(() => videoTrack.getCodecParameterString(), null);
  const videoWidth = await safeMediaCall(() => videoTrack.getDisplayWidth(), 0);
  const videoHeight = await safeMediaCall(() => videoTrack.getDisplayHeight(), 0);
  const videoPixelAspectRatio = await safeMediaCall(() => videoTrack.getPixelAspectRatio(), null);
  const frameRate = await safeMediaCall(async () => (await videoTrack.computeFrameRateMetrics()).bestGuessFrameRate, null);
  const videoStats = await safeMediaCall(() => videoTrack.computePacketStats(50), null);
  const videoBitrate = await safeMediaCall(() => videoTrack.getBitrate(), videoStats ? videoStats.averageBitrate : null);

  const audio = audioTrack ? {
    codec: await safeMediaCall(() => audioTrack.getCodec(), null),
    codecParameter: await safeMediaCall(() => audioTrack.getCodecParameterString(), null),
    channels: await safeMediaCall(() => audioTrack.getNumberOfChannels(), 2),
    sampleRate: await safeMediaCall(() => audioTrack.getSampleRate(), 48000),
    canDecode: await safeMediaCall(() => audioTrack.canDecode(), false)
  } : null;

  const videoSize = socialTargetVideoSize(videoWidth, videoHeight);
  const videoNeedsTranscode =
    videoCodec !== 'avc' ||
    !videoCodecParameter ||
    !/^avc1\.64/.test(videoCodecParameter) ||
    !videoBitrate ||
    videoBitrate < SOCIAL_VIDEO_BITRATE - 200000 ||
    frameRate > 60 ||
    !!(videoPixelAspectRatio && (videoPixelAspectRatio.num !== 1 || videoPixelAspectRatio.den !== 1)) ||
    !!videoSize;

  const videoOptions = videoNeedsTranscode ? {
    codec: 'avc',
    quality: new module.Quality({ bitrate: SOCIAL_VIDEO_BITRATE, bitrateMode: 'constant' }),
    keyFrameInterval: 2,
    frameRate: frameRate && frameRate > 60 ? 60 : undefined,
    hardwareAcceleration: 'no-preference',
    ...(videoSize ? { width: videoSize.width, height: videoSize.height, fit: videoSize.fit } : {})
  } : {};

  let audioNeedsTranscode = false;
  let audioOptions = { discard: true };
  if (audioTrack) {
    audioNeedsTranscode = !(
      audio.codec === 'aac' &&
      audio.codecParameter === 'mp4a.40.2' &&
      audio.channels <= 2
    );
    if (audioNeedsTranscode) await ensureAacEncoderAvailable(module, audio);
    audioOptions = {
      codec: 'aac',
      numberOfChannels: Math.min(2, audio.channels || 2),
      sampleRate: audio.sampleRate || 48000,
      forceTranscode: audioNeedsTranscode,
      ...(audioNeedsTranscode ? { quality: new module.Quality({ bitrate: SOCIAL_AUDIO_BITRATE, bitrateMode: 'constant' }) } : {})
    };
  }

  const output = new module.Output({
    format: new module.Mp4OutputFormat({ fastStart: 'in-memory' }),
    target: new module.BufferTarget()
  });

  const conversion = await module.Conversion.init({
    input,
    output,
    video: videoOptions,
    audio: audioOptions,
    copy: { mode: videoNeedsTranscode || audioNeedsTranscode ? 'preferred' : 'forced' },
    tags: {}
  });

  if (!conversion.isValid) {
    const reasons = conversion.discardedTracks.map(item => item.reason).join(', ');
    throw new Error(`Social-compatible export was not possible${reasons ? `: ${reasons}` : ''}.`);
  }

  await conversion.execute();
  const convertedBytes = new Uint8Array(output.target.buffer);
  const cleaned = cleanIsoBytes(convertedBytes);

  const compatibilityInspection = {
    file: new File([cleaned.bytes], 'social-verification.mp4', { type: 'video/mp4' }),
    format: 'mp4',
    fields: [],
    canClean: true
  };
  const outputMedia = await readIsoMediaSummary(module, cleaned.bytes);
  const compatibility = await assessSocialCompatibility(module, compatibilityInspection, outputMedia);
  if (!compatibility.ok) {
    throw new Error(`Social compatibility verification failed: ${compatibility.issues.join(' ')}`);
  }
  if (!outputMedia.video) throw new Error('Social compatibility verification failed: no video track was written.');
  if (audioTrack && !outputMedia.audio) throw new Error('Social compatibility verification failed: the audio track was not written.');
  if (sourceDuration !== null && Number.isFinite(sourceDuration) && outputMedia.duration !== null &&
      Math.abs(outputMedia.duration - sourceDuration) > 0.25) {
    throw new Error('Social compatibility verification failed: duration changed too much.');
  }

  const actions = ['Wrote a fast-start MP4 and removed descriptive metadata'];
  if (videoNeedsTranscode) actions.push(`Converted video to H.264 High Profile at ${Math.round(SOCIAL_VIDEO_BITRATE / 1000)} kbps constant bitrate`);
  else actions.push('Preserved the source H.264 video samples');
  if (audioNeedsTranscode) actions.push(`Converted audio to AAC-LC ${Math.round(SOCIAL_AUDIO_BITRATE / 1000)} kbps`);
  else if (audioTrack) actions.push('Copied the AAC-LC audio track without re-encoding');
  else actions.push('Removed absent audio tracks from the export');
  actions.push(...cleaned.actions);
  if (videoSize) actions.push(`Rescaled video to fit every platform's dimension limits (${videoSize.width}×${videoSize.height})`);

  return {
    file: new File([cleaned.bytes], `social_ready_stripped_${file.name.replace(/\.[^.]+$/, '') || 'video'}.mp4`, { type: 'video/mp4' }),
    blob: new Blob([cleaned.bytes], { type: 'video/mp4' }),
    bytes: cleaned.bytes,
    actions,
    method: videoNeedsTranscode || audioNeedsTranscode ? 'Social-compatible transcode' : 'Social-compatible copy-only rewrite',
    compatibility
  };
}

async function ensureAacEncoderAvailable(module, audio) {
  try {
    if (await module.canEncodeAudio('aac', {
      numberOfChannels: Math.min(2, audio.channels || 2),
      sampleRate: audio.sampleRate || 48000,
      quality: new module.Quality({ bitrate: SOCIAL_AUDIO_BITRATE, bitrateMode: 'constant' })
    })) {
      return;
    }
  } catch (error) {
    // Fall through to the pinned WASM polyfill below.
  }
  const aacModule = await loadLibrary('mediabunnyAac');
  aacModule.registerAacEncoder();
}

async function readIsoMediaSummary(module, bytes) {
  const input = new module.Input({
    formats: module.ALL_FORMATS,
    source: new module.BufferSource(bytes)
  });
  if (!(await input.canRead())) throw new Error('The generated media file could not be read for verification.');
  const media = { duration: await safeMediaCall(() => input.computeDuration(), null), video: null, audio: null, mimeType: await safeMediaCall(() => input.getMimeType(), null) };
  const tracks = await input.getTracks();
  for (const track of tracks) {
    if (track.isVideoTrack() && !media.video) {
      const packetStats = await safeMediaCall(() => track.computePacketStats(50), null);
      media.video = {
        codec: await safeMediaCall(() => track.getCodec(), null),
        codecParameter: await safeMediaCall(() => track.getCodecParameterString(), null),
        canDecode: await safeMediaCall(() => track.canDecode(), false),
        width: await safeMediaCall(() => track.getDisplayWidth(), null),
        height: await safeMediaCall(() => track.getDisplayHeight(), null),
        pixelAspectRatio: await safeMediaCall(() => track.getPixelAspectRatio(), null),
        frameRate: await safeMediaCall(async () => (await track.computeFrameRateMetrics()).bestGuessFrameRate, null),
        duration: await safeMediaCall(() => track.computeDuration(), null),
        bitrate: await safeMediaCall(() => track.getBitrate(), packetStats ? packetStats.averageBitrate : null)
      };
    } else if (track.isAudioTrack() && !media.audio) {
      media.audio = {
        codec: await safeMediaCall(() => track.getCodec(), null),
        codecParameter: await safeMediaCall(() => track.getCodecParameterString(), null),
        canDecode: await safeMediaCall(() => track.canDecode(), false),
        channels: await safeMediaCall(() => track.getNumberOfChannels(), null),
        sampleRate: await safeMediaCall(() => track.getSampleRate(), null),
        duration: await safeMediaCall(() => track.computeDuration(), null),
        bitrate: await safeMediaCall(() => track.getBitrate(), null)
      };
    }
  }
  return media;
}

async function cleanWebmFile(file, format) {
  const module = await loadLibrary('mediabunny');
  const input = new module.Input({ formats: module.ALL_FORMATS, source: new module.BlobSource(file) });
  const outputFormat = format === 'mkv' ? new module.MkvOutputFormat() : new module.WebMOutputFormat();
  const target = new module.BufferTarget();
  const output = new module.Output({ format: outputFormat, target });
  const conversion = await module.Conversion.init({
    input,
    output,
    tracks: 'all',
    tags: { creationTime: null },
    copy: { mode: 'forced' },
    showWarnings: false
  });
  if (!conversion.isValid) {
    const reasons = (conversion.discardedTracks || []).map(item => item.reason).join(', ');
    throw new Error(`Copy-only cleaning was not possible${reasons ? `: ${reasons}` : ''}.`);
  }
  await conversion.execute();
  const mime = format === 'mkv' ? 'video/x-matroska' : 'video/webm';
  const bytes = new Uint8Array(target.buffer);
  return {
    bytes,
    actions: ['Removed descriptive tags with a copy-only Matroska/WebM remux', 'Media packets were copied without transcoding'],
    method: 'copy-only remux'
  };
}
