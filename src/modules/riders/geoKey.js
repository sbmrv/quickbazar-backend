/**
 * Redis GEO key holding online riders for a city.
 * The city is normalised so "Mumbai", "mumbai " and "MUMBAI" share one index.
 * @param {string | undefined | null} city
 */
export function riderGeoKey(city) {
  return `riders:geo:${String(city ?? '').trim().toLowerCase()}`;
}
