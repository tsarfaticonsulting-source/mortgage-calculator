// Google rating, review count and recent 5-star reviews, refreshed once a day.
// Uses the official Google Places API (New). Needs the Netlify environment variable
// GOOGLE_PLACES_API_KEY; GOOGLE_PLACE_ID is optional (looked up by name when missing).
// Without a key, or if Google fails, it returns { source: 'none' } and the page keeps
// the reviews written in index.html.

const SEARCH_TEXT = 'צרפתי ייעוץ משכנתאות ופיננסים קריית אונו';
const FIELDS = 'id,rating,userRatingCount,reviews,googleMapsUri';
const DAY = 86400;

const reply = (body, maxAge) => ({
  statusCode: 200,
  headers: {
    'Content-Type': 'application/json',
    'Cache-Control': 'public, max-age=3600',
    'Netlify-CDN-Cache-Control': `public, durable, s-maxage=${maxAge}, stale-while-revalidate=${DAY}`,
  },
  body: JSON.stringify(body),
});

// First name + initial of the last name: "Roi Gershon" -> "Roi G."
function shortName(full) {
  const parts = String(full || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '';
  return parts.length > 1 ? `${parts[0]} ${parts[parts.length - 1][0]}.` : parts[0];
}

const MAX_LEN = 180; // reviews are shown in full, never cut; longer ones are skipped
const reviewText = r => String(r.originalText?.text || r.text?.text || '').replace(/\s+/g, ' ').trim();

async function google(url, init, key) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(url, {
      ...init,
      signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key, ...(init.headers || {}) },
    });
    if (!res.ok) throw new Error('Places ' + res.status + ': ' + (await res.text()).slice(0, 200));
    return res.json();
  } finally { clearTimeout(timer); }
}

exports.handler = async () => {
  const key = process.env.GOOGLE_PLACES_API_KEY;
  if (!key) return reply({ source: 'none' }, 3600);

  try {
    let place;
    if (process.env.GOOGLE_PLACE_ID) {
      place = await google(`https://places.googleapis.com/v1/places/${encodeURIComponent(process.env.GOOGLE_PLACE_ID)}?languageCode=he`,
        { method: 'GET', headers: { 'X-Goog-FieldMask': FIELDS } }, key);
    } else {
      const found = await google('https://places.googleapis.com/v1/places:searchText',
        { method: 'POST', headers: { 'X-Goog-FieldMask': FIELDS.split(',').map(f => 'places.' + f).join(',') },
          body: JSON.stringify({ textQuery: SEARCH_TEXT, languageCode: 'he' }) }, key);
      place = found.places && found.places[0];
    }
    if (!place || typeof place.rating !== 'number') throw new Error('place not found');

    // Google's own order ("most relevant"), rating 4+, full text only
    const quotes = (place.reviews || [])
      .filter(r => r.rating >= 4 && reviewText(r) && reviewText(r).length <= MAX_LEN && shortName(r.authorAttribution?.displayName))
      .slice(0, 3)
      .map(r => ({ text: reviewText(r), name: shortName(r.authorAttribution?.displayName) }));

    return reply({
      source: 'google',
      rating: (Math.round(place.rating * 10) / 10).toFixed(1), // same rounding Google shows (4.85 -> 4.9)
      count: String(place.userRatingCount || ''),
      url: place.googleMapsUri || '',
      quotes,
    }, DAY);
  } catch (err) {
    console.error('get-reviews:', err.message);
    return reply({ source: 'none' }, 3600);
  }
};
