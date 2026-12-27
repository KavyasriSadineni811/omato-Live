import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../../config.js';
import type { DbContext } from '../../infra/db.js';
import type { EventBus } from '../../infra/event-bus.js';
import type { GeoStore } from '../../infra/geo-store.js';
import type { DispatchQueue } from '../../infra/queue.js';
import { Errors } from '../../utils/errors.js';
import { gridCellId } from '../../utils/geo.js';
import { classifyOrderDelay } from '../support/tools.js';

export function registerOpsRoutes(
  app: FastifyInstance,
  deps: {
    db: DbContext;
    geo: GeoStore;
    queue: DispatchQueue;
    eventBus: EventBus;
    config: AppConfig;
  }
): void {
  const { db, geo, queue, eventBus, config } = deps;

  app.get('/health', async () => {
    return {
      status: 'ok',
      service: 'tomato-live-backend',
      timestamp: new Date().toISOString(),
      drivers: {
        db: db.driver,
        geo: geo.driver,
        queue: queue.driver,
        event_bus: eventBus.driver
      },
      features: {
        eval_hooks: config.enableEvalHooks,
        batching: config.enableBatching,
        rate_limiting: config.rateLimitEnabled
      }
    };
  });

  app.get('/api/ops/metrics', { preHandler: [app.authenticate] }, async (req) => {
    if (req.user!.role !== 'admin') {
      throw Errors.forbidden('Admin role required');
    }
    const nowMs = Date.now();
    const cutoffMs = nowMs - config.riderSilenceMs;
    const activeOrders = db.listActiveOrders(500);
    const zoneMap = new Map<string, { waiting_orders: number; free_slots: number }>();

    for (const o of activeOrders) {
      if (o.status === 'READY' && !o.rider_id) {
        const cell = gridCellId(o.pickup_lat, o.pickup_lng);
        const z = zoneMap.get(cell) ?? { waiting_orders: 0, free_slots: 0 };
        z.waiting_orders += 1;
        zoneMap.set(cell, z);
      }
    }

    for (const r of db.listRiders()) {
      if (
        r.status === 'ONLINE' &&
        r.last_seen_at !== null &&
        r.last_seen_at >= cutoffMs &&
        r.lat !== null &&
        r.lng !== null
      ) {
        const cell = gridCellId(r.lat, r.lng);
        const z = zoneMap.get(cell) ?? { waiting_orders: 0, free_slots: 0 };
        z.free_slots += Math.max(0, r.capacity - db.countRiderActiveOrders(r.id));
        zoneMap.set(cell, z);
      }
    }

    const surgeZones = [...zoneMap.entries()].map(([cell, stats]) => {
      const ratio = stats.waiting_orders / Math.max(1, stats.free_slots);
      const multiplier =
        stats.waiting_orders <= 1 || ratio <= 0.75
          ? 1.0
          : Number(Math.min(2.5, 1 + (ratio - 0.75) * 0.5).toFixed(2));
      return { zone: cell, ...stats, surge_multiplier: multiplier };
    });

    return {
      timestamp: new Date(nowMs).toISOString(),
      orders_by_status: db.getOrderCountsByStatus(),
      online_riders: db.countOnlineRiders(cutoffMs),
      active_pending_offers: db.countActivePendingOffers(nowMs),
      dispatch_queue_depth: await queue.depth(),
      surge_zones: surgeZones
    };
  });

  app.get('/api/ops/delays', { preHandler: [app.authenticate] }, async (req) => {
    if (req.user!.role !== 'admin') {
      throw Errors.forbidden('Admin role required');
    }
    const nowMs = Date.now();
    const active = db.listActiveOrders(500);
    const items = active.map((order) => ({
      order_id: order.id,
      status: order.status,
      rider_id: order.rider_id,
      classification: classifyOrderDelay(order, db, config, nowMs)
    }));

    const summary: Record<string, number> = {};
    for (const item of items) {
      summary[item.classification.reason] = (summary[item.classification.reason] ?? 0) + 1;
    }

    return {
      summary,
      delayed: items.filter(
        (i) => i.classification.reason !== 'ON_TIME' && i.classification.reason !== 'DELIVERED'
      ),
      total_active: items.length
    };
  });
}
