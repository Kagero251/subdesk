// Stored illustrations registered from PSD in ver.1.30-1.36.
// PSD acceptance was removed in ver.1.37 (sRGB PNG is the route),
// but illustrations already stored in this form must keep exporting,
// so only the decoder remains.
//
// Stored form: the extracted flattened composite, deflated, in a
// data URL with a small JSON header (and the ICC profile embedded
// in the PSD, kept for reference; CMYK values export as-is).

export const STORED_ILLUSTRATION_PREFIX = 'data:application/vnd.subdesk.illustration;base64,';

const MAX_PIXELS = 80_000_000;

function fail(message) { throw new Error(message); }

async function inflate(bytes) {
  if (!('DecompressionStream' in globalThis)) fail('このブラウザでは挿絵データを処理できません');
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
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

