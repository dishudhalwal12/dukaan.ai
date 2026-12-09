/**
 * WhatsApp Location Pin Resolver
 * Parses locationMessage / liveLocationMessage and reverse-geocodes to a human-readable street address
 */
export const NOMINATIM_TIMEOUT_MS = 5000;

export async function resolveLocation(locMsg, { fetchImpl = globalThis.fetch, timeoutMs = NOMINATIM_TIMEOUT_MS } = {}) {
  if (!locMsg) return null;

  const lat = locMsg.degreesLatitude;
  const lng = locMsg.degreesLongitude;

  if (lat === undefined || lng === undefined) return null;

  const locName = locMsg.name || '';
  const locAddress = locMsg.address || '';
  const mapsUrl = `https://maps.google.com/?q=${lat},${lng}`;

  let readableAddress = locAddress;

  // If WhatsApp didn't include a street address string, reverse-geocode via OpenStreetMap Nominatim
  if (!readableAddress) {
    // Bounded Nominatim fetch: this runs inside the sequential
    // messages.upsert loop, so a hang here would freeze all processing.
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(
        `https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}&zoom=18&addressdetails=1`,
        {
          headers: {
            'User-Agent': 'DukanStoreWhatsAppBot/1.0',
            'Accept-Language': 'en'
          },
          signal: ctrl.signal,
        }
      );
      if (res.ok) {
        const data = await res.json();
        if (data.display_name) {
          readableAddress = data.display_name;
        }
      }
    } catch (e) {
      console.warn('[Location] Reverse geocoding fallback failed:', e.message);
    } finally {
      clearTimeout(timer);
    }
  }

  const finalAddress = readableAddress || `Coordinates (${lat.toFixed(4)}, ${lng.toFixed(4)})`;
  const fullDescription = locName ? `${locName}, ${finalAddress}` : finalAddress;

  return {
    latitude: lat,
    longitude: lng,
    name: locName,
    address: finalAddress,
    fullDescription,
    mapsUrl,
    displayText: `[📍 Location Pin Shared: ${fullDescription} | Maps: ${mapsUrl}]`
  };
}
