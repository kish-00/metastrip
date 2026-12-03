/* ==== src/classify.js — metadata field classification ==== */

import { displayValue, isNeutralIccValue } from './utils.js';

export function classifyField(source, label, value) {
  const id = `${source}:${label}`.toLowerCase();
  const valueText = displayValue(value).toLowerCase();
  if (isNeutralIccValue(source, value)) return { category: 'technical', risk: 'low' };
  if (/gps|latitude|longitude|altitude|location|coordinates/.test(id) || /^-?\d+\.\d+, ?-?\d+\.\d+$/.test(valueText.trim())) {
    return { category: 'location', risk: 'high' };
  }
  if (/serialnumber|body.*serial|internal.*serial|lens.*serial|cameraid|deviceid|ownername|cameraowner|owner|account|user|username/.test(id)) {
    return { category: 'device', risk: 'high' };
  }
  if (/artist|author|creator|copyright|by-line|credit|rights|contact|email|publisher|photographer/.test(id)) {
    return { category: 'identity', risk: 'high' };
  }
  if (/thumbnail|preview|jpeginterchange/.test(id)) {
    return { category: 'thumbnail', risk: 'high' };
  }
  if (/datetime|date$|created|modified|digitized|timestamp|timezone|mtime/.test(id)) {
    return { category: 'datetime', risk: 'medium' };
  }
  if (/make|model|lens|camera|firmware|hostcomputer|encoder|software|processingsoftware|creatortool|toolkit|documentid|instanceid|originaldocumentid|history|parameters|prompt|seed|sampler|steps|modelhash|workflow|stable|diffusion|midjourney|dall|firefly/.test(id)) {
    return { category: 'software', risk: 'medium' };
  }
  if (/exposuretime|aperture|fnumber|shutterspeed|iso|focallength|flash|whitebalance|metering|exposurebias|scenetype|lightsource|digitalzoom|subjectdistance|encoder delay|bit depth|duration|bitrate|majorbrand|compatiblebrands|codec|resolution|dimension|width|height|track|orientation|icc|colorspace|color profile|sample rate|channels/.test(id)) {
    return { category: 'technical', risk: 'low' };
  }
  return { category: 'other', risk: 'low' };
}

export function addField(fields, source, label, value, options = {}) {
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
    category: options.category || classifyField(source, label, value).category,
    risk: options.risk || classifyField(source, label, value).risk
  });
}

export function mergeFieldMaps(before, after) {
  const beforeMap = new Map(before.map(f => [f.id, f]));
  const afterMap = new Map(after.map(f => [f.id, f]));
  const removed = before.filter(f => !afterMap.has(f.id));
  const kept = before.filter(f => afterMap.has(f.id) && afterMap.get(f.id).value === f.value);
  const changed = before
    .filter(f => afterMap.has(f.id) && afterMap.get(f.id).value !== f.value)
    .map(f => ({ ...f, afterValue: afterMap.get(f.id).value }));
  const added = after.filter(f => !beforeMap.has(f.id));
  return { removed, kept, changed, added, beforeMap, afterMap };
}

export function residualSensitiveFields(fields) {
  return fields.filter(f => f.risk === 'high' || f.risk === 'medium');
}
