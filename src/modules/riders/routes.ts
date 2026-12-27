import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppConfig } from '../../config.js';
import type { DbContext } from '../../infra/db.js';
import type { GeoStore } from '../../infra/geo-store.js';
import { Errors } from '../../utils/errors.js';
import type { RiderService } from './service.js';

const locationPingSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  heading: z.number().min(0).max(360).optional(),
  speed_mps: z.number().min(0).max(60).optional(),
  timestamp: z.number().optional()
});

const nearbyQuerySchema = z.object({
  lat: z.coerce.number().min(-90).max(90),
  lng: z.coerce.number().min(-180).max(180),
  radius_km: z.coerce.number().positive().max(50).default(5)
});

export function registerRiderRoutes(
  app: FastifyInstance,
  deps: {
    riderService: RiderService;
    db: DbContext;
    geo: GeoStore;
    config: AppConfig;
  }
): void {
  const { riderService, db, geo, config } = deps;

  app.get('/api/riders/nearby', { preHandler: [app.authenticate] }, async (req) => {
    if (req.user!.role !== 'admin' && req.user!.role !== 'restaurant') {
      throw Errors.forbidden('Admin or restaurant role required');
    }
    const query = nearbyQuerySchema.parse(req.query);
    const riders = await geo.findNearby(
      query.lat,
      query.lng,
      query.radius_km,
      config.riderSilenceMs,
      50
    );
    return {
      riders: riders.map((r) => {
        const record = db.getRiderById(r.rider_id);
        return {
          ...r,
          capacity: record?.capacity ?? null,
          active_orders: db.countRiderActiveOrders(r.rider_id)
        };
      })
    };
  });

  app.get('/api/riders/:id', { preHandler: [app.authenticate] }, async (req) => {
    const { id } = req.params as { id: string };
    if (req.user!.role !== 'admin' && !(req.user!.role === 'rider' && req.user!.sub === id)) {
      throw Errors.forbidden('Cannot access another rider profile');
    }
    const rider = db.getRiderById(id);
    if (!rider) throw Errors.notFound('Rider', id);
    const isStale =
      rider.last_seen_at === null || Date.now() - rider.last_seen_at > config.riderSilenceMs;
    return {
      id: rider.id,
      name: rider.name,
      capacity: rider.capacity,
      status: isStale ? 'OFFLINE' : rider.status,
      active_orders: db.countRiderActiveOrders(id),
      lat: rider.lat,
      lng: rider.lng,
      heading: rider.heading,
      speed_mps: rider.speed_mps,
      last_seen_at: rider.last_seen_at ? new Date(rider.last_seen_at).toISOString() : null
    };
  });

  app.post('/api/riders/:id/location', { preHandler: [app.authenticate] }, async (req) => {
    const { id } = req.params as { id: string };
    const body = locationPingSchema.parse(req.body);
    return riderService.recordLocationPing(id, req.user!, body);
  });

  /** Exact automated test hook contract: GET /api/riders/:id/offers */
  app.get('/api/riders/:id/offers', { preHandler: [app.authenticate] }, async (req) => {
    const { id } = req.params as { id: string };
    return riderService.listOffers(id, req.user!);
  });

  app.post(
    '/api/riders/:id/offers/:offerId/accept',
    { preHandler: [app.authenticate] },
    async (req) => {
      const { id, offerId } = req.params as { id: string; offerId: string };
      return riderService.acceptOffer(id, offerId, req.user!);
    }
  );

  app.post(
    '/api/riders/:id/offers/:offerId/reject',
    { preHandler: [app.authenticate] },
    async (req) => {
      const { id, offerId } = req.params as { id: string; offerId: string };
      return riderService.rejectOffer(id, offerId, req.user!);
    }
  );
}
