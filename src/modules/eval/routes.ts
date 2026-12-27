import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppConfig } from '../../config.js';
import type { DbContext } from '../../infra/db.js';
import type { GeoStore } from '../../infra/geo-store.js';
import { generateId, signToken } from '../../utils/auth.js';
import { Errors } from '../../utils/errors.js';
import { offsetLatLng } from '../../utils/geo.js';

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(200).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180)
    })
    .optional(),
  rider_capacity: z.number().int().min(1).max(20).default(2)
});

/**
 * Exact evaluation hook contract:
 * POST /api/eval/actors
 * Enabled via ENABLE_EVAL_HOOKS=true.
 */
export function registerEvalRoutes(
  app: FastifyInstance,
  deps: { db: DbContext; geo: GeoStore; config: AppConfig }
): void {
  const { db, geo, config } = deps;

  app.post('/api/eval/actors', async (req, reply) => {
    if (!config.enableEvalHooks) {
      throw Errors.notFound('Endpoint');
    }

    const body = evalActorsSchema.parse(req.body ?? {});
    const center = body.near ?? {
      lat: config.defaultCityLat,
      lng: config.defaultCityLng
    };
    const nowMs = Date.now();

    const riders: Array<{ id: string; token: string; capacity: number }> = [];
    const restaurants: Array<{ id: string; token: string }> = [];
    const customers: Array<{ id: string; token: string }> = [];

    for (let i = 0; i < body.riders; i++) {
      const id = generateId('rdr');
      // Place riders near the provided coordinate with small deterministic spread.
      const angle = (i * 2.39996) % (2 * Math.PI);
      const radiusM = 15 + (i % 8) * 10;
      const loc = offsetLatLng(center, Math.sin(angle) * radiusM, Math.cos(angle) * radiusM);

      db.createRider({
        id,
        name: `Eval Rider ${i + 1}`,
        capacity: body.rider_capacity,
        status: 'ONLINE',
        lat: loc.lat,
        lng: loc.lng,
        heading: 0,
        speed_mps: config.defaultRiderSpeedMps,
        last_seen_at: nowMs
      });

      await geo.upsertRiderLocation({
        rider_id: id,
        lat: loc.lat,
        lng: loc.lng,
        heading: 0,
        speed_mps: config.defaultRiderSpeedMps,
        last_seen_at: nowMs
      });

      const token = signToken(
        { sub: id, role: 'rider', name: `Eval Rider ${i + 1}` },
        config.jwtSecret,
        config.jwtExpiresIn
      );
      riders.push({ id, token, capacity: body.rider_capacity });
    }

    for (let i = 0; i < body.restaurants; i++) {
      const id = generateId('rst');
      const angle = (i * 1.9) % (2 * Math.PI);
      const radiusM = i === 0 ? 0 : 25 + (i % 6) * 20;
      const loc = offsetLatLng(center, Math.sin(angle) * radiusM, Math.cos(angle) * radiusM);

      db.createRestaurant({
        id,
        owner_id: id,
        name: `Eval Restaurant ${i + 1}`,
        lat: loc.lat,
        lng: loc.lng,
        avg_prep_seconds: 600
      });

      const token = signToken(
        { sub: id, role: 'restaurant', name: `Eval Restaurant ${i + 1}` },
        config.jwtSecret,
        config.jwtExpiresIn
      );
      restaurants.push({ id, token });
    }

    for (let i = 0; i < body.customers; i++) {
      const id = generateId('cst');
      const token = signToken(
        { sub: id, role: 'customer', name: `Eval Customer ${i + 1}` },
        config.jwtSecret,
        config.jwtExpiresIn
      );
      customers.push({ id, token });
    }

    return reply.code(201).send({ riders, restaurants, customers });
  });
}
