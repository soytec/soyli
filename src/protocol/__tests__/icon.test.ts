import { expect, test } from 'bun:test';
import { sha256 } from '../events.ts';
import { iconDimensions, iconMime, verifyIconBytes } from '../icon.ts';

function pngHeader(width: number, height: number) {
  const bytes = new Uint8Array(33);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13);
  bytes.set([73, 72, 68, 82], 12); // IHDR
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

function jpegHeader(width: number, height: number, withApp1 = false) {
  const prefix = withApp1 ? [0xff, 0xd8, 0xff, 0xe1, 0x00, 0x04, 0x00, 0x00] : [0xff, 0xd8];
  const bytes = new Uint8Array(prefix.length + 13);
  bytes.set(prefix, 0);
  const offset = prefix.length;
  const view = new DataView(bytes.buffer);
  bytes[offset] = 0xff;
  bytes[offset + 1] = 0xc0; // SOF0
  view.setUint16(offset + 2, 11);
  bytes[offset + 4] = 8;
  view.setUint16(offset + 5, height);
  view.setUint16(offset + 7, width);
  bytes[offset + 9] = 1;
  return bytes;
}

function webpVp8x(width: number, height: number) {
  const bytes = new Uint8Array(30);
  const view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode('RIFF'), 0);
  view.setUint32(4, bytes.length - 8, true);
  bytes.set(new TextEncoder().encode('WEBPVP8X'), 8);
  view.setUint32(16, 10, true);
  const w = width - 1;
  const h = height - 1;
  bytes[24] = w & 0xff;
  bytes[25] = (w >> 8) & 0xff;
  bytes[26] = (w >> 16) & 0xff;
  bytes[27] = h & 0xff;
  bytes[28] = (h >> 8) & 0xff;
  bytes[29] = (h >> 16) & 0xff;
  return bytes;
}

function webpVp8(width: number, height: number) {
  const bytes = new Uint8Array(30);
  const view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode('RIFF'), 0);
  view.setUint32(4, bytes.length - 8, true);
  bytes.set(new TextEncoder().encode('WEBPVP8 '), 8);
  view.setUint32(16, 10, true);
  bytes[20] = 0x10; // keyframe bit = 0
  bytes[23] = 0x9d;
  bytes[24] = 0x01;
  bytes[25] = 0x2a;
  view.setUint16(26, width & 0x3fff, true);
  view.setUint16(28, height & 0x3fff, true);
  return bytes;
}

function webpVp8l(width: number, height: number) {
  const bytes = new Uint8Array(25);
  const view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode('RIFF'), 0);
  view.setUint32(4, bytes.length - 8, true);
  bytes.set(new TextEncoder().encode('WEBPVP8L'), 8);
  view.setUint32(16, 5, true);
  bytes[20] = 0x2f;
  const packed = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  view.setUint32(21, packed >>> 0, true);
  return bytes;
}

test('PNG, JPEG and all common WebP headers bound dimensions before decoding', async () => {
  for (const bytes of [
    pngHeader(21, 13),
    jpegHeader(21, 13, false),
    jpegHeader(21, 13, true),
    webpVp8(21, 13),
    webpVp8x(21, 13),
    webpVp8l(21, 13),
  ]) {
    expect(iconDimensions(bytes)).toEqual({ width: 21, height: 13 });
    expect(
      await verifyIconBytes(bytes, { hash: await sha256(bytes), mime: iconMime(bytes)! }),
    ).toEqual({ width: 21, height: 13, mime: iconMime(bytes)! });
    await expect(
      verifyIconBytes(bytes, { hash: '0'.repeat(64), mime: iconMime(bytes)! }),
    ).rejects.toThrow('Invalid manifest icon bytes');
    for (const end of [0, 3, 8, 12])
      expect(() => iconDimensions(bytes.subarray(0, end))).toThrow('dimensions');
  }
});

test('hash-addressed screenshots infer supported format but keep declared MIME and digest binding', async () => {
  for (const bytes of [pngHeader(21, 13), jpegHeader(21, 13), webpVp8x(21, 13)]) {
    const hash = await sha256(bytes);
    expect(await verifyIconBytes(bytes, { hash, mime: null })).toEqual({
      width: 21,
      height: 13,
      mime: iconMime(bytes)!,
    });
    await expect(verifyIconBytes(bytes, { hash: '0'.repeat(64), mime: null })).rejects.toThrow();
    await expect(verifyIconBytes(bytes, { hash, mime: 'image/svg+xml' })).rejects.toThrow();
    const mismatch = iconMime(bytes) === 'image/png' ? 'image/jpeg' : 'image/png';
    await expect(verifyIconBytes(bytes, { hash, mime: mismatch })).rejects.toThrow();
  }
  for (const bytes of [
    // Valid 1x1 GIF; rejection must not depend on an optional GIF encoder.
    Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'),
    new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
    new TextEncoder().encode('<html>not an image</html>'),
  ])
    await expect(
      verifyIconBytes(bytes, { hash: await sha256(bytes), mime: null }),
    ).rejects.toThrow();
});

test('oversized signed PNG dimensions and malformed chunk lengths fail before image decode', async () => {
  const png = pngHeader(100_000, 100_000);
  await expect(
    verifyIconBytes(png, { hash: await sha256(png), mime: 'image/png' }),
  ).rejects.toThrow('presentation budget');
  const webp = webpVp8x(21, 13);
  new DataView(webp.buffer).setUint32(16, 0xffffffff, true);
  expect(() => iconDimensions(webp)).toThrow('dimensions');
});
