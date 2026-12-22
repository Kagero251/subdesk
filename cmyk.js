// sRGB -> CMYK conversion through a real ICC output profile
// (JapanColor2001Uncoated.icc, Japan Color 2001 Uncoated).
//
// The profile is used unaltered: it is embedded as-is in the PDF/X-1a
// OutputIntent, and its B2A1 (relative colorimetric) LUT drives the
// illustration conversion here. Copyright 2002 Adobe Systems, Inc.
// Distributed under the Adobe Color Profile Bundling Agreement, which
// permits distribution standalone, embedded in digital image files, and
// bundled with application software subject to its Section 3 terms
// (see JapanColor2001Uncoated-LICENSE.txt). The profile must not be
// modified, and must be referenced by its ICC profile description string.
//
// Conversion path: sRGB (assumed source, PNGs carry no profile handling
// here) -> XYZ D65 -> Bradford adaptation to D50 -> CIELAB (ICC PCS) ->
// profile input tables -> CLUT (trilinear) -> output tables -> CMYK.

export const CMYK_PROFILE_NAME = 'Japan Color 2001 Uncoated';
export const CMYK_PROFILE_FILE = 'JapanColor2001Uncoated.icc';
// No fallback URL: this profile is not in the ICC Profile Registry, so
// the bundled file (distributed under the Adobe bundling agreement) is
// the only source. It must be published alongside the app.

let profileCache = null;

export async function loadCmykProfile() {
  if (profileCache) return profileCache;
  const errors = [];
  for (const url of [CMYK_PROFILE_FILE]) {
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
      profileCache = { bytes, convert: makeSrgbToCmyk(bytes) };
      return profileCache;
    } catch (e) {
      errors.push(`${url}: ${e.message}`);
    }
  }
  throw new Error(`CMYKプロファイル（${CMYK_PROFILE_NAME}）を読み込めませんでした。通信環境を確認してください（${errors.join(' / ')}）`);
}

// Parse the B2A1 tag (mft2 or mft1) and return rgb(0-255) -> [c,m,y,k] 0-255.
export function makeSrgbToCmyk(profileBytes) {
  const dv = new DataView(profileBytes.buffer, profileBytes.byteOffset, profileBytes.byteLength);
  const tag4 = (o) => String.fromCharCode(profileBytes[o], profileBytes[o + 1], profileBytes[o + 2], profileBytes[o + 3]);
  const tagCount = dv.getUint32(128);
  let lutOffset = null;
  for (const wanted of ['B2A1', 'B2A0']) {
    for (let i = 0; i < tagCount; i++) {
      const o = 132 + i * 12;
      if (tag4(o) === wanted) { lutOffset = dv.getUint32(o + 4); break; }
    }
    if (lutOffset !== null) break;
  }
  if (lutOffset === null) throw new Error('CMYKプロファイルにB2A変換表がありません');
  const sig = tag4(lutOffset);
  const inChan = profileBytes[lutOffset + 8];
  const outChan = profileBytes[lutOffset + 9];
  const grid = profileBytes[lutOffset + 10];
  if (inChan !== 3 || outChan !== 4 || grid < 2) throw new Error('CMYKプロファイルの変換表形式が未対応です');

  let inputTables, clut, outputTables, clutScale;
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
    inputTables = [readTable(inEntries), readTable(inEntries), readTable(inEntries)];
    const clutCount = grid ** 3 * outChan;
    clut = new Float32Array(clutCount);
    for (let i = 0; i < clutCount; i++) clut[i] = dv.getUint16(p + i * 2) / 65535;
    p += clutCount * 2;
    outputTables = [readTable(outEntries), readTable(outEntries), readTable(outEntries), readTable(outEntries)];
    clutScale = 1;
  } else if (sig === 'mft1') {
    let p = lutOffset + 48;
    const readTable = () => {
      const t = new Float32Array(256);
      for (let i = 0; i < 256; i++) t[i] = profileBytes[p + i] / 255;
      p += 256;
      return t;
    };
    inputTables = [readTable(), readTable(), readTable()];
    const clutCount = grid ** 3 * outChan;
    clut = new Float32Array(clutCount);
    for (let i = 0; i < clutCount; i++) clut[i] = profileBytes[p + i] / 255;
    p += clutCount;
    outputTables = [readTable(), readTable(), readTable(), readTable()];
    clutScale = 1;
  } else {
    throw new Error(`CMYKプロファイルの変換表形式（${sig}）が未対応です`);
  }
  void clutScale;

  const applyTable = (table, v) => {
    const x = Math.min(1, Math.max(0, v)) * (table.length - 1);
    const i = Math.floor(x);
    const f = x - i;
    return i >= table.length - 1 ? table[table.length - 1] : table[i] * (1 - f) + table[i + 1] * f;
  };

  // sRGB -> Lab (D50) via XYZ with Bradford adaptation.
  const srgbToLab = (r, g, b) => {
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
  };

  // Cache: illustrations repeat colours a lot (flat areas, line art).
  const cache = new Map();
  return (r, g, b) => {
    const key = (r << 16) | (g << 8) | b;
    const hit = cache.get(key);
    if (hit) return hit;
    // Paper white: the LUT leaves a ~0.4% tint at Lab(100,0,0); snap
    // near-white to no ink so white illustration backgrounds stay clean.
    if (r >= 254 && g >= 254 && b >= 254) return [0, 0, 0, 0];
    const [L, a, bb] = srgbToLab(r, g, b);
    // ICC PCS Lab encoding normalised to 0..1 for the LUT input tables.
    const input = [
      applyTable(inputTables[0], L / 100),
      applyTable(inputTables[1], (a + 128) / 255),
      applyTable(inputTables[2], (bb + 128) / 255),
    ];
    // Trilinear interpolation in the CLUT. ICC CLUT order: first input
    // channel varies slowest.
    const pos = input.map((v) => Math.min(1, Math.max(0, v)) * (grid - 1));
    const base = pos.map((v) => Math.min(grid - 2, Math.floor(v)));
    const frac = pos.map((v, i) => v - base[i]);
    const out = [0, 0, 0, 0];
    for (let corner = 0; corner < 8; corner++) {
      const idx = [0, 1, 2].map((ch) => base[ch] + ((corner >> (2 - ch)) & 1));
      const weight = [0, 1, 2].reduce((w, ch) => w * (((corner >> (2 - ch)) & 1) ? frac[ch] : 1 - frac[ch]), 1);
      if (!weight) continue;
      const clutIndex = ((idx[0] * grid + idx[1]) * grid + idx[2]) * outChan;
      for (let ch = 0; ch < 4; ch++) out[ch] += clut[clutIndex + ch] * weight;
    }
    const cmyk = out.map((v, ch) => Math.round(applyTable(outputTables[ch], v) * 255));
    if (cache.size < 1 << 20) cache.set(key, cmyk);
    return cmyk;
  };
}
