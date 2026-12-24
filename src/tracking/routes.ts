import { Type } from 'typebox';
import type { App } from '../app.js';
import { requireTrackAuth } from '../auth/tokens.js';
import { limitByActor } from '../core/rateLimit.js';
import { channels } from '../core/redis.js';
import { bearer, IdParams } from '../core/schemas.js';
import { isFinal, type Status, STATUSES } from '../orders/model.js';
import { getOrderFor } from '../orders/service.js';
import { findOrder, liveState } from '../orders/view.js';
import { hub } from './hub.js';

const REFRESH_MS = 15_000;
const LINGER_MS = 60_000;

type EventType = 'snapshot' | 'status' | 'dispatch' | 'location' | 'eta';

export async function trackingRoutes(app: App) {
  const open = new Set<() => void>();
  app.addHook('preClose', async () => open.forEach((close) => close()));

  app.get(
    '/api/orders/:id/track',
    {
      onRequest: [requireTrackAuth, limitByActor()],
      schema: {
        tags: ['Tracking'],
        summary: 'Live order stream (Server-Sent Events)',
        description:
          'Events: `snapshot` on connect, then `status`, `dispatch`, `location` and, every 15 seconds, `eta`. Browsers may pass the token as `?token=`.',
        security: bearer,
        params: IdParams,
        querystring: Type.Object({ token: Type.Optional(Type.String()) }),
      },
    },
    async (req, reply) => {
      const { id } = await getOrderFor(req.params.id, req.actor!);

      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no', // tells reverse proxies not to hold events back
        'Access-Control-Allow-Origin': '*',
      });
      res.write('retry: 3000\n\n');

      let closed = false;
      let sentStatus: Status | undefined;
      let riderId: string | null = null;
      let leaveRider = () => {};
      let linger: NodeJS.Timeout | undefined;

      const send = async (type: EventType, status?: Status) => {
        const order = await findOrder(id);
        if (closed || !order) return;
        if (order.rider_id !== riderId) {
          leaveRider();
          riderId = order.rider_id;
          leaveRider = riderId ? await hub.subscribe(channels.rider(riderId), onRiderMessage) : () => {};
          if (closed) return leaveRider();
        }
        const live = await liveState(order);
        if (closed) return;
        // Two quick changes can both be read as the later one. Report each status by name, once, in order.
        const shown = status ?? order.status;
        if (type === 'status' && sentStatus && STATUSES.indexOf(shown) <= STATUSES.indexOf(sentStatus)) return;
        const event = type !== 'snapshot' && type !== 'status' && shown !== sentStatus ? 'status' : type;
        sentStatus = shown;
        const data = {
          type: event,
          order_id: id,
          status: shown,
          dispatch_status: live.dispatch_status,
          payment_status: order.payment_status,
          rider: order.rider_id
            ? { id: order.rider_id, lat: live.rider?.lat ?? null, lng: live.rider?.lng ?? null, updated_at: live.rider?.updatedAt ?? null, online: live.rider?.online ?? false }
            : null,
          eta_seconds: live.eta_seconds,
          eta_at: live.eta_at,
          at: new Date().toISOString(),
        };
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        if (isFinal(shown) && !linger) linger = setTimeout(close, LINGER_MS);
      };

      // Events go out one after another. Location updates that arrive while one is waiting are
      // merged into it, so a slow connection gets the newest position instead of a backlog.
      let chain = Promise.resolve();
      const queue = (type: EventType, status?: Status) =>
        (chain = chain.then(() => send(type, status)).catch((err: Error) => req.log.warn({ err }, 'track event skipped')));
      let locationQueued = false;
      const onRiderMessage = () => {
        if (locationQueued) return;
        locationQueued = true;
        chain = chain.then(() => void (locationQueued = false));
        void queue('location');
      };

      const close = () => {
        if (closed) return;
        closed = true;
        open.delete(close);
        clearInterval(timer);
        clearTimeout(linger);
        leaveOrder();
        leaveRider();
        res.end();
      };
      let leaveOrder = () => {};
      // Also re-reads the database, so a lost pub/sub message delays an update but never hides it.
      const timer = setInterval(() => void queue('eta'), REFRESH_MS);
      open.add(close);
      res.on('close', close);
      res.on('error', close);

      // Subscribe before the snapshot: a change in between then arrives twice rather than never.
      void hub
        .subscribe(channels.order(id), (m) => {
          if (m.type === 'status') void queue('status', m.status as Status);
          else void queue('dispatch');
        })
        .then((leave) => {
          if (closed) leave();
          else leaveOrder = leave;
        })
        .catch((err: Error) => req.log.warn({ err }, 'live updates unavailable, falling back to refresh'))
        .finally(() => queue('snapshot'));
    },
  );
}
