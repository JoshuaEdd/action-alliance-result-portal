// Read-only image metadata extraction from uploaded bytes.
// Nothing here modifies the image bytes. Unavailable fields stay null; we
// never guess values. Supports JPEG (dimensions + EXIF), PNG and WebP
// (dimensions only). EXIF is read from the original upload, so evidence photos
// uploaded straight from a phone gallery keep their camera data. Photos
// produced by the browser canvas capture path have no EXIF because the canvas
// export strips it — their EXIF fields stay null.

function parseJpegDimensions(buf) {
  let offset = 2;
  const len = buf.length;
  while (offset + 4 <= len) {
    if (buf[offset] !== 0xff) break;
    while (offset < len && buf[offset] === 0xff) offset++;
    if (offset >= len) break;
    const marker = buf[offset++];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9 || marker === 0xda) break;
    if (offset + 2 > len) break;
    const segLen = buf.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > len) break;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && offset + 7 <= len) {
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      return { width: width || null, height: height || null };
    }
    offset += segLen;
  }
  return { width: null, height: null };
}

function parsePngDimensions(buf) {
  if (buf.length < 24) return { width: null, height: null };
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

// PNG text chunks sometimes carry the software that wrote the file
// (tEXt/iTXt keyword "Software"). Read only that one value.
function parsePngSoftware(buf) {
  let offset = 8;
  const len = buf.length;
  while (offset + 12 <= len) {
    const chunkLen = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkLen;
    if (chunkLen < 0 || dataEnd + 4 > len) break;
    if (type === 'tEXt' || type === 'iTXt') {
      const data = buf.toString('utf8', dataStart, dataEnd);
      const sep = data.indexOf('\0');
      if (sep > 0) {
        const keyword = data.slice(0, sep).toLowerCase();
        if (keyword === 'software') {
          const rest = data.slice(sep + 1);
          const value = type === 'tEXt' ? rest : rest.replace(/^[\s\S]*?\0[\s\S]*?\0/, '');
          const clean = value.replace(/\0+$/g, '').trim();
          if (clean) return clean.slice(0, 120);
        }
      }
    }
    if (type === 'IEND') break;
    offset = dataEnd + 4;
  }
  return null;
}

function parseWebpDimensions(buf) {
  if (buf.length < 30) return { width: null, height: null };
  const chunk = buf.toString('ascii', 12, 16);
  if (chunk === 'VP8X') {
    const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
    const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
    return { width, height };
  }
  if (chunk === 'VP8 ') {
    // Lossy frame header: dimensions are 14-bit values at bytes 26..29.
    if (buf.length < 30) return { width: null, height: null };
    return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === 'VP8L') {
    if (buf.length < 25) return { width: null, height: null };
    const bits = buf.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  return { width: null, height: null };
}

function parseExif(buf) {
  // Find APP1 "Exif\0\0" segment in a JPEG.
  let offset = 2;
  const len = buf.length;
  while (offset + 4 <= len) {
    if (buf[offset] !== 0xff) break;
    while (offset < len && buf[offset] === 0xff) offset++;
    if (offset >= len) break;
    const marker = buf[offset++];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9 || marker === 0xda) break;
    if (offset + 2 > len) break;
    const segLen = buf.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > len) break;
    if (marker === 0xe1) {
      const start = offset + 2;
      if (
        segLen > 8 &&
        buf.toString('ascii', start, start + 4) === 'Exif' &&
        buf[start + 4] === 0 &&
        buf[start + 5] === 0
      ) {
        const tiff = start + 6;
        try {
          return readTiff(buf, tiff, offset + segLen);
        } catch {
          return null;
        }
      }
    }
    offset += segLen;
  }
  return null;
}

function readTiff(buf, tiff, segEnd) {
  const order = buf.toString('ascii', tiff, tiff + 2);
  if (order !== 'II' && order !== 'MM') return null;
  const le = order === 'II';
  const u16 = (o) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
  const u32 = (o) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
  const inBounds = (o, n) => o >= tiff && o + n <= segEnd && o + n <= buf.length;

  if (!inBounds(tiff + 4, 4)) return null;
  if (u16(tiff + 2) !== 42) return null;
  const ifd0 = tiff + u32(tiff + 4);
  if (!inBounds(ifd0, 2)) return null;

  const readAscii = (entry, count) => {
    let valOff = entry + 8;
    if (count > 4) {
      if (!inBounds(entry + 8, 4)) return null;
      valOff = tiff + u32(entry + 8);
    }
    if (!inBounds(valOff, count)) return null;
    const s = buf.toString('utf8', valOff, valOff + count).replace(/\0+$/, '').trim();
    return s || null;
  };

  const readRationals = (entry, count) => {
    if (!inBounds(entry + 8, 4)) return null;
    const valOff = tiff + u32(entry + 8);
    if (!inBounds(valOff, count * 8)) return null;
    const out = [];
    for (let i = 0; i < count; i++) {
      const num = u32(valOff + i * 8);
      const den = u32(valOff + i * 8 + 4);
      if (!den) return null;
      out.push(num / den);
    }
    return out;
  };

  const readEntries = (ifdOff) => {
    const map = new Map();
    if (!inBounds(ifdOff, 2)) return map;
    const count = u16(ifdOff);
    const max = Math.min(count, 512);
    for (let i = 0; i < max; i++) {
      const entry = ifdOff + 2 + i * 12;
      if (!inBounds(entry, 12)) break;
      map.set(u16(entry), {
        entry,
        type: u16(entry + 2),
        count: u32(entry + 4),
      });
    }
    return map;
  };

  const parseExifDate = (rawDate) => {
    if (!rawDate) return null;
    const m = rawDate.match(/^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
    if (!m) return null;
    const d = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`);
    return Number.isNaN(d.getTime()) ? null : d;
  };

  const ifd0Entries = readEntries(ifd0);
  const out = {
    camera_make: null,
    camera_model: null,
    orientation: null,
    software: null,
    exif_captured_at: null,
    exif_modified_at: null,
    exif_pixel_width: null,
    exif_pixel_height: null,
    exif_lat: null,
    exif_lng: null,
  };

  const getAscii = (map, tag) => {
    const e = map.get(tag);
    return e ? readAscii(e.entry, e.count) : null;
  };

  // Unsigned integer value (LONG or SHORT) stored inline in the entry.
  const getUint = (map, tag) => {
    const e = map.get(tag);
    if (!e || !inBounds(e.entry + 8, 4)) return null;
    if (e.type === 4 || e.type === 9) return u32(e.entry + 8) || null;
    if (e.type === 3) return u16(e.entry + 8) || null;
    return null;
  };

  out.camera_make = getAscii(ifd0Entries, 0x010f);
  out.camera_model = getAscii(ifd0Entries, 0x0110);
  out.software = getAscii(ifd0Entries, 0x0131);
  // IFD0 DateTime (0x0132) is the file's modification time; it differs from
  // DateTimeOriginal after an editor re-saves the file.
  out.exif_modified_at = parseExifDate(getAscii(ifd0Entries, 0x0132));
  out.exif_captured_at = parseExifDate(getAscii(ifd0Entries, 0x0132));
  out.exif_pixel_width = getUint(ifd0Entries, 0x0100);
  out.exif_pixel_height = getUint(ifd0Entries, 0x0101);

  const orient = ifd0Entries.get(0x0112);
  if (orient && orient.type === 3 && inBounds(orient.entry + 8, 2)) {
    const v = u16(orient.entry + 8);
    if (v >= 1 && v <= 8) out.orientation = v;
  }

  // Exif sub-IFD: original capture date/time and original pixel dimensions.
  const exifPtr = ifd0Entries.get(0x8769);
  if (exifPtr && inBounds(exifPtr.entry + 8, 4)) {
    const exifIfd = tiff + u32(exifPtr.entry + 8);
    const exifEntries = readEntries(exifIfd);
    const original = parseExifDate(getAscii(exifEntries, 0x9003) || getAscii(exifEntries, 0x9004));
    if (original) out.exif_captured_at = original;
    out.exif_pixel_width = getUint(exifEntries, 0xa002) || out.exif_pixel_width;
    out.exif_pixel_height = getUint(exifEntries, 0xa003) || out.exif_pixel_height;
  }

  // GPS sub-IFD: embedded coordinates.
  const gpsPtr = ifd0Entries.get(0x8825);
  if (gpsPtr && inBounds(gpsPtr.entry + 8, 4)) {
    const gpsIfd = tiff + u32(gpsPtr.entry + 8);
    const gpsEntries = readEntries(gpsIfd);
    const latRef = (getAscii(gpsEntries, 1) || '').toUpperCase();
    const lonRef = (getAscii(gpsEntries, 3) || '').toUpperCase();
    const latEntry = gpsEntries.get(2);
    const lonEntry = gpsEntries.get(4);
    const latParts = latEntry && latEntry.type === 5 ? readRationals(latEntry.entry, 3) : null;
    const lonParts = lonEntry && lonEntry.type === 5 ? readRationals(lonEntry.entry, 3) : null;
    if (latParts && lonParts) {
      const lat = latParts[0] + latParts[1] / 60 + latParts[2] / 3600;
      const lng = lonParts[0] + lonParts[1] / 60 + lonParts[2] / 3600;
      if (lat >= 0 && lat <= 90 && lng >= 0 && lng <= 180) {
        out.exif_lat = latRef === 'S' ? -lat : lat;
        out.exif_lng = lonRef === 'W' ? -lng : lng;
      }
    }
  }

  return out;
}

export function extractImageMetadata(buffer) {
  const result = {
    width: null,
    height: null,
    format: null,
    orientation: null,
    camera_make: null,
    camera_model: null,
    software: null,
    exif_captured_at: null,
    exif_modified_at: null,
    exif_pixel_width: null,
    exif_pixel_height: null,
    exif_lat: null,
    exif_lng: null,
  };
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return result;

  try {
    if (buffer[0] === 0xff && buffer[1] === 0xd8) {
      const { width, height } = parseJpegDimensions(buffer);
      result.width = width;
      result.height = height;
      result.format = 'jpeg';
      const exif = parseExif(buffer);
      if (exif) Object.assign(result, exif);
    } else if (
      buffer[0] === 0x89 &&
      buffer.toString('ascii', 1, 4) === 'PNG'
    ) {
      const { width, height } = parsePngDimensions(buffer);
      result.width = width;
      result.height = height;
      result.format = 'png';
      result.software = parsePngSoftware(buffer);
    } else if (
      buffer.toString('ascii', 0, 4) === 'RIFF' &&
      buffer.toString('ascii', 8, 12) === 'WEBP'
    ) {
      const { width, height } = parseWebpDimensions(buffer);
      result.width = width;
      result.height = height;
      result.format = 'webp';
    }
  } catch {
    // Malformed metadata must never break upload.
  }
  return result;
}

// Build a readable source label. Values reflect where the stored metadata
// actually came from; no value is invented here.
export function metadataSource({ clientMeta, exif }) {
  const parts = [];
  if (clientMeta) parts.push('browser_api');
  if (exif && (exif.camera_make || exif.camera_model || exif.orientation || exif.software || exif.exif_captured_at || exif.exif_lat != null)) {
    parts.push('exif');
  }
  parts.push('server_processing');
  return parts.join(',');
}

// ── Editing / modification detection ────────────────────────────────
// What the server can honestly say from the uploaded bytes, plus what the
// capture client reports about its own processing (e.g. the live-camera
// watermark overlay). Nothing is inferred beyond these signals.
const EDITOR_SOFTWARE =
  /photoshop|lightroom|gimp|snapseed|picsart|canva|pixlr|affinity|paint\.net|corel|photopea|meitu|vsco|facetune|inpaint|acorn|krita|microsoft photo|ms paint|paint 3d|imagemagick|graphicsmagick|ffmpeg|opencv|pillow|image editor/i;
const PROCESSOR_SOFTWARE =
  /whatsapp|telegram|facebook|messenger|signal|screenshot|snipping|screen capture/i;

const MOD_SOURCES = new Set(['live_camera', 'file_upload', 'unknown']);
const MOD_OPERATIONS = new Set([
  'watermark_overlay',
  'jpeg_reencode',
  'resize',
  'crop',
  'editing_software',
  'processing_software',
  'exif_date_modified',
]);

// Sanitize client-supplied capture/modification claims. Descriptive only:
// booleans, a source label and a short list of known operation names.
export function sanitizeModificationReport(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  if (typeof raw.source === 'string' && MOD_SOURCES.has(raw.source)) out.source = raw.source;
  for (const key of ['processed', 'cropped', 'edited', 'modified']) {
    if (typeof raw[key] === 'boolean') out[key] = raw[key];
  }
  if (typeof raw.originalFormat === 'string' && raw.originalFormat.trim()) {
    out.originalFormat = raw.originalFormat.trim().slice(0, 40);
  }
  if (typeof raw.originalDimensions === 'string' && /^\d{1,5}x\d{1,5}$/.test(raw.originalDimensions)) {
    out.originalDimensions = raw.originalDimensions;
  }
  if (typeof raw.modifiedAt === 'string' && !Number.isNaN(Date.parse(raw.modifiedAt))) {
    out.modifiedAt = new Date(raw.modifiedAt).toISOString();
  }
  if (Array.isArray(raw.operations)) {
    out.operations = [
      ...new Set(raw.operations.filter((op) => typeof op === 'string' && MOD_OPERATIONS.has(op))),
    ].slice(0, 10);
  }
  return Object.keys(out).length ? out : null;
}

// Combine the server's byte analysis with the client report into the stored
// modification record. is_modified covers editing / cropping / modification
// of the image; "processed" records the capture pipeline (watermark, JPEG
// re-encode, resize) separately so app processing is not mistaken for tampering.
export function analyzePhotoModification({ image, clientReport } = {}) {
  const img = image || {};
  const report = sanitizeModificationReport(clientReport);
  const reasons = [];
  const operations = new Set();
  // Tri-state flags: true = yes, false = no, null = unknown. Unknown is kept
  // as null so the admin UI never shows unverified information as confirmed.
  let edited = null;
  let cropped = null;
  let modified = null;
  let processed = false;

  if (report) {
    if (typeof report.processed === 'boolean') processed = report.processed;
    if (typeof report.cropped === 'boolean') cropped = report.cropped;
    if (typeof report.edited === 'boolean') edited = report.edited;
    if (typeof report.modified === 'boolean') modified = report.modified;
    if (report.processed === true) {
      reasons.push('client_reported_processing');
    }
    if (report.cropped === true) {
      cropped = true;
      modified = true;
      edited = true;
      reasons.push('client_reported_crop');
    }
    if (report.edited === true) {
      edited = true;
      modified = true;
      reasons.push('client_reported_edit');
    }
    if (report.modified === true) {
      modified = true;
      reasons.push('client_reported_modification');
    }
    for (const op of report.operations || []) operations.add(op);
  }

  const software =
    typeof img.software === 'string' && img.software.trim()
      ? img.software.trim().slice(0, 120)
      : null;
  if (software) {
    modified = true;
    if (EDITOR_SOFTWARE.test(software)) {
      edited = true;
      operations.add('editing_software');
      reasons.push(`editing_software: ${software}`);
    } else if (PROCESSOR_SOFTWARE.test(software)) {
      processed = true;
      operations.add('processing_software');
      reasons.push(`processing_software: ${software}`);
    } else {
      reasons.push(`software_tag: ${software}`);
    }
  }

  if (img.exif_modified_at && img.exif_captured_at) {
    const diff = Math.abs(
      new Date(img.exif_modified_at).getTime() - new Date(img.exif_captured_at).getTime()
    );
    if (diff > 2000) {
      edited = true;
      modified = true;
      operations.add('exif_date_modified');
      reasons.push('exif_modification_time_differs_from_capture_time');
    }
  }

  if (
    Number.isFinite(img.exif_pixel_width) &&
    Number.isFinite(img.exif_pixel_height) &&
    img.exif_pixel_width > 0 &&
    img.exif_pixel_height > 0 &&
    Number.isFinite(img.width) &&
    Number.isFinite(img.height) &&
    img.width > 0 &&
    img.height > 0 &&
    (img.exif_pixel_width !== img.width || img.exif_pixel_height !== img.height)
  ) {
    modified = true;
    const exifRatio = img.exif_pixel_width / img.exif_pixel_height;
    const actualRatio = img.width / img.height;
    if (Math.abs(exifRatio - actualRatio) / exifRatio > 0.02) {
      cropped = true;
      edited = true;
      operations.add('crop');
      reasons.push('exif_dimensions_aspect_differs_from_image');
    } else {
      processed = true;
      operations.add('resize');
      reasons.push('exif_dimensions_differ_from_image');
    }
  }

  const exifDims =
    img.exif_pixel_width && img.exif_pixel_height
      ? `${img.exif_pixel_width}x${img.exif_pixel_height}`
      : null;
  const finalDims = img.width && img.height ? `${img.width}x${img.height}` : null;
  const exifPresent = !!(
    img.camera_make ||
    img.camera_model ||
    img.software ||
    img.orientation ||
    img.exif_captured_at ||
    img.exif_lat != null ||
    exifDims
  );
  const hasDimComparison = !!(exifDims && finalDims);

  // Only conclude "no" when there is positive evidence; otherwise the flag
  // stays null (unknown).
  if (exifPresent && edited === null && !software) edited = false;
  if (hasDimComparison && cropped === null) cropped = false;
  if (hasDimComparison && modified === null && !software) modified = false;

  const finalFormat = img.format ? String(img.format).toUpperCase() : null;
  let originalFormat = null;
  if (report?.originalFormat) {
    const f = report.originalFormat.toLowerCase();
    if (f.includes('jpeg') || f.includes('jpg')) originalFormat = 'JPEG';
    else if (f.includes('png')) originalFormat = 'PNG';
    else if (f.includes('webp')) originalFormat = 'WEBP';
    else originalFormat = report.originalFormat.toUpperCase().slice(0, 20);
  } else if (report?.source === 'file_upload' && finalFormat) {
    // Evidence files are uploaded as selected, so the stored format is the
    // original format when the client did not report one.
    originalFormat = finalFormat;
  }
  const originalDims = exifDims || report?.originalDimensions || null;
  const exifModifiedAt = img.exif_modified_at
    ? new Date(img.exif_modified_at).toISOString()
    : null;

  return {
    is_modified: edited === true || cropped === true || modified === true,
    details: {
      edited,
      cropped,
      modified,
      processed,
      operations: [...operations],
      software,
      reasons,
      source: report?.source ?? null,
      original_dimensions: originalDims,
      final_dimensions: finalDims,
      original_format: originalFormat,
      final_format: finalFormat,
      modified_at: report?.modifiedAt || exifModifiedAt,
      exif_dimensions: exifDims,
      actual_dimensions: finalDims,
      exif_captured_at: img.exif_captured_at ? new Date(img.exif_captured_at).toISOString() : null,
      exif_modified_at: exifModifiedAt,
      exif_present: exifPresent,
    },
  };
}
