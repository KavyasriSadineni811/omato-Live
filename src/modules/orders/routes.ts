import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppConfig } from '../../config.js';
import type { DbContext } from '../../infra/db.js';
import type { EventBus, TrackingEvent } from '../../infra/event-bus.js';
import { verifyToken } from '../../utils/auth.js';
import { Errors } from '../../utils/errors.js';
import type { OrderService } from './service.js';

const coordsSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180)
});

const itemSchema = z.object({
  name: z.string().min(1).max(120).default('Item'),
  quantity: z.number().int().positive().max(100).optional(),
  qty: z.number().int().positive().max(100).optional(),
  price: z.number().nonnegative().max(1_000_000)
});

const createOrderSchema = z.object({
  restaurant_id: z.string().min(1),
  items: z.array(itemSchema).max(100).optional(),
  total: z.number().positive().max(10_000_000).optional(),
  currency: z.string().min(3).max(6).optional(),
  pickup: coordsSchema.optional(),
  dropoff: coordsSchema.optional(),
  delivery_location: coordsSchema.optional(),
  notes: z.string().max(500).optional()
});

const updateStatusSchema = z.object({
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  reason: z.string().max(300).optional()
});

function formatSseMessage(event: TrackingEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

export function registerOrderRoutes(
  app: FastifyInstance,
  deps: {
    orderService: OrderService;
    db: DbContext;
    eventBus: EventBus;
    config: AppConfig;
  }
): void {
  const { orderService, db, eventBus, config } = deps;

  app.post('/api/orders', { preHandler: [app.authenticate] }, async (req, reply) => {
    const idempotencyKeyRaw = req.headers['idempotency-key'];
    const idempotencyKey = Array.isArray(idempotencyKeyRaw)
      ? idempotencyKeyRaw[0]?.trim()
      : idempotencyKeyRaw?.trim();

    if (!idempotencyKey) {
      throw Errors.badRequest(
        'IDEMPOTENCY_KEY_REQUIRED',
        'Idempotency-Key header is required when creating an order'
      );
    }

    const parsed = createOrderSchema.parse(req.body);
    const items = parsed.items?.map((item) => ({
      name: item.name,
      quantity: item.quantity ?? item.qty ?? 1,
      price: item.price
    }));

    const { order, replayed } = await orderService.createOrder(req.user!, idempotencyKey, {
      restaurant_id: parsed.restaurant_id,
      items,
      total: parsed.total,
      currency: parsed.currency,
      pickup: parsed.pickup,
      dropoff: parsed.dropoff ?? parsed.delivery_location,
      notes: parsed.notes
    });

    if (replayed) {
      reply.header('Idempotency-Replayed', 'true');
      return reply.code(200).send(order);
    }
    return reply.code(201).send(order);
  });

  app.get('/api/orders/:id', { preHandler: [app.authenticate] }, async (req) => {
    const { id } = req.params as { id: string };
    return orderService.getOrderForActor(id, req.user!);
  });

  app.post('/api/orders/:id/status', { preHandler: [app.authenticate] }, async (req) => {
    const { id } = req.params as { id: string };
    const body = updateStatusSchema.parse(req.body);
    return orderService.transitionStatus(id, req.user!, body.status, body.reason);
  });

  app.get('/api/orders/:id/events', { preHandler: [app.authenticate] }, async (req) => {
    const { id } = req.params as { id: string };
    await orderService.getOrderForActor(id, req.user!);
    return { order_id: id, events: db.getOrderEvents(id) };
  });

  app.get('/api/orders/:id/payment', { preHandler: [app.authenticate] }, async (req) => {
    const { id } = req.params as { id: string };
    const order = await orderService.getOrderForActor(id, req.user!);
    return {
      order_id: id,
      payment_status: order.payment_status,
      total: order.total,
      payments: db.getPaymentsByOrder(id)
    };
  });

  /**
   * M5: Server-Sent Events (SSE) live tracking stream.
   * Supports Authorization: Bearer <jwt> OR ?token=<jwt> for browser EventSource.
   */
  app.get('/api/orders/:id/track', async (req, reply) => {
    const { id } = req.params as { id: string };
    const query = req.query as { token?: string };

    const authHeader = req.headers.authorization;
    const rawToken =
      authHeader && authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : query.token?.trim();

    if (!rawToken) {
      throw Errors.unauthorized('Provide a Bearer token or ?token= query parameter');
    }

    const actor = verifyToken(rawToken, config.jwtSecret);
    const order = db.getOrderById(id);
    if (!order) throw Errors.notFound('Order', id);
    if (!orderService.canAccessOrder(order, actor)) {
      throw Errors.forbidden('You do not have permission to track this order');
    }

    const snapshot = await orderService.buildTrackingSnapshot(id);

    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });

    res.write(': connected\n\n');
    res.write(formatSseMessage(snapshot));

    const unsubscribe = eventBus.subscribe(id, (event) => {
      if (!res.writableEnded) {
        res.write(formatSseMessage(event));
      }
    });

    const heartbeat = setInterval(() => {
      if (!res.writableEnded) {
        res.write(`: heartbeat ${new Date().toISOString()}\n\n`);
      }
    }, 15_000);
    heartbeat.unref?.();

    const cleanup = () => {
      clearInterval(heartbeat);
      unsubscribe();
    };

    req.raw.on('close', cleanup);
    req.raw.on('error', cleanup);
  });

  /**
   * M5: WebSocket live tracking channel (mirrors SSE events).
   * Connect: ws://<host>/ws/orders/:id/track?token=<jwt>
   */
  app.get('/ws/orders/:id/track', { websocket: true }, async (socket, req) => {
    const { id } = req.params as { id: string };
    const query = req.query as { token?: string };
    const authHeader = req.headers.authorization;
    const rawToken =
      authHeader && authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : query.token?.trim();

    if (!rawToken) {
      socket.send(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'Token required' } }));
      socket.close(4001, 'Unauthorized');
      return;
    }

    let actor;
    try {
      actor = verifyToken(rawToken, config.jwtSecret);
    } catch {
      socket.send(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'Invalid token' } }));
      socket.close(4001, 'Unauthorized');
      return;
    }

    const order = db.getOrderById(id);
    if (!order) {
      socket.send(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Order not found' } }));
      socket.close(4004, 'Not found');
      return;
    }
    if (!orderService.canAccessOrder(order, actor)) {
      socket.send(JSON.stringify({ error: { code: 'FORBIDDEN', message: 'Access denied' } }));
      socket.close(4003, 'Forbidden');
      return;
    }

    const snapshot = await orderService.buildTrackingSnapshot(id);
    socket.send(JSON.stringify(snapshot));

    const unsubscribe = eventBus.subscribe(id, (event) => {
      if (socket.readyState === 1) {
        socket.send(JSON.stringify(event));
      }
    });

    const ping = setInterval(() => {
      if (socket.readyState === 1) {
        socket.send(JSON.stringify({ type: 'heartbeat', timestamp: new Date().toISOString() }));
      }
    }, 15_000);
    ping.unref?.();

    const cleanup = () => {
      clearInterval(ping);
      unsubscribe();
    };

    socket.on('close', cleanup);
    socket.on('error', cleanup);
  });
}
