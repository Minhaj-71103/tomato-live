export interface Point {
  lat: number;
  lng: number;
}

const rad = (deg: number) => (deg * Math.PI) / 180;
const EARTH_M = 6_371_000;

export function distanceM(a: Point, b: Point): number {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Roads are longer than straight lines; 6 m/s is about 22 km/h, typical for city riders. */
const ROAD_FACTOR = 1.3;
const SPEED_MPS = 6;
export const travelSeconds = (a: Point, b: Point) => (distanceM(a, b) * ROAD_FACTOR) / SPEED_MPS;

/** A point at the given distance and bearing. Accurate enough at city scale. */
export function offsetPoint(p: Point, meters: number, bearingDeg: number): Point {
  const dLat = (meters * Math.cos(rad(bearingDeg))) / 111_320;
  const dLng = (meters * Math.sin(rad(bearingDeg))) / (111_320 * Math.max(0.05, Math.cos(rad(p.lat))));
  return { lat: p.lat + dLat, lng: p.lng + dLng };
}
