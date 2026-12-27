import fs from 'node:fs';
import path from 'node:path';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { Redis } from 'ioredis';
import swaggerUiDist from 'swagger-ui-dist';
import { ZodError } from 'zod';
import { loadConfig, type AppConfig } from './config.js';
import { createSqliteDb, type DbContext } from './infra/db.js';
import { LocalEventBus, RedisEventBus, type EventBus } from './infra/event-bus.js';
import { InMemoryGeoStore, RedisGeoStore, type GeoStore } from './infra/geo-store.js';
import { RedisDispatchQueue, SqliteDispatchQueue, type DispatchQueue } from './infra/queue.js';
import { SlidingWindowRateLimiter } from './infra/rate-limiter.js';
import { registerAuthRoutes } from './modules/auth/routes.js';
import { DispatchSweeper } from './modules/dispatch/sweeper.js';
import { DispatchWorker } from './modules/dispatch/worker.js';
import { registerEvalRoutes } from './modules/eval/routes.js';
import { registerOpsRoutes } from './modules/ops/routes.js';
import { registerOrderRoutes } from './modules/orders/routes.js';
import { OrderService } from './modules/orders/service.js';
import { registerPaymentRoutes } from './modules/payments/routes.js';
import { registerRiderRoutes } from './modules/riders/routes.js';
import { RiderService } from './modules/riders/service.js';
import { SupportAgent } from './modules/support/agent.js';
import { registerSupportRoutes } from './modules/support/routes.js';
import { SupportToolkit } from './modules/support/tools.js';
import { OPENAPI_SPEC } from './openapi/spec.js';
import type { AuthPayload } from './types/domain.js';
import { generateId, verifyToken } from './utils/auth.js';
import { AppError, buildErrorEnvelope, Errors } from './utils/errors.js';

declare module 'fastify' {
  interface FastifyInstance {
    authenticate: (req: FastifyRequest) => Promise<void>;
  }
  interface FastifyRequest {
    user?: AuthPayload;
  }
}

export interface TomatoApp {
  app: FastifyInstance;
  config: AppConfig;
  db: DbContext;
  geo: GeoStore;
  queue: DispatchQueue;
  eventBus: EventBus;
  orderService: OrderService;
  riderService: RiderService;
  worker: DispatchWorker;
  sweeper: DispatchSweeper;
  startWorkers(): void;
  closeAll(): Promise<void>;
}

const MIME_TYPES: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.png': 'image/png',
  '.html': 'text/html; charset=utf-8',
  '.map': 'application/json',
  '.svg': 'image/svg+xml'
};

export async function createApp(overrides: Partial<AppConfig> = {}): Promise<TomatoApp> {
  const config = loadConfig(overrides);

  const app = Fastify({
    logger:
      config.nodeEnv === 'test'
        ? false
        : {
            level: config.logLevel
          },
    genReqId: () => generateId('req')
  });

  await app.register(cors, { origin: true, credentials: true });
  await app.register(websocket);

  // Preserve exact raw bytes for HMAC webhook signature verification.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer' },
    (req, body, done) => {
      req.rawBody = body as Buffer;
      if (body.length === 0) {
        done(null, {});
        return;
      }
      try {
        done(null, JSON.parse(body.toString('utf8')));
      } catch {
        done(Errors.badRequest('INVALID_JSON', 'Request body contains invalid JSON'));
      }
    }
  );

  // Initialize infrastructure drivers.
  const db = createSqliteDb(config.sqlitePath);
  const redisClients: Redis[] = [];

  let geo: GeoStore;
  let queue: DispatchQueue;
  let eventBus: EventBus;

  if (config.redisUrl) {
    const mainRedis = new Redis(config.redisUrl, { maxRetriesPerRequest: 3 });
    const pubRedis = new Redis(config.redisUrl, { maxRetriesPerRequest: 3 });
    const subRedis = new Redis(config.redisUrl, { maxRetriesPerRequest: 3 });
    redisClients.push(mainRedis, pubRedis, subRedis);
    geo = new RedisGeoStore(mainRedis);
    queue = new RedisDispatchQueue(mainRedis);
    eventBus = new RedisEventBus(pubRedis, subRedis);
  } else {
    geo = new InMemoryGeoStore();
    queue = new SqliteDispatchQueue(db);
    eventBus = new LocalEventBus();
  }

  // Domain services & background workers.
  const orderService = new OrderService(db, geo, queue, eventBus, config);
  const riderService = new RiderService(db, geo, queue, eventBus, config);
  const worker = new DispatchWorker(db, geo, queue, eventBus, config);
  const sweeper = new DispatchSweeper(riderService, config);
  const toolkit = new SupportToolkit(db, geo, config);
  const supportAgent = new SupportAgent(toolkit, config);

  // Rate limiting (bonus feature).
  const rateLimiter = new SlidingWindowRateLimiter();
  app.addHook('onRequest', async (req, reply) => {
    if (!config.rateLimitEnabled) return;
    if (req.url === '/health' || req.url.startsWith('/docs') || req.url === '/openapi.json') {
      return;
    }
    const isLocationPing = req.method === 'POST' && /^\/api\/riders\/[^/]+\/location/.test(req.url);
    const limit = isLocationPing ? config.rateLimitLocationMaxRequests : config.rateLimitMaxRequests;
    const key = `${isLocationPing ? 'loc' : 'api'}:${req.ip}`;
    const result = rateLimiter.check(key, limit, config.rateLimitWindowMs);
    reply.header('X-RateLimit-Limit', String(result.limit));
    reply.header('X-RateLimit-Remaining', String(result.remaining));
    if (!result.allowed) {
      reply.header('Retry-After', String(result.retryAfterSeconds));
      throw Errors.rateLimited(result.retryAfterSeconds);
    }
  });

  // Consistent error envelope across all failure paths.
  app.setErrorHandler((err, req, reply) => {
    const requestId = req.id || generateId('req');
    if (err instanceof AppError) {
      return reply
        .code(err.statusCode)
        .send(buildErrorEnvelope(err.code, err.message, requestId, err.details));
    }
    if (err instanceof ZodError) {
      return reply.code(400).send(
        buildErrorEnvelope('VALIDATION_ERROR', 'Request validation failed', requestId, {
          issues: err.issues.map((i) => ({
            path: i.path.join('.'),
            message: i.message,
            code: i.code
          }))
        })
      );
    }
    const fastifyErr = err as { statusCode?: number; code?: string; message?: string };
    if (fastifyErr.statusCode && fastifyErr.statusCode >= 400 && fastifyErr.statusCode < 500) {
      return reply
        .code(fastifyErr.statusCode)
        .send(
          buildErrorEnvelope(
            fastifyErr.code ?? 'BAD_REQUEST',
            fastifyErr.message ?? 'Bad request',
            requestId
          )
        );
    }
    req.log?.error({ err }, 'Unhandled internal error');
    return reply
      .code(500)
      .send(buildErrorEnvelope('INTERNAL_ERROR', 'An unexpected server error occurred', requestId));
  });

  app.setNotFoundHandler((req, reply) => {
    return reply
      .code(404)
      .send(
        buildErrorEnvelope('NOT_FOUND', `Route ${req.method} ${req.url} not found`, req.id || generateId('req'))
      );
  });

  // JWT auth decorator.
  app.decorate('authenticate', async (req: FastifyRequest) => {
    const header = req.headers.authorization;
    if (!header || !header.startsWith('Bearer ')) {
      throw Errors.unauthorized('Missing or invalid Authorization Bearer token');
    }
    const token = header.slice(7).trim();
    if (!token) throw Errors.unauthorized('Empty Bearer token');
    req.user = verifyToken(token, config.jwtSecret);
  });

  // OpenAPI 3.1 JSON & offline Swagger UI at /docs.
  app.get('/openapi.json', async () => OPENAPI_SPEC);
  app.get('/docs/json', async () => OPENAPI_SPEC);

  const swaggerAssetDir = swaggerUiDist.getAbsoluteFSPath();
  const docsHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>Tomato Live API Docs</title>
  <link rel="stylesheet" href="/docs/swagger-ui.css" />
  <style>body { margin: 0; background: #fafafa; }</style>
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="/docs/swagger-ui-bundle.js"></script>
  <script src="/docs/swagger-ui-standalone-preset.js"></script>
  <script>
    window.onload = function() {
      SwaggerUIBundle({
        url: '/openapi.json',
        dom_id: '#swagger-ui',
        presets: [SwaggerUIBundle.presets.apis, SwaggerUIStandalonePreset],
        layout: 'StandaloneLayout',
        persistAuthorization: true
      });
    };
  </script>
</body>
</html>`;

  app.get('/docs', async (_req, reply) => {
    return reply.type('text/html; charset=utf-8').send(docsHtml);
  });

  app.get('/docs/', async (_req, reply) => {
    return reply.type('text/html; charset=utf-8').send(docsHtml);
  });

  app.get('/docs/:asset', async (req, reply) => {
    const { asset } = req.params as { asset: string };
    const safeName = path.basename(asset);
    const fullPath = path.join(swaggerAssetDir, safeName);
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      throw Errors.notFound('Asset', safeName);
    }
    const ext = path.extname(safeName);
    const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
    return reply.type(contentType).send(fs.readFileSync(fullPath));
  });

  // Register all API modules.
  registerOpsRoutes(app, { db, geo, queue, eventBus, config });
  registerAuthRoutes(app, { db, geo, config });
  registerEvalRoutes(app, { db, geo, config });
  registerOrderRoutes(app, { orderService, db, eventBus, config });
  registerRiderRoutes(app, { riderService, db, geo, config });
  registerPaymentRoutes(app, { db, eventBus, config });
  registerSupportRoutes(app, { agent: supportAgent, orderService, db });

  return {
    app,
    config,
    db,
    geo,
    queue,
    eventBus,
    orderService,
    riderService,
    worker,
    sweeper,
    startWorkers() {
      worker.start();
      sweeper.start();
    },
    async closeAll() {
      worker.stop();
      sweeper.stop();
      await app.close();
      await eventBus.close();
      await geo.close();
      for (const client of redisClients) {
        try {
          await client.quit();
        } catch {
          client.disconnect();
        }
      }
      db.close();
    }
  };
}
