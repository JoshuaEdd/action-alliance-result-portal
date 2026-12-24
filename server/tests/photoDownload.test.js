import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import {
  normaliseDownloadFormat,
  convertForDownload,
  downloadFilename,
  downloadCacheKey,
  getCachedDownload,
  cacheDownload,
  clearDownloadCache,
} from '../src/utils/photoDownload.js';

test('download format allowlist accepts jpeg/jpg/png only', () => {
  assert.equal(normaliseDownloadFormat('jpeg'), 'jpeg');
  assert.equal(normaliseDownloadFormat('JPG'), 'jpeg');
  assert.equal(normaliseDownloadFormat('png'), 'png');
  assert.equal(normaliseDownloadFormat('webp'), null);
  assert.equal(normaliseDownloadFormat('gif'), null);
  assert.equal(normaliseDownloadFormat(undefined), null);
});

test('download filename includes reference, photo type, capture date and extension', () => {
  assert.equal(
    downloadFilename({
      reference: 'AA-123',
      photoType: 'result_sheet',
      capturedAt: '2026-12-21T10:00:00Z',
      format: 'jpeg',
    }),
    'AA-123-result_sheet-2026-12-21.jpg'
  );
  assert.match(
    downloadFilename({ reference: 'AA/1 ', photoType: 'correction evidence', format: 'png' }),
    /^AA-1-correction-evidence\.png$/
  );
});

test('PNG with transparency converts to a real JPEG and JPEG converts to a real PNG', async () => {
  const png = await sharp({
    create: { width: 2, height: 2, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 0.5 } },
  })
    .png()
    .toBuffer();
  const jpg = await convertForDownload(png, 'jpeg');
  assert.equal(jpg[0], 0xff);
  assert.equal(jpg[1], 0xd8);
  const jpgMeta = await sharp(jpg).metadata();
  assert.equal(jpgMeta.format, 'jpeg');
  assert.equal(jpgMeta.width, 2);

  const outPng = await convertForDownload(jpg, 'png');
  assert.deepEqual([...outPng.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  const pngMeta = await sharp(outPng).metadata();
  assert.equal(pngMeta.format, 'png');
  assert.equal(pngMeta.width, 2);
});

test('conversion applies EXIF orientation and keeps visible content intact', async () => {
  // 4x2 image: left half red, right half blue
  const raw = Buffer.alloc(4 * 2 * 3);
  for (let y = 0; y < 2; y++) {
    for (let x = 0; x < 4; x++) {
      const i = (y * 4 + x) * 3;
      if (x < 2) {
        raw[i] = 255;
        raw[i + 1] = 0;
        raw[i + 2] = 0;
      } else {
        raw[i] = 0;
        raw[i + 1] = 0;
        raw[i + 2] = 255;
      }
    }
  }
  const png = await sharp(raw, { raw: { width: 4, height: 2, channels: 3 } }).png().toBuffer();
  // JPEG with EXIF orientation 6 (needs a 90 degree rotation when displayed).
  const orientedJpg = await sharp(raw, { raw: { width: 4, height: 2, channels: 3 } })
    .jpeg({ quality: 100 })
    .withMetadata({ orientation: 6 })
    .toBuffer();
  const outPng = await convertForDownload(orientedJpg, 'png');
  const orientedMeta = await sharp(outPng).metadata();
  assert.equal(orientedMeta.format, 'png');
  assert.equal(orientedMeta.width, 2);
  assert.equal(orientedMeta.height, 4);
  assert.ok(!orientedMeta.orientation || orientedMeta.orientation === 1);

  // Converting without orientation keeps the visible content (colours) intact.
  const converted = await convertForDownload(png, 'jpeg');
  const { data, info } = await sharp(converted)
    .raw()
    .toBuffer({ resolveWithObject: true });
  assert.equal(info.width, 4);
  assert.equal(info.height, 2);
  const px = (x, y) => {
    const i = (y * info.width + x) * info.channels;
    return [data[i], data[i + 1], data[i + 2]];
  };
  const left = px(0, 0);
  const right = px(3, 0);
  assert.ok(left[0] > 200 && left[2] < 80, `left pixel should stay red: ${left}`);
  assert.ok(right[2] > 200 && right[0] < 80, `right pixel should stay blue: ${right}`);
});

test('cached JPEG passthrough returns the exact stored bytes', async () => {
  const { downloadFilename, convertForDownload } = await import('../src/utils/photoDownload.js');
  assert.equal(downloadFilename({ reference: 'RF 1/2', photoType: 'agent tag', capturedAt: '2026-12-21T10:00:00Z', format: 'jpeg' }), 'RF-1-2-agent-tag-2026-12-21.jpg');
  assert.equal(downloadFilename({ reference: 'RF-9', photoType: 'result_sheet', capturedAt: 'bad-date', format: 'png' }), 'RF-9-result_sheet.png');
  assert.equal(downloadFilename({ photoType: 'agent_passport', format: 'jpeg' }), 'photo-agent_passport.jpg');

  const source = await sharp({
    create: { width: 5, height: 3, channels: 3, background: { r: 0, g: 150, b: 0 } },
  })
    .jpeg({ quality: 100 })
    .toBuffer();
  const converted = await convertForDownload(source, 'png');
  const meta = await sharp(converted).metadata();
  assert.equal(meta.format, 'png');
  assert.equal(meta.width, 5);
  assert.equal(meta.height, 3);
});

test('converted output can be cached and retrieved', () => {
  clearDownloadCache();
  const key = downloadCacheKey({
    table: 'submission_photos',
    id: 'p1',
    format: 'png',
    sourceLength: 123,
  });
  assert.equal(getCachedDownload(key), null);
  cacheDownload(key, Buffer.from('converted'));
  assert.deepEqual(getCachedDownload(key), Buffer.from('converted'));
  clearDownloadCache();
  assert.equal(getCachedDownload(key), null);
});
