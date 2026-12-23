// Colour conversion through real ICC profiles: sRGB -> CMYK and
// CMYK -> CMYK, both into Japan Color 2001 Coated
// (JapanColor2001Coated.icc).
//
// The profile is used unaltered: it is embedded as-is in the PDF/X-1a
// OutputIntent, and its B2A1 (relative colorimetric) LUT drives the
// illustration conversion here. Copyright 2002 Adobe Systems, Inc.
// Distributed under the Adobe Color Profile Bundling Agreement, which
// permits distribution standalone, embedded in digital image files, and
// bundled with application software subject to its Section 3 terms
// (see JapanColor2001Coated-LICENSE.txt). The profile must not be
// modified, and must be referenced by its ICC profile description string.
//
// Conversion paths: sRGB (assumed source for PNG / RGB PSD) -> XYZ
// D65 -> Bradford adaptation to D50 -> CIELAB (ICC PCS) -> Japan
// Color B2A1 LUT -> CMYK; and CMYK PSD values -> the source profile
// embedded in the PSD (e.g. Generic CMYK Profile) A2B1 LUT ->
// CIELAB (ICC PCS) -> Japan Color B2A1 LUT -> CMYK.
//

const CMYK_PROFILE_NAME = 'Japan Color 2001 Coated';
const CMYK_PROFILE_FILE = 'JapanColor2001Coated.icc';
// No fallback URL: this profile is not in the ICC Profile Registry, so
// the bundled file (distributed under the Adobe bundling agreement) is
// the only source. It must be published alongside the app.

const profileCache = new Map();

async function loadProfileFile(file, name) {
  if (profileCache.has(file)) return profileCache.get(file);
  const errors = [];
  for (const url of [file]) {
    try {
      const res = await fetch(url, { cache: 'no-cache' });
      if (!res.ok) { errors.push(`${url}: ${res.status}`); continue; }
      const bytes = new Uint8Array(await res.arrayBuffer());
      // Sanity: ICC signature 'acsp' at offset 36, CMYK output profile.
      const tag = (o) => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
      if (bytes.length < 132 || tag(36) !== 'acsp' || tag(16) !== 'CMYK') {
        errors.push(`${url}: not a CMYK ICC profile`);
        continue;
      }
      profileCache.set(file, bytes);
      return bytes;
    } catch (e) {
      errors.push(`${url}: ${e.message}`);
    }
  }
  throw new Error(`CMYKプロファイル（${name}）を読み込めませんでした。通信環境を確認してください（${errors.join(' / ')}）`);
}

// Load the destination (Japan Color 2001 Coated) profile. The returned
// convert() assumes sRGB source colours; convertFromCmyk(sourceIcc)
// converts CMYK values described by a source profile (the one
// embedded in a CMYK PSD, e.g. Generic CMYK Profile) into Japan
// Color values. The destination bytes are embedded in the PDF/X-1a
// OutputIntent.
export async function loadCmykProfile() {
  const bytes = await loadProfileFile(CMYK_PROFILE_FILE, CMYK_PROFILE_NAME);
  const converters = new WeakMap();
  return {
    bytes,
    convert: makeSrgbToCmyk(bytes),
    convertFromCmyk(sourceIcc) {
      if (!converters.has(sourceIcc)) converters.set(sourceIcc, makeCmykToCmyk(sourceIcc, bytes));
      return converters.get(sourceIcc);
    },
  };
}

// Description string of an ICC profile (desc or mluc tag), or null.
export function profileDescription(bytes) {
  try {
    if (!bytes || bytes.length < 132) return null;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const tag4 = (o) => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
    if (tag4(36) !== 'acsp') return null;
    const tagCount = dv.getUint32(128);
    for (let i = 0; i < tagCount; i++) {
      const o = 132 + i * 12;
      if (tag4(o) !== 'desc') continue;
      const offset = dv.getUint32(o + 4);
      const size = dv.getUint32(o + 8);
      if (offset + size > bytes.length || size < 8) return null;
      const sig = tag4(offset);
      if (sig === 'desc') {
        const count = dv.getUint32(offset + 8);
        if (count <= 1 || offset + 12 + count > bytes.length) return null;
        return new TextDecoder().decode(bytes.subarray(offset + 12, offset + 12 + count - 1)).trim() || null;
      }
      if (sig === 'mluc') {
        const records = dv.getUint32(offset + 8);
        if (!records || offset + 28 > bytes.length) return null;
        const length = dv.getUint32(offset + 20);
        const recordOffset = dv.getUint32(offset + 24);
        if (offset + recordOffset + length > bytes.length) return null;
        return new TextDecoder('utf-16be')
          .decode(bytes.subarray(offset + recordOffset, offset + recordOffset + length)).trim() || null;
      }
      return null;
    }
  } catch { return null; }
  return null;
}

// Parse an mft1/mft2 LUT tag (first match of wantedTags) from a profile.
function parseLut(profileBytes, wantedTags, inChan, outChan) {
  const dv = new DataView(profileBytes.buffer, profileBytes.byteOffset, profileBytes.byteLength);
  const tag4 = (o) => String.fromCharCode(profileBytes[o], profileBytes[o + 1], profileBytes[o + 2], profileBytes[o + 3]);
  const tagCount = dv.getUint32(128);
  let lutOffset = null;
  for (const wanted of wantedTags) {
    for (let i = 0; i < tagCount; i++) {
      const o = 132 + i * 12;
      if (tag4(o) === wanted) { lutOffset = dv.getUint32(o + 4); break; }
    }
    if (lutOffset !== null) break;
  }
  if (lutOffset === null) throw new Error('CMYKプロファイルに変換表がありません');
  const sig = tag4(lutOffset);
  const inCh = profileBytes[lutOffset + 8];
  const outCh = profileBytes[lutOffset + 9];
  const grid = profileBytes[lutOffset + 10];
  if (inCh !== inChan || outCh !== outChan || grid < 2) throw new Error('CMYKプロファイルの変換表形式が未対応です');

  let inputTables, clut, outputTables;
  if (sig === 'mft2') {
    const inEntries = dv.getUint16(lutOffset + 48);
    const outEntries = dv.getUint16(lutOffset + 50);
    let p = lutOffset + 52;
    const readTable = (entries) => {
      const t = new Float32Array(entries);
      for (let i = 0; i < entries; i++) t[i] = dv.getUint16(p + i * 2) / 65535;
      p += entries * 2;
      return t;
    };
    inputTables = Array.from({ length: inChan }, () => readTable(inEntries));
    const clutCount = grid ** inChan * outChan;
    clut = new Float32Array(clutCount);
    for (let i = 0; i < clutCount; i++) clut[i] = dv.getUint16(p + i * 2) / 65535;
    p += clutCount * 2;
    outputTables = Array.from({ length: outChan }, () => readTable(outEntries));
  } else if (sig === 'mft1') {
    let p = lutOffset + 48;
    const readTable = () => {
      const t = new Float32Array(256);
      for (let i = 0; i < 256; i++) t[i] = profileBytes[p + i] / 255;
      p += 256;
      return t;
    };
    inputTables = Array.from({ length: inChan }, () => readTable());
    const clutCount = grid ** inChan * outChan;
    clut = new Float32Array(clutCount);
    for (let i = 0; i < clutCount; i++) clut[i] = profileBytes[p + i] / 255;
    p += clutCount;
    outputTables = Array.from({ length: outChan }, () => readTable());
  } else {
    throw new Error(`CMYKプロファイルの変換表形式（${sig}）が未対応です`);
  }
  return { grid, inChan, outChan, inputTables, clut, outputTables };
}

function applyTable(table, v) {
  const x = Math.min(1, Math.max(0, v)) * (table.length - 1);
  const i = Math.floor(x);
  const f = x - i;
  return i >= table.length - 1 ? table[table.length - 1] : table[i] * (1 - f) + table[i + 1] * f;
}

// Apply a parsed LUT to normalised (0..1) inputs; returns normalised
// outputs. Multilinear interpolation; ICC CLUT order has the first input
// channel varying slowest.
function applyLut(lut, input) {
  const { grid, inChan, outChan, inputTables, clut, outputTables } = lut;
  const mapped = input.map((v, ch) => applyTable(inputTables[ch], v));
  const pos = mapped.map((v) => Math.min(1, Math.max(0, v)) * (grid - 1));
  const base = pos.map((v) => Math.min(grid - 2, Math.floor(v)));
  const frac = pos.map((v, i) => v - base[i]);
  const out = new Array(outChan).fill(0);
  for (let corner = 0; corner < (1 << inChan); corner++) {
    let weight = 1;
    let clutIndex = 0;
    for (let ch = 0; ch < inChan; ch++) {
      const bit = (corner >> (inChan - 1 - ch)) & 1;
      weight *= bit ? frac[ch] : 1 - frac[ch];
      clutIndex = (clutIndex * grid + base[ch] + bit);
    }
    if (!weight) continue;
    clutIndex *= outChan;
    for (let ch = 0; ch < outChan; ch++) out[ch] += clut[clutIndex + ch] * weight;
  }
  return out.map((v, ch) => applyTable(outputTables[ch], v));
}

// sRGB -> Lab (D50) via XYZ with Bradford adaptation.
function srgbToLab(r, g, b) {
  const lin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  const R = lin(r), G = lin(g), B = lin(b);
  // sRGB D65 XYZ
  let X = R * 0.4124564 + G * 0.3575761 + B * 0.1804375;
  let Y = R * 0.2126729 + G * 0.7151522 + B * 0.0721750;
  let Z = R * 0.0193339 + G * 0.1191920 + B * 0.9503041;
  // Bradford D65 -> D50
  const X50 = X * 1.0478112 + Y * 0.0228866 + Z * -0.0501270;
  const Y50 = X * 0.0295424 + Y * 0.9904844 + Z * -0.0170491;
  const Z50 = X * -0.0092345 + Y * 0.0150436 + Z * 0.7521316;
  X = X50; Y = Y50; Z = Z50;
  const xn = 0.96422, yn = 1.0, zn = 0.82521; // Bradford-adapted D50 white (sRGB white maps to Lab 100,0,0)
  const f = (t) => t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116;
  const fx = f(X / xn), fy = f(Y / yn), fz = f(Z / zn);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

// Lab (ICC PCS) -> CMYK 0..1 through a B2A1 LUT.
function labToCmyk01(b2aLut, L, a, b) {
  // ICC PCS Lab encoding normalised to 0..1 for the LUT input tables.
  return applyLut(b2aLut, [L / 100, (a + 128) / 255, (b + 128) / 255]);
}


// Total ink limit for the sRGB -> CMYK conversion (the main route for
// illustrations since ver.1.31): saturated dark colours can exceed
// 330% total ink through the profile LUT, so scale all four channels
// down proportionally to at most 300%. On the user's sample this
// changed colour negligibly (only the darkest ~3% of pixels were
// capped). The CMYK PSD paths are not capped.
const TOTAL_INK_LIMIT = 3.0; // 300%

function capTotalInk(cmyk01) {
  const total = cmyk01[0] + cmyk01[1] + cmyk01[2] + cmyk01[3];
  if (total <= TOTAL_INK_LIMIT) return cmyk01;
  const scale = TOTAL_INK_LIMIT / total;
  return cmyk01.map((v) => v * scale);
}

function makeConverter(convertLab) {
  // Cache: illustrations repeat colours a lot (flat areas, line art).
  const cache = new Map();
  return (r, g, b) => {
    const key = (r << 16) | (g << 8) | b;
    const hit = cache.get(key);
    if (hit) return hit;
    // Paper white: the LUT leaves a small tint at Lab(100,0,0); snap
    // near-white to no ink so white illustration backgrounds stay clean.
    if (r >= 254 && g >= 254 && b >= 254) return [0, 0, 0, 0];
    const [L, a, bb] = srgbToLab(r, g, b);
    // Floor (not round) so the capped total stays within the limit.
    const cmyk = capTotalInk(convertLab(L, a, bb))
      .map((v) => Math.floor(Math.min(1, Math.max(0, v)) * 255));
    if (cache.size < 1 << 20) cache.set(key, cmyk);
    return cmyk;
  };
}

// Return rgb(0-255) -> [c,m,y,k] 0-255 through the destination profile.
function makeSrgbToCmyk(profileBytes) {
  const b2a = parseLut(profileBytes, ['B2A1', 'B2A0'], 3, 4);
  return makeConverter((L, a, b) => labToCmyk01(b2a, L, a, b));
}

// Return cmyk(0-255 ink) -> [c,m,y,k] 0-255, converting from the
// source profile embedded in a CMYK PSD (e.g. Generic CMYK Profile)
// to the destination profile, relative colorimetric on both sides
// (A2B1 -> PCS Lab -> B2A1). This replaces the ver.1.23 approach of
// approximating Generic CMYK with a bundled SWOP profile: the PSD
// itself carries the real profile, so no extra file is needed.
function makeCmykToCmyk(sourceBytes, destBytes) {
  const tag4 = (o) => String.fromCharCode(sourceBytes[o], sourceBytes[o + 1], sourceBytes[o + 2], sourceBytes[o + 3]);
  if (!sourceBytes || sourceBytes.length < 132 || tag4(36) !== 'acsp' || tag4(16) !== 'CMYK') {
    throw new Error('PSDに埋め込まれたICCプロファイルがCMYK用ではありません');
  }
  let a2b;
  try {
    a2b = parseLut(sourceBytes, ['A2B1', 'A2B0'], 4, 3);
  } catch {
    throw new Error('PSDに埋め込まれたICCプロファイルの変換表を読めませんでした');
  }
  const b2a = parseLut(destBytes, ['B2A1', 'B2A0'], 3, 4);
  const pcsIsXyz = tag4(20) === 'XYZ ';
  const cache = new Map();
  return (c, m, y, k) => {
    if (!c && !m && !y && !k) return [0, 0, 0, 0]; // paper white stays no ink
    const key = (c << 24) | (m << 16) | (y << 8) | k;
    const hit = cache.get(key);
    if (hit) return hit;
    const pcs = applyLut(a2b, [c / 255, m / 255, y / 255, k / 255]);
    let L, a, b;
    if (pcsIsXyz) {
      // PCS XYZ, u1Fixed15 encoding (normalised value x ~2), D50.
      const [X, Y, Z] = pcs.map((v) => v * 1.99997);
      const f = (t) => t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116;
      const fx = f(X / 0.96422), fy = f(Y), fz = f(Z / 0.82521);
      L = 116 * fy - 16; a = 500 * (fx - fy); b = 200 * (fy - fz);
    } else {
      // PCS Lab encoded 0..1 (L/100, (a+128)/255, (b+128)/255).
      L = pcs[0] * 100; a = pcs[1] * 255 - 128; b = pcs[2] * 255 - 128;
    }
    const cmyk = labToCmyk01(b2a, L, a, b)
      .map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255));
    if (cache.size < 1 << 20) cache.set(key, cmyk);
    return cmyk;
  };
}

