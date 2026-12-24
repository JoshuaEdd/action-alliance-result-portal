import { operationLabel } from '../utils/photoActions';

const fmt = (iso) => {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d.toLocaleString();
};

const parseJson = (raw) => {
  if (!raw) return null;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return typeof raw === 'object' ? raw : null;
};

const triState = (value) => (value === true ? 'Yes' : value === false ? 'No' : 'Unknown');

const formatDimensions = (dims) => {
  if (!dims) return null;
  const [w, h] = String(dims).split('x');
  return w && h ? `${w}×${h}` : String(dims);
};

const formatBytes = (n) => {
  const num = Number(n);
  if (!Number.isFinite(num) || num <= 0) return null;
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  return `${(num / (1024 * 1024)).toFixed(2)} MB`;
};

function addressParts(photo) {
  return [
    photo.location_street,
    photo.location_building,
    photo.location_district,
    photo.location_city,
    photo.location_region,
    photo.location_country,
  ].filter(Boolean);
}

function deviceSummary(raw) {
  const d = parseJson(raw);
  if (!d) return null;
  const parts = [];
  if (d.platform) parts.push(d.platform);
  if (d.screen) parts.push(`screen ${d.screen}`);
  if (d.viewport) parts.push(`viewport ${d.viewport}`);
  if (d.language) parts.push(d.language);
  if (d.touchPoints) parts.push(`${d.touchPoints} touch points`);
  if (d.userAgent) parts.push(d.userAgent);
  return parts.length ? parts.join(' · ') : null;
}

// Full stored metadata for one photo, shown to admins in the lightbox.
export default function PhotoMetaDetails({ photo, fallbackPlace, fallbackLat, fallbackLng }) {
  if (!photo) return null;
  const rows = [];

  const captured = fmt(photo.captured_at);
  if (captured) rows.push(['Captured', captured]);
  const uploaded = fmt(photo.uploaded_at);
  if (uploaded) rows.push(['Uploaded', uploaded]);

  const place = photo.capture_place || fallbackPlace;
  if (place) rows.push(['Capture place', place]);
  const parts = addressParts(photo);
  if (parts.length && parts.join(', ') !== place) rows.push(['Address parts', parts.join(', ')]);

  const lat = photo.capture_lat ?? fallbackLat;
  const lng = photo.capture_lng ?? fallbackLng;
  if (lat != null && lng != null) {
    rows.push([
      'Capture coordinates',
      `${lat}, ${lng}${photo.gps_accuracy != null ? ` (accuracy ±${Math.round(photo.gps_accuracy)}m)` : ''}`,
    ]);
  }

  if (photo.image_width && photo.image_height) {
    rows.push([
      'Image size',
      `${photo.image_width}×${photo.image_height}${photo.orientation ? ` · orientation ${photo.orientation}` : ''}`,
    ]);
  }
  const fileInfo = [photo.mime_type, formatBytes(photo.size_bytes)].filter(Boolean).join(' · ');
  if (fileInfo) rows.push(['File', fileInfo]);

  const camera = [photo.camera_make, photo.camera_model].filter(Boolean).join(' ');
  if (camera) rows.push(['Camera (EXIF)', camera]);
  const exifCaptured = fmt(photo.exif_captured_at);
  if (exifCaptured) rows.push(['EXIF captured', exifCaptured]);
  if (photo.exif_lat != null && photo.exif_lng != null) {
    rows.push(['EXIF coordinates', `${photo.exif_lat}, ${photo.exif_lng}`]);
  }

  const device = deviceSummary(photo.device_info);
  if (device) rows.push(['Device', device]);
  if (photo.metadata_source) rows.push(['Metadata source', photo.metadata_source]);

  const md = parseJson(photo.modification_details);
  if (md || photo.is_modified != null) {
    const d = md || {};
    rows.push(['Cropped', triState(d.cropped)]);
    rows.push(['Edited', triState(d.edited)]);
    rows.push(['Modified', triState(d.modified)]);
    rows.push(['Application processed', d.processed === true ? 'Yes' : 'No']);
    const ops = Array.isArray(d.operations) ? d.operations.filter(Boolean) : [];
    if (ops.length) rows.push(['Processing operations', ops.map(operationLabel).join(', ')]);
    const originalDims = formatDimensions(d.original_dimensions || d.exif_dimensions);
    const finalDims = formatDimensions(d.final_dimensions || d.actual_dimensions);
    if (originalDims) rows.push(['Original dimensions', originalDims]);
    if (finalDims) rows.push(['Final dimensions', finalDims]);
    if (d.original_format || d.final_format) {
      rows.push(['Formats', `original ${d.original_format || 'Unknown'} → final ${d.final_format || 'Unknown'}`]);
    }
    const stamps = [];
    if (d.modified_at) stamps.push(`modified ${fmt(d.modified_at) || d.modified_at}`);
    if (d.exif_modified_at && d.exif_modified_at !== d.modified_at) {
      stamps.push(`EXIF modified ${fmt(d.exif_modified_at) || d.exif_modified_at}`);
    }
    if (stamps.length) rows.push(['Modification timestamps', stamps.join(' · ')]);
    if (d.software) rows.push(['Software', d.software]);
  }

  if (!rows.length) return null;
  return (
    <div className="photo-meta-details" style={{ display: 'grid', gap: 2, marginTop: 6, fontSize: 12 }}>
      {rows.map(([label, value]) => (
        <div key={label}>
          <strong>{label}:</strong> {value}
        </div>
      ))}
    </div>
  );
}
