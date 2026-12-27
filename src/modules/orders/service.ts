import type { AppConfig } from '../../config.js';
import type { DbContext } from '../../infra/db.js';
import type { EventBus, TrackingEvent } from '../../infra/event-bus.js';
import type { GeoStore } from '../../infra/geo-store.js';
import type { DispatchQueue } from '../../infra/queue.js';
import {
  isLegalTransition,
  type AuthPayload,
  type OrderItem,
  type OrderRecord,
  type OrderStatus,
  type Role
} from '../../types/domain.js';
import { canonicalJson, generateId, sha256Hex } from '../../utils/auth.js';
import { Errors } from '../../utils/errors.js';
import { calculateEta, gridCellId, offsetLatLng } from '../../utils/geo.js';

export interface CreateOrderInput {
  restaurant_id: string;
  items?: OrderItem[];
  total?: number;
  currency?: string;
  pickup?: { lat: number; lng: number };
  dropoff?: { lat: number; lng: number };
  notes?: string;
}

export interface OrderResponse {
  id: string;
  status: OrderStatus;
  total: number;
  currency: string;
  payment_status: OrderRecord['payment_status'];
  dispatch_status: OrderRecord['dispatch_status'];
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  items: OrderItem[];
  pickup: { lat: number; lng: number };
  dropoff: { lat: number; lng: number };
  notes: string | null;
  surge_multiplier: number;
  eta_seconds: number | null;
  eta_updated_at: string | null;
  rider_location?: {
    lat: number;
    lng: number;
    heading: number | null;
    speed_mps: number | null;
    last_seen_at: string;
  } | null;
  timestamps: {
    placed_at: string;
    accepted_at: string | null;
    ready_at: string | null;
    assigned_at: string | null;
    picked_up_at: string | null;
    delivered_at: string | null;
    cancelled_at: string | null;
  };
  cancel_reason: string | null;
  version: number;
  created_at: string;
  updated_at: string;
}

export function serializeOrder(
  order: OrderRecord,
  riderLocation?: {
    lat: number;
    lng: number;
    heading: number | null;
    speed_mps: number | null;
    last_seen_at: number;
  } | null
): OrderResponse {
  const base: OrderResponse = {
    id: order.id,
    status: order.status,
    total: order.total,
    currency: order.currency,
    payment_status: order.payment_status,
    dispatch_status: order.dispatch_status,
    customer_id: order.customer_id,
    restaurant_id: order.restaurant_id,
    rider_id: order.rider_id,
    items: order.items,
    pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
    dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng },
    notes: order.notes,
    surge_multiplier: order.surge_multiplier,
    eta_seconds: order.eta_seconds,
    eta_updated_at: order.eta_updated_at,
    timestamps: {
      placed_at: order.placed_at,
      accepted_at: order.accepted_at,
      ready_at: order.ready_at,
      assigned_at: order.assigned_at,
      picked_up_at: order.picked_up_at,
      delivered_at: order.delivered_at,
      cancelled_at: order.cancelled_at
    },
    cancel_reason: order.cancel_reason,
    version: order.version,
    created_at: order.created_at,
    updated_at: order.updated_at
  };

  if (riderLocation !== undefined) {
    base.rider_location = riderLocation
      ? {
          lat: riderLocation.lat,
          lng: riderLocation.lng,
          heading: riderLocation.heading,
          speed_mps: riderLocation.speed_mps,
          last_seen_at: new Date(riderLocation.last_seen_at).toISOString()
        }
      : null;
  }

  return base;
}

export class OrderService {
  constructor(
    private readonly db: DbContext,
    private readonly geo: GeoStore,
    private readonly queue: DispatchQueue,
    private readonly eventBus: EventBus,
    private readonly config: AppConfig
  ) {}

  computeZoneSurge(lat: number, lng: number): number {
    const cell = gridCellId(lat, lng);
    const waitingOrders = this.db
      .listOrdersByStatus(['READY', 'ACCEPTED'], 500)
      .filter((o) => o.rider_id === null && gridCellId(o.pickup_lat, o.pickup_lng) === cell).length;

    const cutoff = Date.now() - this.config.riderSilenceMs;
    const freeCapacity = this.db
      .listRiders()
      .filter(
        (r) =>
          r.status === 'ONLINE' &&
          r.last_seen_at !== null &&
          r.last_seen_at >= cutoff &&
          r.lat !== null &&
          r.lng !== null &&
          gridCellId(r.lat, r.lng) === cell
      )
      .reduce((acc, r) => acc + Math.max(0, r.capacity - this.db.countRiderActiveOrders(r.id)), 0);

    if (waitingOrders <= 1) return 1.0;
    const ratio = waitingOrders / Math.max(1, freeCapacity);
    if (ratio <= 0.75) return 1.0;
    const surge = Math.min(2.5, 1 + (ratio - 0.75) * 0.5);
    return Number(surge.toFixed(2));
  }

  async createOrder(
    actor: AuthPayload,
    idempotencyKey: string,
    input: CreateOrderInput
  ): Promise<{ order: OrderResponse; replayed: boolean }> {
    if (actor.role !== 'customer' && actor.role !== 'admin') {
      throw Errors.forbidden('Only customers or admins can place orders');
    }

    const requestHash = sha256Hex(canonicalJson(input));

    // Fast path idempotency check
    const existing = this.db.getOrderByIdempotencyKey(actor.sub, idempotencyKey);
    if (existing) {
      if (existing.request_hash !== requestHash) {
        throw Errors.conflict(
          'IDEMPOTENCY_KEY_CONFLICT',
          'Idempotency-Key was already used with a different request payload'
        );
      }
      return { order: await this.enrichOrder(existing), replayed: true };
    }

    const restaurant = this.db.getRestaurantById(input.restaurant_id);
    if (!restaurant) {
      throw Errors.notFound('Restaurant', input.restaurant_id);
    }

    const items: OrderItem[] =
      input.items && input.items.length > 0
        ? input.items
        : [
            {
              name: 'Standard Meal',
              quantity: 1,
              price: input.total ?? 250
            }
          ];

    const computedTotal = items.reduce((sum, item) => sum + item.price * item.quantity, 0);
    const total =
      input.total !== undefined
        ? Number(input.total.toFixed(2))
        : Number(computedTotal.toFixed(2));

    if (total <= 0) {
      throw Errors.badRequest('INVALID_TOTAL', 'Order total must be greater than zero');
    }

    const pickup = input.pickup ?? { lat: restaurant.lat, lng: restaurant.lng };
    const dropoff = input.dropoff ?? offsetLatLng(pickup, 1200, 900);
    const surge = this.computeZoneSurge(pickup.lat, pickup.lng);

    const eta = calculateEta(
      {
        status: 'PLACED',
        pickup_lat: pickup.lat,
        pickup_lng: pickup.lng,
        dropoff_lat: dropoff.lat,
        dropoff_lng: dropoff.lng,
        rider_id: null,
        surge_multiplier: surge
      },
      null,
      this.config.defaultRiderSpeedMps
    );

    const orderId = generateId('ord');
    try {
      const created = this.db.transaction(() => {
        const order = this.db.createOrder({
          id: orderId,
          customer_id: actor.sub,
          restaurant_id: restaurant.id,
          items,
          total,
          currency: input.currency ?? 'INR',
          pickup_lat: pickup.lat,
          pickup_lng: pickup.lng,
          dropoff_lat: dropoff.lat,
          dropoff_lng: dropoff.lng,
          notes: input.notes ?? null,
          surge_multiplier: surge,
          eta_seconds: eta.eta_seconds,
          idempotency_key: idempotencyKey,
          request_hash: requestHash
        });
        this.db.appendOrderEvent({
          order_id: order.id,
          from_status: null,
          to_status: 'PLACED',
          actor_id: actor.sub,
          actor_role: actor.role,
          reason: 'Order placed',
          metadata: { total, surge_multiplier: surge }
        });
        return order;
      });

      this.publish(created.id, {
        type: 'status_changed',
        order_id: created.id,
        timestamp: new Date().toISOString(),
        data: {
          from_status: null,
          status: created.status,
          eta_seconds: created.eta_seconds,
          surge_multiplier: created.surge_multiplier
        }
      });

      return { order: await this.enrichOrder(created), replayed: false };
    } catch (err) {
      // Concurrent duplicate idempotency key race -> return the winning order.
      const raced = this.db.getOrderByIdempotencyKey(actor.sub, idempotencyKey);
      if (raced) {
        if (raced.request_hash !== requestHash) {
          throw Errors.conflict(
            'IDEMPOTENCY_KEY_CONFLICT',
            'Idempotency-Key was already used with a different request payload'
          );
        }
        return { order: await this.enrichOrder(raced), replayed: true };
      }
      throw err;
    }
  }

  canAccessOrder(order: OrderRecord, actor: AuthPayload): boolean {
    if (actor.role === 'admin') return true;
    if (actor.role === 'customer' && order.customer_id === actor.sub) return true;
    if (actor.role === 'rider' && order.rider_id === actor.sub) return true;
    if (actor.role === 'restaurant') {
      if (order.restaurant_id === actor.sub) return true;
      const restaurant = this.db.getRestaurantById(order.restaurant_id);
      if (restaurant && restaurant.owner_id === actor.sub) return true;
    }
    return false;
  }

  async getOrderForActor(orderId: string, actor: AuthPayload): Promise<OrderResponse> {
    const order = this.db.getOrderById(orderId);
    if (!order) throw Errors.notFound('Order', orderId);
    if (!this.canAccessOrder(order, actor)) {
      throw Errors.forbidden('You do not have access to this order');
    }
    return this.enrichOrder(order);
  }

  async enrichOrder(order: OrderRecord): Promise<OrderResponse> {
    if (!order.rider_id) {
      return serializeOrder(order, null);
    }
    const loc = await this.geo.getRiderLocation(order.rider_id, this.config.riderSilenceMs);
    if (loc) {
      const eta = calculateEta(order, loc, this.config.defaultRiderSpeedMps);
      return serializeOrder({ ...order, eta_seconds: eta.eta_seconds }, loc);
    }
    const rider = this.db.getRiderById(order.rider_id);
    if (rider && rider.lat !== null && rider.lng !== null && rider.last_seen_at !== null) {
      return serializeOrder(order, {
        lat: rider.lat,
        lng: rider.lng,
        heading: rider.heading,
        speed_mps: rider.speed_mps,
        last_seen_at: rider.last_seen_at
      });
    }
    return serializeOrder(order, null);
  }

  async buildTrackingSnapshot(orderId: string): Promise<TrackingEvent> {
    const order = this.db.getOrderById(orderId);
    if (!order) throw Errors.notFound('Order', orderId);
    const enriched = await this.enrichOrder(order);
    const riderLoc = enriched.rider_location
      ? {
          lat: enriched.rider_location.lat,
          lng: enriched.rider_location.lng,
          speed_mps: enriched.rider_location.speed_mps
        }
      : null;
    const eta = calculateEta(order, riderLoc, this.config.defaultRiderSpeedMps);
    return {
      type: 'snapshot',
      order_id: order.id,
      timestamp: new Date().toISOString(),
      data: {
        status: order.status,
        payment_status: order.payment_status,
        dispatch_status: order.dispatch_status,
        rider_id: order.rider_id,
        rider_location: enriched.rider_location ?? null,
        eta_seconds: eta.eta_seconds,
        eta_at: eta.eta_at,
        distance_to_target_m: eta.distance_to_target_m,
        leg: eta.leg,
        surge_multiplier: order.surge_multiplier,
        pickup: enriched.pickup,
        dropoff: enriched.dropoff
      }
    };
  }

  async transitionStatus(
    orderId: string,
    actor: AuthPayload,
    nextStatus: OrderStatus,
    reason?: string
  ): Promise<OrderResponse> {
    const current = this.db.getOrderById(orderId);
    if (!current) throw Errors.notFound('Order', orderId);

    this.assertTransitionPermission(current, actor, nextStatus);

    if (current.status === nextStatus) {
      throw Errors.conflict(
        'INVALID_STATE_TRANSITION',
        `Order is already in status '${current.status}'`
      );
    }

    if (nextStatus === 'CANCELLED' && (current.status === 'PICKED_UP' || current.status === 'DELIVERED')) {
      throw Errors.conflict(
        'CANCELLATION_NOT_ALLOWED',
        `Cannot cancel an order that is already '${current.status}'`
      );
    }

    if (!isLegalTransition(current.status, nextStatus)) {
      throw Errors.conflict(
        'INVALID_STATE_TRANSITION',
        `Illegal transition from '${current.status}' to '${nextStatus}'`
      );
    }

    // M6 rule: only accept order after payment succeeds.
    if (nextStatus === 'ACCEPTED' && current.payment_status !== 'PAID') {
      throw Errors.conflict(
        'PAYMENT_REQUIRED',
        `Order cannot be accepted while payment_status is '${current.payment_status}'. Payment must succeed first.`
      );
    }

    // Cannot mark PICKED_UP before a rider is assigned.
    if (nextStatus === 'PICKED_UP' && !current.rider_id) {
      throw Errors.conflict(
        'RIDER_NOT_ASSIGNED',
        'Order cannot be marked PICKED_UP before a rider is assigned'
      );
    }

    const updated = this.db.transaction(() => {
      const fresh = this.db.getOrderById(orderId);
      if (!fresh || fresh.status !== current.status) {
        throw Errors.conflict(
          'STATE_CONFLICT',
          'Order status changed concurrently; please retry'
        );
      }

      const riderLoc = fresh.rider_id ? this.db.getRiderById(fresh.rider_id) : null;
      const eta = calculateEta(
        { ...fresh, status: nextStatus },
        riderLoc && riderLoc.lat !== null && riderLoc.lng !== null
          ? { lat: riderLoc.lat, lng: riderLoc.lng, speed_mps: riderLoc.speed_mps }
          : null,
        this.config.defaultRiderSpeedMps
      );

      const patch: Parameters<DbContext['updateOrderStatus']>[3] = {
        eta_seconds: eta.eta_seconds
      };

      if (nextStatus === 'READY') {
        patch.dispatch_status = 'QUEUED';
      } else if (nextStatus === 'CANCELLED') {
        patch.cancel_reason = reason ?? `Cancelled by ${actor.role}`;
        patch.dispatch_status = 'IDLE';
        if (fresh.payment_status === 'PAID') {
          patch.payment_status = 'REFUNDED';
        }
        // Cancel any outstanding pending offers immediately.
        const pending = this.db.getActivePendingOfferForOrder(fresh.id, Date.now());
        if (pending) {
          this.db.updateOfferStatus(pending.id, 'PENDING', 'SUPERSEDED');
        }
      }

      const row = this.db.updateOrderStatus(orderId, fresh.status, nextStatus, patch);
      if (!row) {
        throw Errors.conflict('STATE_CONFLICT', 'Order status update conflicted with concurrent request');
      }

      this.db.appendOrderEvent({
        order_id: orderId,
        from_status: fresh.status,
        to_status: nextStatus,
        actor_id: actor.sub,
        actor_role: actor.role,
        reason: reason ?? null
      });

      return row;
    });

    // Enqueue dispatch asynchronously — NEVER execute dispatch inside HTTP request!
    if (nextStatus === 'READY') {
      await this.queue.enqueue({
        order_id: updated.id,
        attempt: 1,
        excluded_rider_ids: [],
        reason: 'ORDER_READY'
      });
    }

    this.publish(updated.id, {
      type: 'status_changed',
      order_id: updated.id,
      timestamp: new Date().toISOString(),
      data: {
        from_status: current.status,
        status: updated.status,
        dispatch_status: updated.dispatch_status,
        payment_status: updated.payment_status,
        rider_id: updated.rider_id,
        eta_seconds: updated.eta_seconds,
        reason: reason ?? null
      }
    });

    return this.enrichOrder(updated);
  }

  private assertTransitionPermission(order: OrderRecord, actor: AuthPayload, next: OrderStatus): void {
    const role: Role = actor.role;
    if (role === 'admin') return;

    const restaurantOwns =
      role === 'restaurant' &&
      (order.restaurant_id === actor.sub ||
        this.db.getRestaurantById(order.restaurant_id)?.owner_id === actor.sub);
    const customerOwns = role === 'customer' && order.customer_id === actor.sub;
    const riderAssigned = role === 'rider' && order.rider_id === actor.sub;

    if (next === 'ACCEPTED' || next === 'READY') {
      if (!restaurantOwns) {
        throw Errors.forbidden(`Only the order's restaurant or admin can transition to '${next}'`);
      }
      return;
    }

    if (next === 'PICKED_UP' || next === 'DELIVERED') {
      if (!riderAssigned) {
        throw Errors.forbidden(`Only the assigned rider or admin can transition to '${next}'`);
      }
      return;
    }

    if (next === 'CANCELLED') {
      if (!customerOwns && !restaurantOwns) {
        throw Errors.forbidden('Only the customer, restaurant, or admin can cancel this order');
      }
    }
  }

  publish(orderId: string, event: TrackingEvent): void {
    this.eventBus.publish(orderId, event);
  }
}
