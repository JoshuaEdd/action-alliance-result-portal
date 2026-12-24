// Server-side reverse geocoding for capture points.
// Produces both the human-readable place (street / landmark / town) that
// admins see on uploaded photos, and its structured address parts (country,
// region, city, district/LGA, street, building). Nominatim is free but
// rate-limited, so we cache by rounded coordinates so identical captures
// don't re-hit the network.
//
// This runs at upload/submission time so the stored place is derived from the
// photo's GPS fix, never from a manually-entered string (the client cannot
// inject it). Geocoding failures return null and are never cached, so a
// later retry can still resolve the address.

const CACHE = new Map();

function roundKey(lat, lng) {
  // ~100 m resolution — nearby fixes from the same capture point collide.
  return `${lat.toFixed(3)},${lng.toFixed(3)}`;
}

const clean = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

export async function reverseGeocodeDetails(lat, lng) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const key = roundKey(lat, lng);
  if (CACHE.has(key)) return CACHE.get(key);

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    const res = await fetch(
      `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lng)}&zoom=18`,
      { headers: { 'User-Agent': 'action-alliance-result-portal/1.0' }, signal: controller.signal }
    );
    clearTimeout(timer);
    if (!res.ok) return null;
    const data = await res.json();
    const a = data.address || {};

    const street = clean(
      a.road || a.pedestrian || a.footway || a.street || a.cycleway || a.path || a.highway
    );
    const building = clean(a.house_number);
    const locality = clean(
      a.neighbourhood || a.suburb || a.residential || a.village || a.hamlet || a.town || a.city_district || a.city
    );
    const city = clean(a.city || a.town || a.village || a.hamlet);
    const lga = clean(a.county || a.state_district || a.municipality);
    const state = clean(a.state);
    const country = clean(a.country);

    let label = null;
    if (street) {
      label = locality || lga || state ? `${street}, ${locality || lga || state}` : street;
    } else {
      label = [city, lga, state, country].filter(Boolean).join(', ') || null;
      if (!label) label = [locality, lga, state].filter(Boolean).join(', ') || null;
    }
    const address = label ? label.slice(0, 140) : null;
    if (!address) return null;

    const details = {
      address,
      country: country ? country.slice(0, 100) : null,
      region: state ? state.slice(0, 100) : null,
      city: city ? city.slice(0, 100) : null,
      district: lga ? lga.slice(0, 100) : null,
      street: street ? street.slice(0, 120) : null,
      building: building ? building.slice(0, 40) : null,
    };
    CACHE.set(key, details);
    return details;
  } catch {
    return null;
  }
}

export async function reverseGeocodePlace(lat, lng) {
  const details = await reverseGeocodeDetails(lat, lng);
  return details?.address ?? null;
}
