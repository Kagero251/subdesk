import { parseTtfCmap, parsePng } from './vertical-pdf.js?v=135';
import { NOTICE_PRESETS, ADULT_NOTICES } from './notices.js?v=135';
import { loadCmykProfile, profileDescription } from './cmyk.js?v=135';
import { isStoredIllustration, decodeStoredIllustration } from './psd.js?v=135';

export { loadCmykProfile, profileDescription };

export function download(name, blob) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}

export async function deflateBytes(bytes) {
  if (!('CompressionStream' in window)) return null;
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

let fontCache = null;
export async function loadFont() {
  if (fontCache) return fontCache;
  let fontBytes = null;
  for (const path of ['GenEiKoburiMin6-R.ttf', 'fonts/GenEiKoburiMin6-R.ttf']) {
    try {
      const res = await fetch(path, { cache: 'no-cache' });
      if (!res.ok) continue;
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.length > 1000000) { fontBytes = buf; break; }
    } catch {}
  }
  if (!fontBytes) throw new Error('フォントを読み込めませんでした');
  fontCache = { fontBytes, font: parseTtfCmap(fontBytes) };
  return fontCache;
}
export function releaseFont() { fontCache = null; }

// Build colophon lines for the whole-work PDF from a work's colophon settings.
export function colophonLines(work) {
  const colo = work?.colophon || {};
  const lines = [{ text: work?.title || '', size: 16, gap: 11 }];
  if (colo.subtitle) lines.push({ text: colo.subtitle, size: 8, gap: 12 });
  lines.push({ text: '' });
  for (const issue of colo.issues || []) if (issue.date || issue.note) lines.push({ text: [issue.date, issue.note].filter(Boolean).join('　') });
  const publishRows = (colo.publishRows || []).filter((r) => r.value);
  if (publishRows.length) for (const row of publishRows) lines.push({ text: `${row.label}　${row.value}` });
  else {
    if (work?.author) lines.push({ text: `著者　${work.author}` });
    if (work?.publisher) lines.push({ text: `発行　${work.publisher}` });
  }
  const contactRows = (colo.contactRows || []).filter((r) => r.value);
  if (contactRows.length) for (const row of contactRows) lines.push({ text: `${row.label}　${row.value}` });
  else if (work?.contact) lines.push({ text: `連絡先　${work.contact}` });
  for (const [id, text] of NOTICE_PRESETS) if ((colo.notices || []).includes(id)) lines.push({ text, size: 8 });
  for (const n of colo.notices || []) if (n && !NOTICE_PRESETS.some(([id]) => id === n)) lines.push({ text: n, size: 8 });
  if (colo.adult) for (const text of ADULT_NOTICES) lines.push({ text, size: 8 });
  for (const text of String(colo.freeNotice || '').split('\n')) if (text.trim()) lines.push({ text: text.trim(), size: 8 });
  return lines;
}

// ---------- illustrations ----------
// Prepare a stored illustration (PNG data URL, or a PSD composite
// stored by psd.js) for embedding in the PDF.
// Opaque, non-interlaced PNGs keep their IDAT stream untouched (PDF reads it
// with FlateDecode + PNG predictors). Images with alpha/transparency or
// interlacing are decoded losslessly and split into colour + SMask streams.
const PNG_CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function dataUrlBytes(dataUrl) {
  const base64 = String(dataUrl).split(',')[1] || '';
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function inflateBytes(bytes) {
  if (!('DecompressionStream' in window)) throw new Error('このブラウザでは透過PNGを処理できません');
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function deflateRaw(bytes) {
  const compressed = await deflateBytes(bytes);
  return compressed ? { stream: compressed, filter: 'FlateDecode' } : { stream: bytes, filter: null };
}

// Undo PNG scanline filters for one (sub)image; returns rows of raw bytes.
function unfilterRows(data, offset, width, height, channels, bitDepth) {
  const rowBytes = Math.ceil(width * channels * bitDepth / 8);
  const bpp = Math.max(1, Math.ceil(channels * bitDepth / 8));
  const rows = [];
  let prev = new Uint8Array(rowBytes);
  let pos = offset;
  for (let y = 0; y < height; y++) {
    const filter = data[pos++];
    const row = new Uint8Array(data.subarray(pos, pos + rowBytes));
    pos += rowBytes;
    for (let i = 0; i < rowBytes; i++) {
      const left = i >= bpp ? row[i - bpp] : 0;
      const up = prev[i];
      const upLeft = i >= bpp ? prev[i - bpp] : 0;
      if (filter === 1) row[i] = (row[i] + left) & 0xff;
      else if (filter === 2) row[i] = (row[i] + up) & 0xff;
      else if (filter === 3) row[i] = (row[i] + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - upLeft);
        row[i] = (row[i] + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft)) & 0xff;
      } else if (filter !== 0) throw new Error('PNGの形式が不正です');
    }
    rows.push(row);
    prev = row;
  }
  return { rows, next: pos };
}

const ADAM7 = [[0,0,8,8],[4,0,8,8],[0,4,4,8],[2,0,4,4],[0,2,2,4],[1,0,2,2],[0,1,1,2]];

async function decodePng(png) {
  const channels = PNG_CHANNELS[png.colorType];
  if (!channels) throw new Error('未対応のPNG形式です');
  const raw = await inflateBytes(png.idat);
  // Gather per-pixel samples: colour bytes plus optional alpha bytes.
  const keep16 = png.bitDepth === 16 && png.colorType !== 3;
  const outDepth = keep16 ? 16 : 8;
  const colorChannels = png.colorType === 0 || png.colorType === 4 ? 1 : 3;
  const bytesPerSample = outDepth / 8;
  const color = new Uint8Array(png.width * png.height * colorChannels * bytesPerSample);
  const alpha = new Uint8Array(png.width * png.height * bytesPerSample);
  let hasAlpha = png.colorType === 4 || png.colorType === 6 || !!png.trns;
  const sample = (row, index) => {
    if (png.bitDepth === 16) return (row[index * 2] << 8) | row[index * 2 + 1];
    if (png.bitDepth === 8) return row[index];
    const bitPos = index * png.bitDepth;
    const byte = row[bitPos >> 3];
    const shift = 8 - png.bitDepth - (bitPos & 7);
    return (byte >> shift) & ((1 << png.bitDepth) - 1);
  };
  const writeSample = (buf, index, value) => {
    if (bytesPerSample === 2) { buf[index * 2] = value >> 8; buf[index * 2 + 1] = value & 0xff; }
    else buf[index] = value;
  };
  const scaleTo8 = (value) => png.bitDepth === 8 ? value
    : Math.round(value * 255 / ((1 << png.bitDepth) - 1));
  const putPixel = (x, y, row, px) => {
    const base = px * channels;
    const out = y * png.width + x;
    let a = null;
    if (png.colorType === 3) {
      const idx = sample(row, base);
      const pal = png.palette || new Uint8Array(0);
      color[out * 3] = pal[idx * 3] || 0;
      color[out * 3 + 1] = pal[idx * 3 + 1] || 0;
      color[out * 3 + 2] = pal[idx * 3 + 2] || 0;
      if (png.trns) a = idx < png.trns.length ? png.trns[idx] : 255;
    } else if (png.colorType === 0 || png.colorType === 4) {
      const g = sample(row, base);
      writeSample(color, out, keep16 ? g : scaleTo8(g));
      if (png.colorType === 4) a = sample(row, base + 1);
      else if (png.trns) a = g === ((png.trns[0] << 8) | png.trns[1]) ? 0 : (1 << png.bitDepth) - 1;
    } else {
      const rgb = [0, 1, 2].map((i) => sample(row, base + i));
      rgb.forEach((v, i) => writeSample(color, out * 3 + i, keep16 ? v : v));
      if (png.colorType === 6) a = sample(row, base + 3);
      else if (png.trns) {
        const t = [0, 1, 2].map((i) => (png.trns[i * 2] << 8) | png.trns[i * 2 + 1]);
        a = rgb.every((v, i) => v === t[i]) ? 0 : (1 << png.bitDepth) - 1;
      }
    }
    if (a !== null) writeSample(alpha, out, keep16 ? a : (png.bitDepth === 16 ? a >> 8 : a));
  };
  if (!png.interlace) {
    const { rows } = unfilterRows(raw, 0, png.width, png.height, channels, png.bitDepth);
    rows.forEach((row, y) => { for (let x = 0; x < png.width; x++) putPixel(x, y, row, x); });
  } else {
    let pos = 0;
    for (const [x0, y0, dx, dy] of ADAM7) {
      const w = Math.max(0, Math.ceil((png.width - x0) / dx));
      const h = Math.max(0, Math.ceil((png.height - y0) / dy));
      if (!w || !h) continue;
      const { rows, next } = unfilterRows(raw, pos, w, h, channels, png.bitDepth);
      pos = next;
      rows.forEach((row, j) => {
        for (let i = 0; i < w; i++) putPixel(x0 + i * dx, y0 + j * dy, row, i);
      });
    }
  }
  return { color, alpha: hasAlpha ? alpha : null, colorChannels, outDepth };
}

// Judge whether an illustration will print on the K plate only in
// PDF/X-1a, using exactly the same criteria as the export paths:
// gray mode, CMYK with no CMY anywhere, or RGB/PNG whose every
// white-composited pixel has R=G=B.
export async function judgeMonochrome(dataUrl) {
  if (isStoredIllustration(dataUrl)) {
    const img = await decodeStoredIllustration(dataUrl);
    if (img.mode === 'gray') return true;
    const pixels = img.width * img.height;
    if (img.mode === 'cmyk') {
      for (let px = 0; px < pixels; px++) {
        if (img.planes[0][px] || img.planes[1][px] || img.planes[2][px]) return false;
      }
      return true;
    }
    for (let px = 0; px < pixels; px++) {
      const a = img.alpha ? img.alpha[px] / 255 : 1;
      const [r, g, b] = img.planes.map((plane) => Math.round(plane[px] * a + 255 * (1 - a)));
      if (r !== g || g !== b) return false;
    }
    return true;
  }
  const png = parsePng(dataUrlBytes(dataUrl));
  const { color, alpha, colorChannels, outDepth } = await decodePng(png);
  if (colorChannels === 1) return true;
  const sampleAt = (buf, i) => outDepth === 16 ? buf[i * 2] : buf[i];
  for (let px = 0; px < png.width * png.height; px++) {
    let r = sampleAt(color, px * 3), g = sampleAt(color, px * 3 + 1), b = sampleAt(color, px * 3 + 2);
    if (alpha) {
      const a = sampleAt(alpha, px) / 255;
      r = Math.round(r * a + 255 * (1 - a));
      g = Math.round(g * a + 255 * (1 - a));
      b = Math.round(b * a + 255 * (1 - a));
    }
    if (r !== g || g !== b) return false;
  }
  return true;
}

// Prepare a stored PSD composite (see psd.js) for the PDF.
// Normal PDF: values embedded as-is (DeviceCMYK / DeviceRGB /
// DeviceGray, alpha as SMask), lossless at 8 bits.
// PDF/X-1a: alpha composited onto white, then
//   CMYK: values as-is, unless genericCmykSource is on, in which
//     case they are converted from the profile embedded in the PSD
//     (e.g. Generic CMYK Profile) to Japan Color 2001 Coated.
//     K-only pictures stay K-only either way.
//   RGB: sRGB premise conversion, as with PNG.
//   Gray: K plate only.
async function prepareStoredIllustration(dataUrl, { cmykProfile, genericCmykSource }) {
  const img = await decodeStoredIllustration(dataUrl);
  const pixels = img.width * img.height;
  const colorSpace = { cmyk: 'DeviceCMYK', rgb: 'DeviceRGB', gray: 'DeviceGray' }[img.mode];
  if (!cmykProfile) {
    const channels = img.planes.length;
    const out = new Uint8Array(pixels * channels);
    for (let px = 0; px < pixels; px++) {
      for (let c = 0; c < channels; c++) out[px * channels + c] = img.planes[c][px];
    }
    const main = await deflateRaw(out);
    return {
      width: img.width, height: img.height, bitsPerComponent: 8,
      colorSpace, stream: main.stream, filter: main.filter, decodeParms: null,
      smask: img.alpha ? { bitsPerComponent: 8, ...(await deflateRaw(img.alpha)) } : null,
    };
  }
  const out = new Uint8Array(pixels * 4);
  const alphaAt = (px) => img.alpha ? img.alpha[px] / 255 : 1;
  if (img.mode === 'cmyk') {
    let convert = null;
    if (genericCmykSource) {
      if (!img.icc) {
        throw new Error('Generic CMYK Profile前提の変換には、PSDに埋め込まれたICCプロファイルが必要です。この挿絵のPSDには埋め込まれていないので、「ICCプロファイルの埋め込み」を入れて書き出し直して登録するか、チェックを外してください（外すとCMYKの値はそのまま入ります）');
      }
      convert = cmykProfile.convertFromCmyk(img.icc);
    }
    // K-only pictures (no CMY anywhere) keep their K plate as-is;
    // converting them would add CMY colour cast and registration risk.
    let kOnly = true;
    for (let px = 0; px < pixels; px++) {
      if (img.planes[0][px] || img.planes[1][px] || img.planes[2][px]) { kOnly = false; break; }
    }
    for (let px = 0; px < pixels; px++) {
      const a = alphaAt(px);
      // Composite onto white paper: ink amounts scale with alpha.
      const ink = img.planes.map((plane) => Math.round(plane[px] * a));
      const cmyk = convert && !kOnly ? convert(...ink) : ink;
      out.set(cmyk, px * 4);
    }
  } else if (img.mode === 'gray') {
    for (let px = 0; px < pixels; px++) {
      const gray = Math.round(img.planes[0][px] * alphaAt(px) + 255 * (1 - alphaAt(px)));
      out.set([0, 0, 0, 255 - gray], px * 4);
    }
  } else {
    const pixelRgb = (px) => {
      const a = alphaAt(px);
      return img.planes.map((plane) => Math.round(plane[px] * a + 255 * (1 - a)));
    };
    let grayscale = true;
    for (let px = 0; px < pixels; px++) {
      const [r, g, b] = pixelRgb(px);
      if (r !== g || g !== b) { grayscale = false; break; }
    }
    for (let px = 0; px < pixels; px++) {
      const [r, g, b] = pixelRgb(px);
      out.set(grayscale ? [0, 0, 0, 255 - r] : cmykProfile.convert(r, g, b), px * 4);
    }
  }
  const main = await deflateRaw(out);
  return {
    width: img.width, height: img.height, bitsPerComponent: 8,
    colorSpace: 'DeviceCMYK', stream: main.stream, filter: main.filter,
    decodeParms: null, smask: null,
  };
}

export async function prepareIllustration(dataUrl, { cmykProfile = null, genericCmykSource = false } = {}) {
  if (isStoredIllustration(dataUrl)) {
    return prepareStoredIllustration(dataUrl, { cmykProfile, genericCmykSource });
  }
  const png = parsePng(dataUrlBytes(dataUrl));
  if (cmykProfile) {
    // PDF/X-1a: always decode, composite alpha onto white (no transparency
    // / SMask allowed), and convert to DeviceCMYK through the real Japan
    // Color 2001 Coated ICC profile (B2A1 LUT). The convert function
    // assumes sRGB source colours. Not lossless.
    const { color, alpha, colorChannels, outDepth } = await decodePng(png);
    const sampleAt = (buf, i) => outDepth === 16 ? buf[i * 2] : buf[i]; // 16-bit -> 8-bit (lossy)
    const pixelRgb = (px) => {
      let r, g, b;
      if (colorChannels === 1) { r = g = b = sampleAt(color, px); }
      else { r = sampleAt(color, px * 3); g = sampleAt(color, px * 3 + 1); b = sampleAt(color, px * 3 + 2); }
      if (alpha) {
        const a = sampleAt(alpha, px) / 255;
        r = Math.round(r * a + 255 * (1 - a));
        g = Math.round(g * a + 255 * (1 - a));
        b = Math.round(b * a + 255 * (1 - a));
      }
      return [r, g, b];
    };
    // Monochrome / grayscale illustrations (every composited pixel has
    // R=G=B, including grayscale PNGs) stay on the K plate only, so black
    // is K100% like the body text and grays get no CMY colour cast or
    // registration risk. Colour illustrations use the profile as before.
    let grayscale = true;
    for (let px = 0; px < png.width * png.height; px++) {
      const [r, g, b] = pixelRgb(px);
      if (r !== g || g !== b) { grayscale = false; break; }
    }
    const out = new Uint8Array(png.width * png.height * 4);
    for (let px = 0; px < png.width * png.height; px++) {
      const [r, g, b] = pixelRgb(px);
      const cmyk = grayscale ? [0, 0, 0, 255 - r] : cmykProfile.convert(r, g, b);
      out[px * 4] = cmyk[0];
      out[px * 4 + 1] = cmyk[1];
      out[px * 4 + 2] = cmyk[2];
      out[px * 4 + 3] = cmyk[3];
    }
    const main = await deflateRaw(out);
    return {
      width: png.width, height: png.height, bitsPerComponent: 8,
      colorSpace: 'DeviceCMYK', stream: main.stream, filter: main.filter,
      decodeParms: null, smask: null,
    };
  }
  const direct = !png.interlace && !png.trns && [0, 2, 3].includes(png.colorType);
  if (direct) {
    const colors = PNG_CHANNELS[png.colorType];
    return {
      width: png.width, height: png.height, bitsPerComponent: png.bitDepth,
      colorSpace: png.colorType === 0 ? 'DeviceGray'
        : png.colorType === 2 ? 'DeviceRGB' : ['Indexed', png.palette || new Uint8Array(3)],
      stream: png.idat, filter: 'FlateDecode',
      decodeParms: `<< /Predictor 15 /Colors ${colors} /BitsPerComponent ${png.bitDepth} /Columns ${png.width} >>`,
      smask: null,
    };
  }
  const { color, alpha, colorChannels, outDepth } = await decodePng(png);
  const main = await deflateRaw(color);
  return {
    width: png.width, height: png.height, bitsPerComponent: outDepth,
    colorSpace: colorChannels === 1 ? 'DeviceGray' : 'DeviceRGB',
    stream: main.stream, filter: main.filter, decodeParms: null,
    smask: alpha ? { bitsPerComponent: outDepth, ...(await deflateRaw(alpha)) } : null,
  };
}
