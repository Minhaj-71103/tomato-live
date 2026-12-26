/* global L */
const icon = (kind, letter) => L.divIcon({ className: '', html: `<div class="pin ${kind}">${letter}</div>`, iconSize: [30, 30], iconAnchor: [15, 15] });
const KINDS = { kitchen: 'K', home: 'H', rider: 'R' };

/** A map with up to one marker of each kind. set() adds or moves a marker; null removes it. */
export function makeMap(el, center, { onClick } = {}) {
  const map = L.map(el).setView([center.lat, center.lng], 14);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap contributors' }).addTo(map);
  const markers = {};
  if (onClick) map.on('click', (e) => onClick({ lat: e.latlng.lat, lng: e.latlng.wrap().lng }));
  // The element has no size until it is on the page.
  setTimeout(() => map.invalidateSize(), 0);
  return {
    set(kind, point) {
      if (!point || point.lat === null || point.lat === undefined) {
        markers[kind]?.remove();
        delete markers[kind];
        return;
      }
      if (markers[kind]) markers[kind].setLatLng([point.lat, point.lng]);
      else markers[kind] = L.marker([point.lat, point.lng], { icon: icon(kind, KINDS[kind]), title: kind, interactive: false }).addTo(map);
    },
    fit() {
      const points = Object.values(markers).map((m) => m.getLatLng());
      if (points.length) map.fitBounds(L.latLngBounds(points), { padding: [40, 40], maxZoom: 15 });
    },
    remove: () => map.remove(),
  };
}

/** Moves `metres` from one point toward another. Good enough inside one city. */
export function stepToward(from, to, metres) {
  const dy = (to.lat - from.lat) * 111_320;
  const dx = (to.lng - from.lng) * 111_320 * Math.cos((from.lat * Math.PI) / 180);
  const distance = Math.hypot(dx, dy);
  if (distance <= metres) return { lat: to.lat, lng: to.lng };
  const share = metres / distance;
  return { lat: from.lat + (to.lat - from.lat) * share, lng: from.lng + (to.lng - from.lng) * share };
}
