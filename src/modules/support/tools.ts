import type { AppConfig } from '../../config.js';
import type { DbContext } from '../../infra/db.js';
import type { GeoStore } from '../../infra/geo-store.js';
import type { DelayClassification, OrderRecord } from '../../types/domain.js';
import { calculateEta } from '../../utils/geo.js';

export interface ToolCallTrace {
  tool: string;
  arguments: Record<string, unknown>;
  result: Record<string, unknown>;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export const SUPPORT_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: 'get_order_status',
    description: 'Fetch the real, authoritative status, payment state, rider assignment, and timestamps for an order.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string', description: 'The order ID (e.g. ord_...)' } },
      required: ['order_id']
    }
  },
  {
    name: 'get_order_timeline',
    description: 'Fetch the chronological status transition audit events for an order.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string', description: 'The order ID' } },
      required: ['order_id']
    }
  },
  {
    name: 'get_rider_tracking',
    description: 'Fetch live rider GPS coordinates, online/stale status, distance to target, and computed ETA for an order.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string', description: 'The order ID' } },
      required: ['order_id']
    }
  },
  {
    name: 'classify_delay_reason',
    description: 'Classify whether an order is delayed and return the structured root-cause reason, severity, evidence, and ops queue.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string', description: 'The order ID' } },
      required: ['order_id']
    }
  }
];

export function minutesBetween(fromIso: string | null, toMs: number): number {
  if (!fromIso) return 0;
  const parsed = Date.parse(fromIso);
  if (!Number.isFinite(parsed)) return 0;
  return Number(Math.max(0, (toMs - parsed) / 60_000).toFixed(1));
}

export class SupportToolkit {
  constructor(
    private readonly db: DbContext,
    private readonly geo: GeoStore,
    private readonly config: AppConfig
  ) {}

  getOrderStatus(orderId: string): Record<string, unknown> {
    const order = this.db.getOrderById(orderId);
    if (!order) return { found: false, order_id: orderId };
    return {
      found: true,
      order_id: order.id,
      status: order.status,
      payment_status: order.payment_status,
      dispatch_status: order.dispatch_status,
      total: order.total,
      currency: order.currency,
      rider_id: order.rider_id,
      surge_multiplier: order.surge_multiplier,
      eta_seconds: order.eta_seconds,
      placed_at: order.placed_at,
      accepted_at: order.accepted_at,
      ready_at: order.ready_at,
      assigned_at: order.assigned_at,
      picked_up_at: order.picked_up_at,
      delivered_at: order.delivered_at,
      cancelled_at: order.cancelled_at,
      cancel_reason: order.cancel_reason
    };
  }

  getOrderTimeline(orderId: string): Record<string, unknown> {
    const order = this.db.getOrderById(orderId);
    if (!order) return { found: false, order_id: orderId, events: [] };
    const events = this.db.getOrderEvents(orderId);
    const offers = this.db.listOffersForOrder(orderId);
    return {
      found: true,
      order_id: orderId,
      events: events.map((e) => ({
        from_status: e.from_status,
        to_status: e.to_status,
        actor_role: e.actor_role,
        reason: e.reason,
        created_at: e.created_at
      })),
      offer_summary: {
        total_offers: offers.length,
        expired_offers: offers.filter((o) => o.status === 'EXPIRED').length,
        rejected_offers: offers.filter((o) => o.status === 'REJECTED').length,
        pending_offers: offers.filter((o) => o.status === 'PENDING').length,
        accepted_offers: offers.filter((o) => o.status === 'ACCEPTED').length
      }
    };
  }

  async getRiderTracking(orderId: string): Promise<Record<string, unknown>> {
    const order = this.db.getOrderById(orderId);
    if (!order) return { found: false, order_id: orderId };
    if (!order.rider_id) {
      const eta = calculateEta(order, null, this.config.defaultRiderSpeedMps);
      return {
        found: true,
        rider_assigned: false,
        rider_id: null,
        rider_status: null,
        eta_seconds: eta.eta_seconds,
        eta_at: eta.eta_at,
        leg: eta.leg,
        distance_to_target_m: eta.distance_to_target_m
      };
    }

    const rider = this.db.getRiderById(order.rider_id);
    const liveLoc = await this.geo.getRiderLocation(order.rider_id, this.config.riderSilenceMs);
    const lastSeenAgeSec =
      rider?.last_seen_at != null ? Math.round((Date.now() - rider.last_seen_at) / 1000) : null;
    const isStale = lastSeenAgeSec === null || lastSeenAgeSec * 1000 > this.config.riderSilenceMs;

    const coords = liveLoc
      ? { lat: liveLoc.lat, lng: liveLoc.lng, speed_mps: liveLoc.speed_mps }
      : rider && rider.lat !== null && rider.lng !== null
        ? { lat: rider.lat, lng: rider.lng, speed_mps: rider.speed_mps }
        : null;

    const eta = calculateEta(order, coords, this.config.defaultRiderSpeedMps);

    return {
      found: true,
      rider_assigned: true,
      rider_id: order.rider_id,
      rider_status: isStale ? 'OFFLINE' : (rider?.status ?? 'ONLINE'),
      location: coords ? { lat: coords.lat, lng: coords.lng } : null,
      last_ping_age_seconds: lastSeenAgeSec,
      stale: isStale,
      eta_seconds: eta.eta_seconds,
      eta_at: eta.eta_at,
      leg: eta.leg,
      distance_to_target_m: eta.distance_to_target_m,
      speed_mps: eta.speed_mps
    };
  }

  classifyDelayReason(orderId: string, nowMs = Date.now()): DelayClassification {
    const order = this.db.getOrderById(orderId);
    if (!order) {
      return {
        reason: 'ON_TIME',
        severity: 'NONE',
        delay_minutes: 0,
        evidence: ['Order not found'],
        recommended_action: 'Verify order ID with customer',
        ops_queue: 'general-support'
      };
    }

    return classifyOrderDelay(order, this.db, this.config, nowMs);
  }

  async executeTool(name: string, args: Record<string, unknown>): Promise<ToolCallTrace> {
    const orderId = String(args.order_id ?? '');
    let result: Record<string, unknown>;
    switch (name) {
      case 'get_order_status':
        result = this.getOrderStatus(orderId);
        break;
      case 'get_order_timeline':
        result = this.getOrderTimeline(orderId);
        break;
      case 'get_rider_tracking':
        result = await this.getRiderTracking(orderId);
        break;
      case 'classify_delay_reason':
        result = this.classifyDelayReason(orderId) as unknown as Record<string, unknown>;
        break;
      default:
        result = { error: `Unknown tool '${name}'` };
    }
    return { tool: name, arguments: args, result };
  }
}

export function classifyOrderDelay(
  order: OrderRecord,
  db: DbContext,
  config: AppConfig,
  nowMs = Date.now()
): DelayClassification {
  if (order.status === 'DELIVERED') {
    return {
      reason: 'DELIVERED',
      severity: 'NONE',
      delay_minutes: 0,
      evidence: [`Order delivered at ${order.delivered_at}`],
      recommended_action: 'No action required',
      ops_queue: 'none'
    };
  }

  if (order.status === 'CANCELLED') {
    return {
      reason: 'ORDER_CANCELLED',
      severity: 'NONE',
      delay_minutes: 0,
      evidence: [`Order cancelled at ${order.cancelled_at}: ${order.cancel_reason ?? 'unspecified'}`],
      recommended_action:
        order.payment_status === 'REFUNDED' ? 'Confirm refund settlement' : 'No action required',
      ops_queue: 'billing-ops'
    };
  }

  // 1. Payment pending
  if (order.status === 'PLACED' && order.payment_status !== 'PAID') {
    const waitingMin = minutesBetween(order.placed_at, nowMs);
    return {
      reason: 'PAYMENT_PENDING',
      severity: waitingMin > 5 ? 'MEDIUM' : 'LOW',
      delay_minutes: waitingMin,
      evidence: [
        `Order placed ${waitingMin}m ago`,
        `payment_status is '${order.payment_status}'`
      ],
      recommended_action: 'Wait for payment webhook confirmation or prompt customer to retry payment',
      ops_queue: 'payments-ops'
    };
  }

  // 2. Assigned rider went silent/offline (>60s)
  if (order.rider_id) {
    const rider = db.getRiderById(order.rider_id);
    const silentMs =
      rider?.last_seen_at != null ? nowMs - rider.last_seen_at : Number.POSITIVE_INFINITY;
    if (rider && (rider.status === 'OFFLINE' || silentMs > config.riderSilenceMs)) {
      const silentSec = Number.isFinite(silentMs) ? Math.round(silentMs / 1000) : null;
      return {
        reason: 'RIDER_OFFLINE_OR_STALE',
        severity: 'HIGH',
        delay_minutes: silentSec !== null ? Number((silentSec / 60).toFixed(1)) : 0,
        evidence: [
          `Assigned rider '${order.rider_id}' is ${rider.status}`,
          silentSec !== null
            ? `No location ping for ${silentSec}s (threshold ${Math.round(config.riderSilenceMs / 1000)}s)`
            : 'Rider has never sent a location ping'
        ],
        recommended_action: 'Contact rider immediately or reassign order to another nearby online rider',
        ops_queue: 'live-ops-riders'
      };
    }
  }

  // 3. Ready without rider assignment
  if (order.status === 'READY' && !order.rider_id) {
    const waitingMin = minutesBetween(order.ready_at, nowMs);
    const offers = db.listOffersForOrder(order.id);
    const expired = offers.filter((o) => o.status === 'EXPIRED').length;
    const rejected = offers.filter((o) => o.status === 'REJECTED').length;

    if (waitingMin >= 3 || expired > 0 || rejected > 0 || order.dispatch_status === 'NO_RIDER_AVAILABLE') {
      return {
        reason: 'RIDER_ASSIGNMENT_DELAY',
        severity: waitingMin >= 8 || order.dispatch_status === 'NO_RIDER_AVAILABLE' ? 'HIGH' : 'MEDIUM',
        delay_minutes: waitingMin,
        evidence: [
          `Order has been READY for ${waitingMin}m without an assigned rider`,
          `dispatch_status is '${order.dispatch_status}'`,
          `Offers sent: ${offers.length} (expired: ${expired}, rejected: ${rejected})`,
          `Zone surge multiplier: ${order.surge_multiplier}x`
        ],
        recommended_action: 'Expand dispatch radius or boost rider incentive in this surge zone',
        ops_queue: 'live-ops-dispatch'
      };
    }
  }

  // 4. Restaurant prep delay
  if (order.status === 'ACCEPTED') {
    const prepMin = minutesBetween(order.accepted_at, nowMs);
    const restaurant = db.getRestaurantById(order.restaurant_id);
    const expectedMin = restaurant ? Math.round(restaurant.avg_prep_seconds / 60) : 10;
    if (prepMin > expectedMin + 3) {
      const delayMin = Number((prepMin - expectedMin).toFixed(1));
      return {
        reason: 'RESTAURANT_PREP_DELAY',
        severity: delayMin >= 10 ? 'HIGH' : 'MEDIUM',
        delay_minutes: delayMin,
        evidence: [
          `Order has been preparing for ${prepMin}m (expected ~${expectedMin}m)`,
          `Restaurant ID: ${order.restaurant_id}`
        ],
        recommended_action: 'Ping restaurant partner to confirm updated kitchen readiness time',
        ops_queue: 'partner-ops-prep'
      };
    }
  }

  // 5. Transit delay after pickup
  if (order.status === 'PICKED_UP') {
    const transitMin = minutesBetween(order.picked_up_at, nowMs);
    const etaMin = order.eta_seconds ? Math.round(order.eta_seconds / 60) : 15;
    if (transitMin > 25 || (order.eta_seconds !== null && transitMin > etaMin + 10)) {
      const delayMin = Number(Math.max(0, transitMin - Math.min(etaMin, 20)).toFixed(1));
      return {
        reason: 'TRANSIT_DELAY',
        severity: delayMin >= 12 ? 'HIGH' : 'MEDIUM',
        delay_minutes: delayMin,
        evidence: [
          `In transit for ${transitMin}m since pickup`,
          `Current remaining ETA: ${order.eta_seconds ?? 'unknown'}s`,
          `Surge/traffic multiplier: ${order.surge_multiplier}x`
        ],
        recommended_action: 'Check rider route progress and proactively notify customer of updated ETA',
        ops_queue: 'live-ops-transit'
      };
    }
  }

  return {
    reason: 'ON_TIME',
    severity: 'NONE',
    delay_minutes: 0,
    evidence: [
      `Order is progressing normally in status '${order.status}'`,
      order.eta_seconds !== null ? `Current ETA: ${order.eta_seconds}s` : 'ETA pending update'
    ],
    recommended_action: 'Monitor normally',
    ops_queue: 'none'
  };
}
