// Shared admin helpers for stored photos: readable edit/modification summary
// and server-backed JPEG/PNG downloads.
import { api } from '../../api/client';

const OPERATION_LABELS = {
  watermark_overlay: 'watermark overlay',
  jpeg_reencode: 'JPEG re-encode',
  resize: 'resize',
  crop: 'crop',
  editing_software: 'editing software',
  processing_software: 'processing software',
  exif_date_modified: 'modification timestamp differs',
};

export function operationLabel(op) {
  return OPERATION_LABELS[op] || String(op).replace(/_/g, ' ');
}

function parseDetails(photo) {
  const raw = photo?.modification_details;
  if (!raw) return null;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return typeof raw === 'object' ? raw : null;
}

// One-line description of the stored editing/modification record. Returns
// null when the photo has no record at all (older rows). Unknown values are
// never shown as confirmed "none detected".
export function modificationSummary(photo) {
  const details = parseDetails(photo);
  const isModified = photo?.is_modified;
  if (!details && isModified == null) return null;
  const d = details || {};
  const flags = [];
  if (d.edited === true) flags.push('edited');
  if (d.cropped === true) flags.push('cropped');
  if (d.modified === true) flags.push('modified');
  if (d.processed === true) flags.push('processed');
  let head;
  if (flags.length) head = `Edits: ${flags.join(', ')}`;
  else if (d.edited === false && d.cropped === false && d.modified === false) {
    head = 'Edits: none detected';
  } else {
    head = 'Edits: unknown';
  }
  const parts = [head];
  const ops = Array.isArray(d.operations) ? d.operations.filter(Boolean) : [];
  if (ops.length) parts.push(`operations: ${ops.map(operationLabel).join(', ')}`);
  if (d.software) parts.push(`software: ${d.software}`);
  return parts.join(' · ');
}

export function photoFileBase(reference, label) {
  const clean = String(label || 'photo')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `${reference || 'photo'}-${clean || 'photo'}`;
}

// Download the stored photo through the authenticated server endpoint. The
// server converts only when the stored format differs from the requested one.
export async function downloadPhoto({
  token,
  photoId,
  kind = 'submission',
  format = 'jpeg',
  filenameBase = 'photo',
}) {
  const fn = kind === 'evidence' ? api.downloadCorrectionPhoto : api.downloadPhoto;
  const { blob, filename } = await fn(token, photoId, format);
  const href = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = href;
  link.download = filename || `${filenameBase}.${format === 'png' ? 'png' : 'jpg'}`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(href), 2000);
}
