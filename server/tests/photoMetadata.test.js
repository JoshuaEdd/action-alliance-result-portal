import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractImageMetadata, metadataSource, analyzePhotoModification } from '../src/utils/imageMetadata.js';
import { reverseGeocodeDetails, reverseGeocodePlace } from '../src/utils/placeName.js';
import { submissionSchema, correctionProposalSchema, parseDeviceInfo, parseModificationReport } from '../src/middleware/validateSubmission.js';

// Build a small little-endian TIFF/EXIF block with make, model, orientation,
// DateTimeOriginal and GPS lat/lng.
function buildExifTiff() {
  const tiff = Buffer.alloc(230);
  tiff.write('II', 0, 'ascii');
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4);
  // IFD0 at 8: 5 entries
  tiff.writeUInt16LE(5, 8);
  let e = 10;
  const entry = (tag, type, count, value) => {
    tiff.writeUInt16LE(tag, e);
    tiff.writeUInt16LE(type, e + 2);
    tiff.writeUInt32LE(count, e + 4);
    if (typeof value === 'number') tiff.writeUInt32LE(value, e + 8);
    else value.copy(tiff, e + 8);
    e += 12;
  };
  // Make "TestCam\0" at 74
  tiff.write('TestCam\0', 74, 'ascii');
  entry(0x010f, 2, 8, 74);
  // Model "Model X\0" at 82
  tiff.write('Model X\0', 82, 'ascii');
  entry(0x0110, 2, 8, 82);
  // Orientation 6 (inline short)
  const orient = Buffer.alloc(4);
  orient.writeUInt16LE(6, 0);
  entry(0x0112, 3, 1, orient);
  entry(0x8769, 4, 1, 90); // Exif IFD
  entry(0x8825, 4, 1, 128); // GPS IFD
  tiff.writeUInt32LE(0, e);

  // Exif IFD at 90: DateTimeOriginal at 108
  tiff.writeUInt16LE(1, 90);
  const dateStr = '2026:12:21 10:11:12\0';
  tiff.write(dateStr, 108, 'ascii');
  tiff.writeUInt16LE(0x9003, 92);
  tiff.writeUInt16LE(2, 94);
  tiff.writeUInt32LE(dateStr.length, 96);
  tiff.writeUInt32LE(108, 100);
  tiff.writeUInt32LE(0, 102);

  // GPS IFD at 128
  tiff.writeUInt16LE(4, 128);
  let g = 130;
  const gpsEntry = (tag, type, count, value) => {
    tiff.writeUInt16LE(tag, g);
    tiff.writeUInt16LE(type, g + 2);
    tiff.writeUInt32LE(count, g + 4);
    if (typeof value === 'number') tiff.writeUInt32LE(value, g + 8);
    else value.copy(tiff, g + 8);
    g += 12;
  };
  const n = Buffer.from('N\0\0\0', 'ascii');
  const east = Buffer.from('E\0\0\0', 'ascii');
  gpsEntry(1, 2, 2, n);
  gpsEntry(2, 5, 3, 182);
  gpsEntry(3, 2, 2, east);
  gpsEntry(4, 5, 3, 206);
  tiff.writeUInt32LE(0, g);
  // lat rationals: 4, 48, 56
  const rats = [4, 1, 48, 1, 56, 1, 7, 1, 2, 1, 0, 1];
  rats.forEach((v, i) => tiff.writeUInt32LE(v, 182 + i * 4));
  return tiff;
}

function buildJpegWithExif() {
  const tiff = buildExifTiff();
  const app1Payload = Buffer.concat([Buffer.from('Exif\0\0', 'ascii'), tiff]);
  const app1Len = Buffer.alloc(2);
  app1Len.writeUInt16BE(app1Payload.length + 2, 0);
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1]), app1Len, app1Payload]);

  const sof = Buffer.alloc(19);
  sof.writeUInt16BE(0xffc0, 0);
  sof.writeUInt16BE(17, 2);
  sof.writeUInt8(8, 4);
  sof.writeUInt16BE(480, 5);
  sof.writeUInt16BE(640, 7);
  sof.writeUInt8(1, 9);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app1, sof, Buffer.from([0xff, 0xd9])]);
}

test('extractImageMetadata reads JPEG dimensions and EXIF fields', () => {
  const meta = extractImageMetadata(buildJpegWithExif());
  assert.equal(meta.width, 640);
  assert.equal(meta.height, 480);
  assert.equal(meta.camera_make, 'TestCam');
  assert.equal(meta.camera_model, 'Model X');
  assert.equal(meta.orientation, 6);
  assert.equal(meta.exif_captured_at.toISOString(), '2026-12-21T10:11:12.000Z');
  assert.ok(Math.abs(meta.exif_lat - (4 + 48 / 60 + 56 / 3600)) < 1e-6);
  assert.ok(Math.abs(meta.exif_lng - (7 + 2 / 60)) < 1e-6);
});

test('extractImageMetadata reads PNG dimensions and leaves missing EXIF null', () => {
  const png = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
  png.writeUInt32BE(800, 16);
  png.writeUInt32BE(600, 20);
  const meta = extractImageMetadata(png);
  assert.equal(meta.width, 800);
  assert.equal(meta.height, 600);
  assert.equal(meta.camera_make, null);
  assert.equal(meta.exif_lat, null);
  assert.equal(meta.orientation, null);
});

test('metadataSource reports where stored metadata came from', () => {
  const jpg = extractImageMetadata(buildJpegWithExif());
  assert.equal(metadataSource({ clientMeta: true, exif: jpg }), 'browser_api,exif,server_processing');
  const png = extractImageMetadata(Buffer.from('not an image at all'));
  assert.equal(metadataSource({ clientMeta: false, exif: png }), 'server_processing');
});

test('reverse geocoding resolves structured address parts and caches success', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return {
      ok: true,
      json: async () => ({
        address: {
          road: 'Aba Road',
          house_number: '12',
          city: 'Port Harcourt',
          county: 'Port Harcourt',
          state: 'Rivers State',
          country: 'Nigeria',
        },
      }),
    };
  };
  try {
    const first = await reverseGeocodeDetails(4.8156, 7.0498);
    assert.equal(first.country, 'Nigeria');
    assert.equal(first.region, 'Rivers State');
    assert.equal(first.city, 'Port Harcourt');
    assert.equal(first.district, 'Port Harcourt');
    assert.equal(first.street, 'Aba Road');
    assert.equal(first.building, '12');
    assert.match(first.address, /Port Harcourt/);
    await reverseGeocodeDetails(4.8156, 7.0498);
    assert.equal(calls, 1, 'second lookup should come from cache');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('reverse geocoding failure returns null and keeps coordinates usable', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('offline');
  };
  try {
    const details = await reverseGeocodeDetails(9.123, 8.456);
    assert.equal(details, null);
    assert.equal(await reverseGeocodePlace(9.123, 8.456), null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('submission validation keeps per-photo metadata objects and rejects malformed entries', () => {
  const body = {
    pollingUnitId: '00000000-0000-0000-0000-000000000001',
    totalRegisteredVoters: '100',
    totalAccreditedVoters: '80',
    totalInvalidVotes: '2',
    partyVotes: JSON.stringify([{ partyId: '00000000-0000-0000-0000-000000000002', votes: '78' }]),
    submittingAgentName: 'Ada Obi',
    submittingAgentPhone: '08012345678',
    captureLat: '5.49',
    captureLng: '7.02',
    capturedAt: new Date().toISOString(),
    photoTimestamps: JSON.stringify({
      resultSheetPhoto: {
        capturedAt: '2026-12-21T10:00:00.000Z',
        lat: 5.49,
        lng: 7.02,
        accuracy: 12,
        deviceInfo: { userAgent: 'TestBrowser', platform: 'Android', screen: '1080x2400', bad: { nested: true } },
      },
      agentTagPhoto: { capturedAt: 'not a date', lat: 1, lng: 2 },
      agentPassportPhoto: '2026-12-21T10:05:00.000Z',
    }),
  };
  const r = submissionSchema.safeParse(body);
  assert.equal(r.success, true);
  assert.equal(r.data.photoTimestamps.resultSheetPhoto.lat, 5.49);
  assert.equal(r.data.photoTimestamps.resultSheetPhoto.deviceInfo.userAgent, 'TestBrowser');
  assert.equal(r.data.photoTimestamps.resultSheetPhoto.deviceInfo.bad, undefined);
  assert.equal(r.data.photoTimestamps.agentTagPhoto, undefined);
  assert.equal(r.data.photoTimestamps.agentPassportPhoto.lat, null);
});

test('correction validation accepts optional evidence metadata fields', () => {
  const r = correctionProposalSchema.safeParse({
    totalRegisteredVoters: '100',
    totalAccreditedVoters: '80',
    totalInvalidVotes: '2',
    partyVotes: [{ partyId: '00000000-0000-0000-0000-000000000002', votes: 78 }],
    reason: 'Entered the wrong figures for party B on the result sheet.',
    evidenceCapturedAt: '2026-12-21T10:00:00.000Z',
    evidenceLat: 5.49,
    evidenceLng: 7.02,
    evidenceAccuracy: 15,
    evidenceDeviceInfo: JSON.stringify({ userAgent: 'TestBrowser' }),
  });
  assert.equal(r.success, true);
  assert.equal(parseDeviceInfo(r.data.evidenceDeviceInfo).userAgent, 'TestBrowser');
});

// Generic little-endian TIFF builder for focused EXIF cases.
function buildTiffGeneric({ ifd0 = [], exif = [] } = {}) {
  const tiff = Buffer.alloc(512);
  tiff.write('II', 0, 'ascii');
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4);
  let dataPtr = 300;
  const writeValue = (entryOff, e) => {
    if (e.type === 2) {
      const str = Buffer.from(`${e.value}\0`, 'utf8');
      tiff.writeUInt32LE(str.length, entryOff + 4);
      if (str.length <= 4) str.copy(tiff, entryOff + 8);
      else {
        tiff.writeUInt32LE(dataPtr, entryOff + 8);
        str.copy(tiff, dataPtr);
        dataPtr += str.length + (str.length % 2);
      }
    } else if (e.type === 3) {
      tiff.writeUInt32LE(1, entryOff + 4);
      tiff.writeUInt16LE(e.value, entryOff + 8);
    } else if (e.type === 4) {
      tiff.writeUInt32LE(1, entryOff + 4);
      tiff.writeUInt32LE(e.value, entryOff + 8);
    }
  };
  const exifOff = 8 + 2 + (ifd0.length + (exif.length ? 1 : 0)) * 12 + 4;
  const all0 = [...ifd0];
  if (exif.length) all0.push({ tag: 0x8769, type: 4, value: exifOff });
  tiff.writeUInt16LE(all0.length, 8);
  let pos = 10;
  for (const e of all0) {
    tiff.writeUInt16LE(e.tag, pos);
    tiff.writeUInt16LE(e.type, pos + 2);
    writeValue(pos, e);
    pos += 12;
  }
  tiff.writeUInt32LE(0, pos);
  if (exif.length) {
    tiff.writeUInt16LE(exif.length, exifOff);
    let p = exifOff + 2;
    for (const e of exif) {
      tiff.writeUInt16LE(e.tag, p);
      tiff.writeUInt16LE(e.type, p + 2);
      writeValue(p, e);
      p += 12;
    }
    tiff.writeUInt32LE(0, p);
  }
  return tiff;
}

function buildJpegWithTiff(tiff, width = 640, height = 480) {
  const app1Payload = Buffer.concat([Buffer.from('Exif\0\0', 'ascii'), tiff]);
  const app1Len = Buffer.alloc(2);
  app1Len.writeUInt16BE(app1Payload.length + 2, 0);
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1]), app1Len, app1Payload]);
  const sof = Buffer.alloc(19);
  sof.writeUInt16BE(0xffc0, 0);
  sof.writeUInt16BE(17, 2);
  sof.writeUInt8(8, 4);
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof.writeUInt8(1, 9);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app1, sof, Buffer.from([0xff, 0xd9])]);
}

function buildPngWithSoftware(software, width = 100, height = 80) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    return Buffer.concat([len, Buffer.from(type, 'ascii'), data, Buffer.alloc(4)]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const text = Buffer.from(`Software\0${software}`, 'utf8');
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('tEXt', text), chunk('IEND', Buffer.alloc(0))]);
}

test('editing software and changed EXIF dates are detected as edits', () => {
  const tiff = buildTiffGeneric({
    ifd0: [
      { tag: 0x0131, type: 2, value: 'Adobe Photoshop 25.0' },
      { tag: 0x0132, type: 2, value: '2026:12:21 12:00:00' },
    ],
    exif: [{ tag: 0x9003, type: 2, value: '2026:12:21 10:00:00' }],
  });
  const img = extractImageMetadata(buildJpegWithTiff(tiff));
  assert.equal(img.software, 'Adobe Photoshop 25.0');
  assert.equal(img.exif_captured_at.toISOString(), '2026-12-21T10:00:00.000Z');
  assert.equal(img.exif_modified_at.toISOString(), '2026-12-21T12:00:00.000Z');
  const mod = analyzePhotoModification({ image: img });
  assert.equal(mod.is_modified, true);
  assert.equal(mod.details.edited, true);
  assert.equal(mod.details.software, 'Adobe Photoshop 25.0');
  assert.ok(mod.details.operations.includes('editing_software'));
  assert.ok(mod.details.operations.includes('exif_date_modified'));
  assert.ok(mod.details.reasons.some((r) => r.includes('Adobe Photoshop')));
});

test('EXIF dimensions with a different aspect ratio are recorded as cropped', () => {
  const tiff = buildTiffGeneric({
    exif: [
      { tag: 0xa002, type: 4, value: 1000 },
      { tag: 0xa003, type: 4, value: 1000 },
    ],
  });
  const img = extractImageMetadata(buildJpegWithTiff(tiff, 1000, 500));
  const mod = analyzePhotoModification({ image: img });
  assert.equal(mod.is_modified, true);
  assert.equal(mod.details.cropped, true);
  assert.equal(mod.details.exif_dimensions, '1000x1000');
  assert.equal(mod.details.actual_dimensions, '1000x500');
  assert.equal(mod.details.original_dimensions, '1000x1000');
  assert.equal(mod.details.final_dimensions, '1000x500');
  assert.equal(mod.details.final_format, 'JPEG');
  assert.equal(mod.details.original_format, null);
  assert.ok(mod.details.operations.includes('crop'));
});

test('EXIF dimensions with the same aspect ratio are recorded as resize, not crop', () => {
  const tiff = buildTiffGeneric({
    exif: [
      { tag: 0xa002, type: 4, value: 1600 },
      { tag: 0xa003, type: 4, value: 1200 },
    ],
  });
  const img = extractImageMetadata(buildJpegWithTiff(tiff, 800, 600));
  const mod = analyzePhotoModification({ image: img });
  assert.equal(mod.details.cropped, false);
  assert.equal(mod.details.processed, true);
  assert.equal(mod.is_modified, true);
  assert.ok(mod.details.operations.includes('resize'));
});

test('live camera report records app processing without flagging tampering', () => {
  const img = extractImageMetadata(buildJpegWithTiff(buildTiffGeneric(), 640, 480));
  const mod = analyzePhotoModification({
    image: img,
    clientReport: {
      source: 'live_camera',
      processed: true,
      edited: false,
      cropped: false,
      modified: false,
      operations: ['watermark_overlay', 'jpeg_reencode', 'unknown_op'],
      originalDimensions: '640x480',
    },
  });
  assert.equal(mod.is_modified, false);
  assert.equal(mod.details.processed, true);
  assert.equal(mod.details.source, 'live_camera');
  assert.equal(mod.details.edited, false);
  assert.equal(mod.details.cropped, false);
  assert.equal(mod.details.modified, false);
  assert.equal(mod.details.original_dimensions, '640x480');
  assert.equal(mod.details.final_dimensions, '640x480');
  assert.equal(mod.details.final_format, 'JPEG');
  assert.deepEqual(mod.details.operations, ['watermark_overlay', 'jpeg_reencode']);
});

test('photo with intact camera EXIF is unmodified and keeps its EXIF fields', () => {
  const tiff = buildTiffGeneric({
    ifd0: [
      { tag: 0x010f, type: 2, value: 'Canon' },
      { tag: 0x0110, type: 2, value: 'IXUS' },
      { tag: 0x0132, type: 2, value: '2026:12:21 10:00:00' },
    ],
    exif: [
      { tag: 0x9003, type: 2, value: '2026:12:21 10:00:00' },
      { tag: 0xa002, type: 4, value: 640 },
      { tag: 0xa003, type: 4, value: 480 },
    ],
  });
  const img = extractImageMetadata(buildJpegWithTiff(tiff, 640, 480));
  assert.equal(img.camera_make, 'Canon');
  assert.equal(img.camera_model, 'IXUS');
  const mod = analyzePhotoModification({ image: img });
  assert.equal(mod.is_modified, false);
  assert.equal(mod.details.edited, false);
  assert.equal(mod.details.cropped, false);
  assert.equal(mod.details.modified, false);
  assert.equal(mod.details.processed, false);
  assert.equal(mod.details.original_dimensions, '640x480');
  assert.equal(mod.details.final_dimensions, '640x480');
  assert.equal(mod.details.exif_captured_at, '2026-12-21T10:00:00.000Z');
});

test('per-photo metadata stays associated with its own photo slot', () => {
  const r = submissionSchema.safeParse({
    pollingUnitId: '00000000-0000-0000-0000-000000000001',
    totalRegisteredVoters: '100',
    totalAccreditedVoters: '80',
    totalInvalidVotes: '2',
    partyVotes: JSON.stringify([{ partyId: '00000000-0000-0000-0000-000000000002', votes: '78' }]),
    submittingAgentName: 'Ada Obi',
    submittingAgentPhone: '08012345678',
    captureLat: '5.49',
    captureLng: '7.02',
    capturedAt: new Date().toISOString(),
    photoTimestamps: JSON.stringify({
      agentTagPhoto: {
        capturedAt: '2026-12-21T10:00:00.000Z',
        lat: 5.1,
        lng: 7.1,
        modification: { source: 'live_camera', processed: true, originalDimensions: '100x80' },
      },
      resultSheetPhoto: {
        capturedAt: '2026-12-21T10:01:00.000Z',
        lat: 5.2,
        lng: 7.2,
        modification: { source: 'live_camera', processed: true, originalDimensions: '200x160' },
      },
      agentPassportPhoto: {
        capturedAt: '2026-12-21T10:02:00.000Z',
        lat: 5.3,
        lng: 7.3,
      },
    }),
  });
  assert.equal(r.success, true);
  const m = r.data.photoTimestamps;
  assert.equal(m.agentTagPhoto.capturedAt.toISOString(), '2026-12-21T10:00:00.000Z');
  assert.equal(m.resultSheetPhoto.capturedAt.toISOString(), '2026-12-21T10:01:00.000Z');
  assert.equal(m.agentTagPhoto.lat, 5.1);
  assert.equal(m.resultSheetPhoto.lat, 5.2);
  assert.equal(m.agentPassportPhoto.lat, 5.3);
  assert.equal(m.agentTagPhoto.modification.originalDimensions, '100x80');
  assert.equal(m.resultSheetPhoto.modification.originalDimensions, '200x160');
  assert.equal(m.agentPassportPhoto.modification, null);
});

test('unverifiable metadata stays unknown instead of false (plain PNG, no metadata)', () => {
  const plain = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(plain, 0);
  plain.writeUInt32BE(50, 16);
  plain.writeUInt32BE(40, 20);
  const mod = analyzePhotoModification({ image: extractImageMetadata(plain) });
  assert.equal(mod.is_modified, false);
  assert.equal(mod.details.edited, null);
  assert.equal(mod.details.cropped, null);
  assert.equal(mod.details.modified, null);
  assert.equal(mod.details.processed, false);
});

test('PNG Software text chunk is read and editor software flags an edit', () => {
  const png = buildPngWithSoftware('GIMP 2.10');
  const img = extractImageMetadata(png);
  assert.equal(img.width, 100);
  assert.equal(img.height, 80);
  assert.equal(img.software, 'GIMP 2.10');
  const mod = analyzePhotoModification({ image: img });
  assert.equal(mod.is_modified, true);
  assert.equal(mod.details.edited, true);
  assert.equal(mod.details.software, 'GIMP 2.10');
});

test('file upload report carries original format, dimensions and modification time', () => {
  const plain = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(plain, 0);
  plain.writeUInt32BE(300, 16);
  plain.writeUInt32BE(200, 20);
  const mod = analyzePhotoModification({
    image: extractImageMetadata(plain),
    clientReport: {
      source: 'file_upload',
      processed: false,
      originalFormat: 'image/png',
      originalDimensions: '300x200',
      modifiedAt: '2026-12-21T09:00:00.000Z',
    },
  });
  assert.equal(mod.details.original_format, 'PNG');
  assert.equal(mod.details.final_format, 'PNG');
  assert.equal(mod.details.original_dimensions, '300x200');
  assert.equal(mod.details.final_dimensions, '300x200');
  assert.equal(mod.details.modified_at, '2026-12-21T09:00:00.000Z');
  assert.equal(mod.details.processed, false);
});

test('validation sanitizes modification reports on photos and evidence', () => {
  const submission = submissionSchema.safeParse({
    pollingUnitId: '00000000-0000-0000-0000-000000000001',
    totalRegisteredVoters: '100',
    totalAccreditedVoters: '80',
    totalInvalidVotes: '2',
    partyVotes: JSON.stringify([{ partyId: '00000000-0000-0000-0000-000000000002', votes: '78' }]),
    submittingAgentName: 'Ada Obi',
    submittingAgentPhone: '08012345678',
    captureLat: '5.49',
    captureLng: '7.02',
    capturedAt: new Date().toISOString(),
    photoTimestamps: JSON.stringify({
      resultSheetPhoto: {
        capturedAt: '2026-12-21T10:00:00.000Z',
        modification: {
          source: 'live_camera',
          processed: true,
          edited: false,
          operations: ['watermark_overlay', 'not_a_real_op'],
        },
      },
    }),
  });
  assert.equal(submission.success, true);
  assert.equal(submission.data.photoTimestamps.resultSheetPhoto.modification.processed, true);
  assert.deepEqual(submission.data.photoTimestamps.resultSheetPhoto.modification.operations, ['watermark_overlay']);

  const correction = correctionProposalSchema.safeParse({
    totalRegisteredVoters: '100',
    totalAccreditedVoters: '80',
    totalInvalidVotes: '2',
    partyVotes: [{ partyId: '00000000-0000-0000-0000-000000000002', votes: 78 }],
    reason: 'Entered the wrong figures for party B on the result sheet.',
    evidenceModification: JSON.stringify({ source: 'file_upload', cropped: true, bogus: 1 }),
  });
  assert.equal(correction.success, true);
  const parsed = parseModificationReport(correction.data.evidenceModification);
  assert.equal(parsed.source, 'file_upload');
  assert.equal(parsed.cropped, true);
  assert.equal(parsed.bogus, undefined);
});
