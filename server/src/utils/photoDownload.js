// Server-side photograph downloads as JPEG or PNG.
// Stored bytes are the source of truth; the stored image is never modified.
// When the stored format already matches the requested format the original
// bytes are returned unchanged (no re-encode). Otherwise sharp converts the
// image, applying EXIF orientation and flattening transparency for JPEG.
import sharp from 'sharp';

export const DOWNLOAD_FORMATS = new Set(['jpeg', 'png']);

const MIME_FOR_FORMAT = { jpeg: 'image/jpeg', png: 'image/png' };
const MAX_INPUT_PIXELS = 50_000_000;

export function normaliseDownloadFormat(raw) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toLowerCase();
  if (value === 'jpeg' || value === 'jpg') return 'jpeg';
  if (value === 'png') return 'png';
  return null;
}

export function mimeForFormat(format) {
  return MIME_FOR_FORMAT[format] || null;
}

// Convert image bytes to the requested format. Orientation is normalised from
// EXIF, and PNG transparency is flattened onto white for JPEG output.
export async function convertForDownload(source, targetFormat) {
  const input = sharp(source, {
    failOn: 'error',
    limitInputPixels: MAX_INPUT_PIXELS,
    sequentialRead: true,
  }).rotate();
  if (targetFormat === 'png') {
    return input.png({ compressionLevel: 6 }).toBuffer();
  }
  return input.flatten({ background: '#ffffff' }).jpeg({ quality: 90 }).toBuffer();
}

// Bounded in-memory cache of converted images, keyed by photo + format.
// Stored photos are immutable, so a converted version can be reused safely.
const MAX_CACHE_BYTES = 64 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 64;
const cache = new Map();
let cacheBytes = 0;

export function downloadCacheKey({ table, id, format, sourceLength }) {
  return `${table}:${id}:${format}:${sourceLength}`;
}

export function getCachedDownload(key) {
  if (!cache.has(key)) return null;
  const value = cache.get(key);
  cache.delete(key);
  cache.set(key, value);
  return value;
}

export function cacheDownload(key, buffer) {
  if (!buffer || buffer.length > MAX_CACHE_BYTES / 4) return;
  if (cache.has(key)) {
    cacheBytes -= cache.get(key).length;
    cache.delete(key);
  }
  while (cache.size && (cacheBytes + buffer.length > MAX_CACHE_BYTES || cache.size >= MAX_CACHE_ENTRIES)) {
    const oldestKey = cache.keys().next().value;
    cacheBytes -= cache.get(oldestKey).length;
    cache.delete(oldestKey);
  }
  cache.set(key, buffer);
  cacheBytes += buffer.length;
}

export function clearDownloadCache() {
  cache.clear();
  cacheBytes = 0;
}

const safeToken = (value) =>
  String(value ?? '')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);

// Meaningful filename: submission reference, photo type and capture date.
export function downloadFilename({ reference, photoType, capturedAt, format }) {
  const ext = format === 'png' ? 'png' : 'jpg';
  const date = capturedAt ? new Date(capturedAt) : null;
  const datePart =
    date && !Number.isNaN(date.getTime()) ? date.toISOString().slice(0, 10) : '';
  const base = [
    safeToken(reference) || 'photo',
    safeToken(photoType) || 'photo',
    datePart,
  ]
    .filter(Boolean)
    .join('-');
  return `${base}.${ext}`;
}
