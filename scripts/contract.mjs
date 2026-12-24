// The ONLY file that holds guesses. The brief fixes the paths, the eval hooks, the
// webhook and {id,status,total}; everything below is left open by the brief, so it
// is kept here and aligned with the backend's CONTRACT.md.
export const contract = {
  orderBody: ({ restaurantId, dropoff, items }) => ({
    restaurant_id: restaurantId,
    items: items ?? [{ name: 'Margherita', price: 250, quantity: 2 }],
    drop: dropoff,
  }),
  statusBody: (status) => ({ status }),
  locationBody: ({ lat, lng }) => ({ lat, lng }),
  supportBody: ({ orderId, question }) => ({ order_id: orderId, question }),
  // Order JSON field naming the assigned rider, if it is exposed.
  riderIdOf: (order) => order?.rider_id ?? order?.riderId ?? order?.rider?.id ?? null,
  cancelled: 'CANCELLED',
};
