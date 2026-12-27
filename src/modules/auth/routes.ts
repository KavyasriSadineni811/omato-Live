import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppConfig } from '../../config.js';
import type { DbContext } from '../../infra/db.js';
import type { GeoStore } from '../../infra/geo-store.js';
import { generateId, hashPassword, signToken, verifyPassword } from '../../utils/auth.js';
import { Errors } from '../../utils/errors.js';

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6).max(128),
  name: z.string().min(1).max(120),
  role: z.enum(['customer', 'restaurant', 'rider', 'admin']).default('customer'),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  capacity: z.number().int().min(1).max(10).optional()
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1)
});

export function registerAuthRoutes(
  app: FastifyInstance,
  deps: { db: DbContext; geo: GeoStore; config: AppConfig }
): void {
  const { db, geo, config } = deps;

  app.post('/api/auth/register', async (req, reply) => {
    const body = registerSchema.parse(req.body);
    const existing = db.getUserByEmail(body.email);
    if (existing) {
      throw Errors.conflict('EMAIL_EXISTS', 'An account with this email already exists');
    }

    const userId =
      body.role === 'rider'
        ? generateId('rdr')
        : body.role === 'restaurant'
          ? generateId('rst')
          : body.role === 'admin'
            ? generateId('adm')
            : generateId('cst');

    const user = db.createUser({
      id: userId,
      email: body.email,
      password_hash: hashPassword(body.password),
      role: body.role,
      name: body.name
    });

    let restaurant_id: string | undefined;
    if (body.role === 'restaurant') {
      const rest = db.createRestaurant({
        id: userId,
        owner_id: userId,
        name: body.name,
        lat: body.lat ?? config.defaultCityLat,
        lng: body.lng ?? config.defaultCityLng,
        avg_prep_seconds: 600
      });
      restaurant_id = rest.id;
    } else if (body.role === 'rider') {
      const nowMs = Date.now();
      const hasCoords = body.lat !== undefined && body.lng !== undefined;
      db.createRider({
        id: userId,
        name: body.name,
        capacity: body.capacity ?? 2,
        status: hasCoords ? 'ONLINE' : 'OFFLINE',
        lat: body.lat ?? null,
        lng: body.lng ?? null,
        heading: null,
        speed_mps: null,
        last_seen_at: hasCoords ? nowMs : null
      });
      if (hasCoords) {
        await geo.upsertRiderLocation({
          rider_id: userId,
          lat: body.lat!,
          lng: body.lng!,
          heading: null,
          speed_mps: null,
          last_seen_at: nowMs
        });
      }
    }

    const token = signToken(
      { sub: user.id, role: user.role, name: user.name },
      config.jwtSecret,
      config.jwtExpiresIn
    );

    return reply.code(201).send({
      token,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        ...(restaurant_id ? { restaurant_id } : {})
      }
    });
  });

  app.post('/api/auth/login', async (req) => {
    const body = loginSchema.parse(req.body);
    const user = db.getUserByEmail(body.email);
    if (!user || !verifyPassword(body.password, user.password_hash)) {
      throw Errors.unauthorized('Invalid email or password');
    }

    const token = signToken(
      { sub: user.id, role: user.role, name: user.name },
      config.jwtSecret,
      config.jwtExpiresIn
    );

    return {
      token,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role
      }
    };
  });

  app.get('/api/auth/me', { preHandler: [app.authenticate] }, async (req) => {
    const user = db.getUserById(req.user!.sub);
    return {
      id: req.user!.sub,
      role: req.user!.role,
      name: user?.name ?? req.user!.name ?? req.user!.sub,
      email: user?.email ?? null
    };
  });

  app.get('/api/restaurants', async () => {
    return { restaurants: db.listRestaurants(100) };
  });
}
