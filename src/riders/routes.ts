import { Type } from 'typebox';
import type { App } from '../app.js';
import { requireRole, requireSelfRider } from '../auth/tokens.js';
import { pointAliases } from '../core/aliases.js';
import { pool } from '../core/db.js';
import { conflict, forbidden, notFound, requireId } from '../core/errors.js';
import { limitByActor } from '../core/rateLimit.js';
import { bearer, IdParams, PointSchema } from '../core/schemas.js';
import { acceptOffer, liveOffers, rejectOffer } from '../dispatch/service.js';
import { planRoute } from '../orders/eta.js';
import { activeOrdersOf, orderJson } from '../orders/view.js';
import { getLocation, recordPing } from './locations.js';

const OfferParams = Type.Object({ id: Type.String(), offerId: Type.String() });

export async function riderRoutes(app: App) {
  app.post(
    '/api/riders/:id/location',
    {
      onRequest: [requireSelfRider, limitByActor('location', 600)],
      preValidation: pointAliases,
      schema: {
        tags: ['Riders'],
        summary: 'Location ping, expected every 5 seconds',
        description: 'Goes straight to Redis and never touches Postgres. 60 seconds without a ping means offline.',
        security: bearer,
        params: IdParams,
        body: PointSchema,
      },
    },
    async (req) => {
      const at = Date.now();
      await recordPing(req.actor!.id, req.body, at);
      return { ok: true, online: true, recorded_at: new Date(at).toISOString() };
    },
  );

  app.get(
    '/api/riders/:id/offers',
    {
      onRequest: [requireSelfRider, limitByActor()],
      schema: { tags: ['Riders'], summary: 'Offers this rider can still accept', security: bearer, params: IdParams },
    },
    async (req) => ({ offers: await liveOffers(req.actor!.id) }),
  );

  app.post(
    '/api/riders/:id/offers/:offerId/accept',
    {
      onRequest: [requireSelfRider, limitByActor()],
      schema: {
        tags: ['Riders'],
        summary: 'Accept an offer within 30 seconds',
        description: 'A late accept gets 409 `OFFER_EXPIRED`, even if the next rider has not been asked yet.',
        security: bearer,
        params: OfferParams,
      },
    },
    async (req) => ({ ...(await orderJson(await acceptOffer(req.actor!, req.params.offerId))), offer_id: req.params.offerId }),
  );

  app.post(
    '/api/riders/:id/offers/:offerId/reject',
    {
      onRequest: [requireSelfRider, limitByActor()],
      schema: { tags: ['Riders'], summary: 'Pass on an offer; the next rider is asked at once', security: bearer, params: OfferParams },
    },
    async (req) => {
      await rejectOffer(req.actor!, req.params.offerId);
      return { ok: true };
    },
  );

  app.get(
    '/api/riders/:id',
    {
      onRequest: [requireRole('rider', 'admin'), limitByActor()],
      schema: { tags: ['Riders'], summary: 'Online state, capacity and last position', security: bearer, params: IdParams },
    },
    async (req) => {
      const id = requireId(req.params.id, 'Rider');
      if (req.actor!.role === 'rider' && req.actor!.id !== id) throw forbidden('A rider can only see themselves');
      const { rows } = await pool.query<{ capacity: number; load: number }>('SELECT capacity, load FROM riders WHERE id = $1', [id]);
      if (!rows[0]) throw notFound('Rider');
      const loc = await getLocation(id);
      return {
        id,
        online: loc?.online ?? false,
        ...rows[0],
        location: loc && { lat: loc.lat, lng: loc.lng },
        last_seen_at: loc?.updatedAt ?? null,
      };
    },
  );

  app.get(
    '/api/riders/:id/route',
    {
      onRequest: [requireSelfRider, limitByActor()],
      schema: {
        tags: ['Riders'],
        summary: 'Pickup and drop stops in driving order',
        description: 'With two batched orders this shows one trip: both pickups, then the nearer drop, then the farther one.',
        security: bearer,
        params: IdParams,
      },
    },
    async (req) => {
      const [loc, orders] = await Promise.all([getLocation(req.actor!.id), activeOrdersOf(req.actor!.id)]);
      if (!loc) throw conflict('NO_LOCATION', 'Send a location ping first');
      return { rider: { lat: loc.lat, lng: loc.lng }, stops: planRoute(loc, orders) };
    },
  );
}
