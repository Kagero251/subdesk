// PSD illustration support.
//
// Only the flattened composite image is read (the final Image Data
// section); layers are not kept. CMYK values are preserved as ink
// amounts (PSD stores them inverted: 255 = no ink), together with the
// embedded ICC profile (image resource 1039) when the file carries
// one, so a CMYK PSD exported with e.g. Generic CMYK Profile keeps
// both its numbers and the profile that describes them. PNG cannot
// hold CMYK at all, which is why PSD is accepted alongside it.
//
// Stored form: the extracted composite is deflated and kept in the
// image record as a data URL with a small JSON header, instead of
// the original PSD file, so layered PSDs do not bloat the backup
// JSON or Dropbox sync. The original file stays on the user's
// device; what is stored here is the merged picture only.

export const STORED_ILLUSTRATION_PREFIX = 'data:application/vnd.subdesk.illustration;base64,';

const MODE_NAMES = {
  0: 'Bitmap', 1: 'Grayscale', 2: 'Indexed', 3: 'RGB', 4: 'CMYK',
  7: 'Multichannel', 8: 'Duotone', 9: 'Lab',
};
// Colour channels per PSD colour mode we can read, and the mode name
// used for the stored composite.
const SUPPORTED = {
  0: { mode: 'gray', channels: 1 },
  1: { mode: 'gray', channels: 1 },
  2: { mode: 'rgb', channels: 1 },
  3: { mode: 'rgb', channels: 3 },
  4: { mode: 'cmyk', channels: 4 },
};
const MAX_PIXELS = 80_000_000;

function fail(message) { throw new Error(message); }

async function inflate(bytes) {
  if (!('DecompressionStream' in globalThis)) fail('このブラウザではPSDのZIP圧縮を処理できません');
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function deflate(bytes) {
  if (!('CompressionStream' in globalThis)) return null;
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// Decode one PackBits row into exactly rowBytes bytes.
function unpackBits(src, offset, count, rowBytes) {
  const out = new Uint8Array(rowBytes);
  let pos = offset;
  const end = offset + count;
  let filled = 0;
  while (pos < end) {
    const n = src[pos] > 127 ? src[pos] - 256 : src[pos];
    pos++;
    if (n >= 0) {
      const len = n + 1;
      if (pos + len > end || filled + len > rowBytes) fail('PSDのRLEデータが不正です');
      out.set(src.subarray(pos, pos + len), filled);
      pos += len;
      filled += len;
    } else if (n !== -128) {
      const len = 1 - n;
      if (pos >= end || filled + len > rowBytes) fail('PSDのRLEデータが不正です');
      out.fill(src[pos], filled, filled + len);
      pos++;
      filled += len;
    }
  }
  if (filled !== rowBytes) fail('PSDのRLEデータが不正です');
  return out;
}

// Read the flattened composite of a PSD (version 1) file.
// Returns { width, height, mode: 'cmyk'|'rgb'|'gray', planes, alpha,
// icc, depth } where planes are Uint8Array colour planes in ink /
// RGB / gray values (CMYK already un-inverted) and alpha is a
// Uint8Array or null.
export async function parsePsdComposite(bytes) {
  if (bytes.length < 26 || String.fromCharCode(...bytes.subarray(0, 4)) !== '8BPS') {
    fail('PSDファイルではありません');
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = dv.getUint16(4);
  if (version === 2) fail('PSB形式には対応していません。PSD形式で書き出してください');
  if (version !== 1) fail('PSDの形式が不正です');
  const channels = dv.getUint16(12);
  const height = dv.getUint32(14);
  const width = dv.getUint32(18);
  const depth = dv.getUint16(22);
  const colorMode = dv.getUint16(24);
  const supported = SUPPORTED[colorMode];
  if (!supported) {
    fail(`PSDのカラーモード「${MODE_NAMES[colorMode] || colorMode}」には対応していません。CMYK・RGB・グレースケールのいずれかで書き出してください`);
  }
  if (!width || !height || width * height > MAX_PIXELS) fail('PSDの画像サイズが大きすぎます');
  if (![1, 8, 16].includes(depth) || (depth === 1 && colorMode !== 0)) {
    fail(`PSDのビット深度（${depth}bit）には対応していません。8bitで書き出してください`);
  }
  if (channels < supported.channels) fail('PSDのチャンネル数が不正です');

  let pos = 26;
  const need = (n) => { if (pos + n > bytes.length) fail('PSDファイルが途中で切れています'); };
  // Colour mode data (palette for Indexed).
  need(4);
  const colorModeLength = dv.getUint32(pos); pos += 4;
  need(colorModeLength);
  const palette = colorMode === 2 && colorModeLength >= 768
    ? bytes.subarray(pos, pos + 768) : null;
  if (colorMode === 2 && !palette) fail('PSDのパレットがありません');
  pos += colorModeLength;
  // Image resources: pick up the embedded ICC profile (1039) and the
  // indexed transparency index (1047).
  need(4);
  const resourcesLength = dv.getUint32(pos); pos += 4;
  need(resourcesLength);
  const resourcesEnd = pos + resourcesLength;
  let icc = null;
  let transparencyIndex = null;
  while (pos + 8 <= resourcesEnd) {
    const sig = String.fromCharCode(...bytes.subarray(pos, pos + 4));
    if (!['8BIM', '8B64', 'PHUT', 'AgHg', 'DCSR'].includes(sig)) break;
    const id = dv.getUint16(pos + 4);
    pos += 6;
    need(1);
    const nameLength = bytes[pos];
    pos += 1 + nameLength;
    if (nameLength % 2 === 0) pos += 1; // Pascal name padded to even size
    need(4);
    const dataLength = dv.getUint32(pos); pos += 4;
    need(dataLength);
    if (id === 1039 && dataLength > 0) icc = new Uint8Array(bytes.subarray(pos, pos + dataLength));
    if (id === 1047 && dataLength >= 2) transparencyIndex = dv.getUint16(pos);
    pos += dataLength + (dataLength % 2);
  }
  pos = resourcesEnd;
  // Layer and mask information: skipped, the composite is what we keep.
  need(4);
  const layerLength = dv.getUint32(pos); pos += 4;
  need(layerLength);
  pos += layerLength;
  // Image data: compression method, then planar channel rows.
  need(2);
  const compression = dv.getUint16(pos); pos += 2;
  const rowBytes = depth === 1 ? Math.ceil(width / 8) : width * (depth / 8);
  const rowCount = channels * height;
  let rows;
  if (compression === 0) {
    need(rowCount * rowBytes);
    rows = [];
    for (let i = 0; i < rowCount; i++) {
      rows.push(bytes.subarray(pos, pos + rowBytes));
      pos += rowBytes;
    }
  } else if (compression === 1) {
    need(rowCount * 2);
    const counts = [];
    for (let i = 0; i < rowCount; i++) counts.push(dv.getUint16(pos + i * 2));
    pos += rowCount * 2;
    rows = counts.map((count) => {
      need(count);
      const row = unpackBits(bytes, pos, count, rowBytes);
      pos += count;
      return row;
    });
  } else if (compression === 2 || compression === 3) {
    const raw = await inflate(bytes.subarray(pos));
    if (raw.length < rowCount * rowBytes) fail('PSDのZIPデータが不正です');
    rows = [];
    for (let i = 0; i < rowCount; i++) {
      const row = new Uint8Array(raw.subarray(i * rowBytes, (i + 1) * rowBytes));
      if (compression === 3) {
        // Horizontal prediction: each sample is the difference from
        // the previous sample in the row.
        if (depth === 16) {
          for (let x = 1; x < width; x++) {
            const prev = (row[(x - 1) * 2] << 8) | row[(x - 1) * 2 + 1];
            const cur = ((row[x * 2] << 8) | row[x * 2 + 1]) + prev & 0xffff;
            row[x * 2] = cur >> 8;
            row[x * 2 + 1] = cur & 0xff;
          }
        } else if (depth === 8) {
          for (let x = 1; x < width; x++) row[x] = (row[x] + row[x - 1]) & 0xff;
        }
      }
      rows.push(row);
    }
  } else {
    fail(`PSDの圧縮形式（${compression}）には対応していません`);
  }

  // Convert channel rows to 8-bit planes.
  const planeOf = (channel) => {
    const plane = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      const row = rows[channel * height + y];
      if (depth === 8) {
        plane.set(row.subarray(0, width), y * width);
      } else if (depth === 16) {
        for (let x = 0; x < width; x++) {
          plane[y * width + x] = Math.round(((row[x * 2] << 8) | row[x * 2 + 1]) / 257);
        }
      } else { // Bitmap, 1 bit: 1 = black
        for (let x = 0; x < width; x++) {
          plane[y * width + x] = (row[x >> 3] >> (7 - (x & 7))) & 1 ? 0 : 255;
        }
      }
    }
    return plane;
  };

  let planes;
  let alpha = null;
  if (colorMode === 2) {
    // Indexed: palette is planar (256 reds, 256 greens, 256 blues).
    const index = planeOf(0);
    planes = [new Uint8Array(width * height), new Uint8Array(width * height), new Uint8Array(width * height)];
    for (let i = 0; i < index.length; i++) {
      planes[0][i] = palette[index[i]];
      planes[1][i] = palette[256 + index[i]];
      planes[2][i] = palette[512 + index[i]];
    }
    if (transparencyIndex !== null) {
      alpha = new Uint8Array(width * height);
      for (let i = 0; i < index.length; i++) alpha[i] = index[i] === transparencyIndex ? 0 : 255;
    }
  } else {
    planes = [];
    for (let c = 0; c < supported.channels; c++) planes.push(planeOf(c));
    if (colorMode === 4) {
      // PSD stores CMYK inverted (255 = no ink); keep ink amounts.
      for (const plane of planes) {
        for (let i = 0; i < plane.length; i++) plane[i] = 255 - plane[i];
      }
    }
  }
  if (channels > supported.channels && !alpha) {
    // First extra channel is transparency; further saved alpha /
    // spot channels are not part of the illustration page.
    alpha = planeOf(supported.channels);
  }
  return { width, height, mode: supported.mode, planes, alpha, icc, depth, colorMode };
}

// ---------- stored form ----------
function bytesToBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function base64ToBytes(base64) {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export function isStoredIllustration(data) {
  return typeof data === 'string' && data.startsWith(STORED_ILLUSTRATION_PREFIX);
}

// Encode a parsed composite for storage in the image record. The
// embedded ICC profile (when present) is kept with the picture so
// the Generic CMYK premise conversion can use the profile the file
// itself carries.
export async function encodeStoredIllustration(parsed, iccName = null) {
  const header = new TextEncoder().encode(JSON.stringify({
    v: 1,
    width: parsed.width,
    height: parsed.height,
    mode: parsed.mode,
    alpha: !!parsed.alpha,
    iccName: iccName || null,
    iccLength: parsed.icc ? parsed.icc.length : 0,
  }));
  const pixels = new Uint8Array(parsed.width * parsed.height * (parsed.planes.length + (parsed.alpha ? 1 : 0)));
  let offset = 0;
  for (const plane of parsed.planes) { pixels.set(plane, offset); offset += plane.length; }
  if (parsed.alpha) pixels.set(parsed.alpha, offset);
  const compressed = await deflate(pixels);
  if (!compressed) fail('このブラウザではPSD挿絵を保存できません');
  const out = new Uint8Array(4 + header.length + (parsed.icc ? parsed.icc.length : 0) + compressed.length);
  new DataView(out.buffer).setUint32(0, header.length);
  out.set(header, 4);
  if (parsed.icc) out.set(parsed.icc, 4 + header.length);
  out.set(compressed, 4 + header.length + (parsed.icc ? parsed.icc.length : 0));
  return STORED_ILLUSTRATION_PREFIX + bytesToBase64(out);
}

export async function decodeStoredIllustration(dataUrl) {
  if (!isStoredIllustration(dataUrl)) fail('挿絵データの形式が不正です');
  const bytes = base64ToBytes(dataUrl.slice(STORED_ILLUSTRATION_PREFIX.length));
  if (bytes.length < 4) fail('挿絵データが不正です');
  const headerLength = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0);
  if (4 + headerLength > bytes.length) fail('挿絵データが不正です');
  let header;
  try {
    header = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + headerLength)));
  } catch { fail('挿絵データが不正です'); }
  const channelCount = { cmyk: 4, rgb: 3, gray: 1 }[header.mode];
  if (!channelCount || !Number.isSafeInteger(header.width) || !Number.isSafeInteger(header.height)
    || header.width <= 0 || header.height <= 0 || header.width * header.height > MAX_PIXELS
    || !Number.isSafeInteger(header.iccLength) || header.iccLength < 0) {
    fail('挿絵データが不正です');
  }
  const iccStart = 4 + headerLength;
  const pixelStart = iccStart + header.iccLength;
  if (pixelStart > bytes.length) fail('挿絵データが不正です');
  const pixels = await inflate(bytes.subarray(pixelStart));
  const planeSize = header.width * header.height;
  const expected = planeSize * (channelCount + (header.alpha ? 1 : 0));
  if (pixels.length !== expected) fail('挿絵データが不正です');
  const planes = [];
  for (let c = 0; c < channelCount; c++) {
    planes.push(new Uint8Array(pixels.subarray(c * planeSize, (c + 1) * planeSize)));
  }
  return {
    width: header.width,
    height: header.height,
    mode: header.mode,
    planes,
    alpha: header.alpha ? new Uint8Array(pixels.subarray(channelCount * planeSize)) : null,
    icc: header.iccLength ? new Uint8Array(bytes.subarray(iccStart, pixelStart)) : null,
    iccName: header.iccName || null,
  };
}

// Small PNG preview for the illustration list (browsers cannot show
// PSD / CMYK data in an <img>). Colour is approximate; the stored
// composite keeps the real values.
export function makeIllustrationPreview(parsed) {
  if (typeof document === 'undefined') return null;
  const scale = Math.min(1, 256 / Math.max(parsed.width, parsed.height));
  const w = Math.max(1, Math.round(parsed.width * scale));
  const h = Math.max(1, Math.round(parsed.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  const image = ctx.createImageData(w, h);
  for (let y = 0; y < h; y++) {
    const sy = Math.min(parsed.height - 1, Math.floor(y / scale));
    for (let x = 0; x < w; x++) {
      const sx = Math.min(parsed.width - 1, Math.floor(x / scale));
      const src = sy * parsed.width + sx;
      const dst = (y * w + x) * 4;
      let r, g, b;
      if (parsed.mode === 'cmyk') {
        const [c, m, yy, k] = parsed.planes.map((plane) => plane[src]);
        r = (255 - c) * (255 - k) / 255;
        g = (255 - m) * (255 - k) / 255;
        b = (255 - yy) * (255 - k) / 255;
      } else if (parsed.mode === 'rgb') {
        [r, g, b] = parsed.planes.map((plane) => plane[src]);
      } else {
        r = g = b = parsed.planes[0][src];
      }
      image.data[dst] = r;
      image.data[dst + 1] = g;
      image.data[dst + 2] = b;
      image.data[dst + 3] = parsed.alpha ? parsed.alpha[src] : 255;
    }
  }
  ctx.putImageData(image, 0, 0);
  return canvas.toDataURL('image/png');
}
