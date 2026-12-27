import type { AppConfig } from '../../config.js';
import type { DbContext } from '../../infra/db.js';
import type { EventBus } from '../../infra/event-bus.js';
import type { GeoStore } from '../../infra/geo-store.js';
import type { DispatchQueue } from '../../infra/queue.js';
import type { AuthPayload } from '../../types/domain.js';
import { Errors } from '../../utils/errors.js';
import { calculateEta } from '../../utils/geo.js';

export interface LocationPingInput {
  lat: number;
  lng: number;
  heading?: number;
  speed_mps?: number;
  timestamp?: number;
}

export class RiderService {
  constructor(
    private readonly db: DbContext,
    private readonly geo: GeoStore,
    private readonly queue: DispatchQueue,
    private readonly eventBus: EventBus,
    private readonly config: AppConfig
  ) {}

  private assertRiderAccess(riderId: string, actor: AuthPayload): void {
    if (actor.role === 'admin') return;
    if (actor.role === 'rider' && actor.sub === riderId) return;
    throw Errors.forbidden('You can only access or update your own rider profile');
  }

  async recordLocationPing(riderId: string, actor: AuthPayload, input: LocationPingInput) {
    this.assertRiderAccess(riderId, actor);

    const rider = this.db.getRiderById(riderId);
    if (!rider) throw Errors.notFound('Rider', riderId);

    const nowMs = Date.now();
    const updated = this.db.updateRiderLocation(riderId, {
      lat: input.lat,
      lng: input.lng,
      heading: input.heading ?? null,
      speed_mps: input.speed_mps ?? null,
      last_seen_at: nowMs,
      status: 'ONLINE'
    });

    await this.geo.upsertRiderLocation({
      rider_id: riderId,
      lat: input.lat,
      lng: input.lng,
      heading: input.heading ?? null,
      speed_mps: input.speed_mps ?? null,
      last_seen_at: nowMs
    });

    // Update live ETA & broadcast location to every active order carried by this rider.
    const activeOrders = this.db.listRiderActiveOrders(riderId);
    const tsIso = new Date(nowMs).toISOString();

    for (const order of activeOrders) {
      const eta = calculateEta(
        order,
        { lat: input.lat, lng: input.lng, speed_mps: input.speed_mps ?? null },
        this.config.defaultRiderSpeedMps
      );
      this.db.updateOrderEta(order.id, eta.eta_seconds);

      this.eventBus.publish(order.id, {
        type: 'rider_location',
        order_id: order.id,
        timestamp: tsIso,
        data: {
          rider_id: riderId,
          lat: input.lat,
          lng: input.lng,
          heading: input.heading ?? null,
          speed_mps: input.speed_mps ?? null,
          eta_seconds: eta.eta_seconds,
          eta_at: eta.eta_at,
          distance_to_target_m: eta.distance_to_target_m,
          leg: eta.leg
        }
      });

      this.eventBus.publish(order.id, {
        type: 'eta_updated',
        order_id: order.id,
        timestamp: tsIso,
        data: {
          eta_seconds: eta.eta_seconds,
          eta_at: eta.eta_at,
          distance_to_target_m: eta.distance_to_target_m,
          leg: eta.leg
        }
      });
    }

    return {
      rider_id: riderId,
      status: updated?.status ?? 'ONLINE',
      lat: input.lat,
      lng: input.lng,
      heading: input.heading ?? null,
      speed_mps: input.speed_mps ?? null,
      updated_at: tsIso,
      active_order_ids: activeOrders.map((o) => o.id)
    };
  }

  async listOffers(riderId: string, actor: AuthPayload) {
    this.assertRiderAccess(riderId, actor);
    const rider = this.db.getRiderById(riderId);
    if (!rider) throw Errors.notFound('Rider', riderId);

    // Expire any stale pending offers immediately before reading so polls never see expired offers.
    await this.expireAndRedispatchDueOffers();

    const nowMs = Date.now();
    const pending = this.db.listActivePendingOffersForRider(riderId, nowMs);

    return {
      offers: pending.map((offer) => {
        const order = this.db.getOrderById(offer.order_id);
        return {
          offer_id: offer.id,
          order_id: offer.order_id,
          status: offer.status,
          distance_m: Math.round(offer.distance_m),
          surge_multiplier: offer.surge_multiplier,
          batched_with_order_id: offer.batched_with_order_id,
          expires_at: new Date(offer.expires_at).toISOString(),
          expires_in_seconds: Math.max(0, Math.round((offer.expires_at - nowMs) / 1000)),
          pickup: order ? { lat: order.pickup_lat, lng: order.pickup_lng } : null,
          dropoff: order ? { lat: order.dropoff_lat, lng: order.dropoff_lng } : null,
          order_total: order?.total ?? null
        };
      })
    };
  }

  async acceptOffer(riderId: string, offerId: string, actor: AuthPayload) {
    this.assertRiderAccess(riderId, actor);

    const nowMs = Date.now();
    const assigned = this.db.transaction(() => {
      const offer = this.db.getOfferById(offerId);
      if (!offer) throw Errors.notFound('Offer', offerId);

      if (offer.rider_id !== riderId) {
        throw Errors.forbidden('This offer belongs to a different rider');
      }

      if (offer.status !== 'PENDING') {
        throw Errors.conflict(
          'OFFER_ALREADY_PROCESSED',
          `Offer is already '${offer.status}' and cannot be accepted`
        );
      }

      if (offer.expires_at <= nowMs) {
        this.db.updateOfferStatus(offerId, 'PENDING', 'EXPIRED');
        throw Errors.conflict('OFFER_EXPIRED', 'Offer expired after 30 seconds');
      }

      const rider = this.db.getRiderById(riderId);
      if (!rider) throw Errors.notFound('Rider', riderId);

      if (
        rider.status !== 'ONLINE' ||
        rider.last_seen_at === null ||
        nowMs - rider.last_seen_at > this.config.riderSilenceMs
      ) {
        this.db.updateOfferStatus(offerId, 'PENDING', 'EXPIRED');
        throw Errors.conflict('RIDER_OFFLINE', 'Rider is offline (no location ping within 60s)');
      }

      const order = this.db.getOrderById(offer.order_id);
      if (!order) throw Errors.notFound('Order', offer.order_id);

      if (order.status !== 'READY') {
        this.db.updateOfferStatus(offerId, 'PENDING', 'SUPERSEDED');
        throw Errors.conflict(
          'ORDER_NOT_READY',
          `Order is in status '${order.status}' and can no longer be accepted`
        );
      }

      if (order.rider_id !== null) {
        this.db.updateOfferStatus(offerId, 'PENDING', 'SUPERSEDED');
        throw Errors.conflict('ORDER_ALREADY_ASSIGNED', 'Order has already been assigned to another rider');
      }

      // Enforce hard capacity constraint atomically inside transaction.
      const activeOrders = this.db.countRiderActiveOrders(riderId);
      if (activeOrders >= rider.capacity) {
        this.db.updateOfferStatus(offerId, 'PENDING', 'REJECTED');
        throw Errors.conflict(
          'RIDER_AT_CAPACITY',
          `Rider is already at maximum capacity (${activeOrders}/${rider.capacity})`
        );
      }

      // Claim order atomically (double-protected by SQL WHERE status='READY' AND rider_id IS NULL).
      const claimedOrder = this.db.assignRiderToOrderAtomic(order.id, riderId);
      if (!claimedOrder) {
        this.db.updateOfferStatus(offerId, 'PENDING', 'SUPERSEDED');
        throw Errors.conflict('ORDER_ALREADY_ASSIGNED', 'Order was claimed concurrently by another rider');
      }

      const acceptedOffer = this.db.updateOfferStatus(offerId, 'PENDING', 'ACCEPTED');
      if (!acceptedOffer) {
        throw Errors.conflict('OFFER_ALREADY_PROCESSED', 'Offer was processed concurrently');
      }

      this.db.supersedeOtherPendingOffersForOrder(order.id, offerId);

      const eta = calculateEta(
        claimedOrder,
        rider.lat !== null && rider.lng !== null
          ? { lat: rider.lat, lng: rider.lng, speed_mps: rider.speed_mps }
          : null,
        this.config.defaultRiderSpeedMps
      );
      this.db.updateOrderEta(claimedOrder.id, eta.eta_seconds);

      this.db.appendOrderEvent({
        order_id: claimedOrder.id,
        from_status: claimedOrder.status,
        to_status: claimedOrder.status,
        actor_id: riderId,
        actor_role: 'rider',
        reason: 'Rider accepted dispatch offer',
        metadata: {
          offer_id: offerId,
          distance_m: Math.round(offer.distance_m),
          batched_with_order_id: offer.batched_with_order_id
        }
      });

      return {
        order: { ...claimedOrder, eta_seconds: eta.eta_seconds },
        offer: acceptedOffer,
        rider,
        eta,
        activeCountAfter: activeOrders + 1
      };
    });

    this.eventBus.publish(assigned.order.id, {
      type: 'rider_assigned',
      order_id: assigned.order.id,
      timestamp: new Date().toISOString(),
      data: {
        rider_id: riderId,
        offer_id: offerId,
        distance_m: Math.round(assigned.offer.distance_m),
        batched_with_order_id: assigned.offer.batched_with_order_id,
        eta_seconds: assigned.eta.eta_seconds,
        eta_at: assigned.eta.eta_at,
        rider_location:
          assigned.rider.lat !== null && assigned.rider.lng !== null
            ? { lat: assigned.rider.lat, lng: assigned.rider.lng }
            : null
      }
    });

    return {
      accepted: true,
      offer_id: offerId,
      order_id: assigned.order.id,
      rider_id: riderId,
      active_orders: assigned.activeCountAfter,
      capacity: assigned.rider.capacity,
      batched_with_order_id: assigned.offer.batched_with_order_id,
      eta_seconds: assigned.eta.eta_seconds
    };
  }

  async rejectOffer(riderId: string, offerId: string, actor: AuthPayload) {
    this.assertRiderAccess(riderId, actor);

    const rejected = this.db.transaction(() => {
      const offer = this.db.getOfferById(offerId);
      if (!offer) throw Errors.notFound('Offer', offerId);
      if (offer.rider_id !== riderId) {
        throw Errors.forbidden('This offer belongs to a different rider');
      }
      if (offer.status !== 'PENDING') {
        throw Errors.conflict('OFFER_ALREADY_PROCESSED', `Offer is already '${offer.status}'`);
      }
      return this.db.updateOfferStatus(offerId, 'PENDING', 'REJECTED');
    });

    if (!rejected) {
      throw Errors.conflict('OFFER_ALREADY_PROCESSED', 'Offer could not be rejected');
    }

    // Re-queue immediately for the next nearest rider.
    const priorExcluded = this.db
      .listOffersForOrder(rejected.order_id)
      .filter((o) => o.status === 'REJECTED' || o.status === 'EXPIRED')
      .map((o) => o.rider_id);

    const order = this.db.getOrderById(rejected.order_id);
    if (order && order.status === 'READY' && order.rider_id === null) {
      this.db.updateOrderDispatchStatus(order.id, 'QUEUED');
      await this.queue.enqueue({
        order_id: order.id,
        attempt: priorExcluded.length + 1,
        excluded_rider_ids: [...new Set(priorExcluded)],
        reason: 'OFFER_REJECTED'
      });
    }

    return { rejected: true, offer_id: offerId, order_id: rejected.order_id };
  }

  /** Expire timed-out pending offers (>30s) and re-enqueue their orders for the next rider. */
  async expireAndRedispatchDueOffers(): Promise<number> {
    const nowMs = Date.now();
    const expiredOffers = this.db.transaction(() => {
      const due = this.db.listExpiredPendingOffers(nowMs);
      const processed: typeof due = [];
      for (const offer of due) {
        const updated = this.db.updateOfferStatus(offer.id, 'PENDING', 'EXPIRED');
        if (updated) {
          processed.push(updated);
        }
      }
      return processed;
    });

    for (const offer of expiredOffers) {
      const order = this.db.getOrderById(offer.order_id);
      if (!order || order.status !== 'READY' || order.rider_id !== null) continue;
      const excluded = [
        ...new Set(
          this.db
            .listOffersForOrder(order.id)
            .filter((o) => o.status === 'EXPIRED' || o.status === 'REJECTED')
            .map((o) => o.rider_id)
        )
      ];
      this.db.updateOrderDispatchStatus(order.id, 'QUEUED');
      await this.queue.enqueue({
        order_id: order.id,
        attempt: excluded.length + 1,
        excluded_rider_ids: excluded,
        reason: 'OFFER_TIMEOUT'
      });
    }

    return expiredOffers.length;
  }

  /** Mark riders silent >60s as OFFLINE, evict from geo store, and re-dispatch their pending offers. */
  async sweepSilentRiders(): Promise<string[]> {
    const cutoff = Date.now() - this.config.riderSilenceMs;
    const staleRiders = this.db.findStaleOnlineRiders(cutoff);
    const affectedOrderIds: Array<{ orderId: string; riderId: string }> = [];

    for (const rider of staleRiders) {
      this.db.transaction(() => {
        this.db.markRiderOffline(rider.id);
        const expiredOffers = this.db.expirePendingOffersForRider(rider.id);
        for (const off of expiredOffers) {
          affectedOrderIds.push({ orderId: off.order_id, riderId: rider.id });
        }
      });
      await this.geo.removeRider(rider.id);
    }

    // Also prune any orphaned geo entries.
    await this.geo.pruneStale(this.config.riderSilenceMs);

    for (const item of affectedOrderIds) {
      const order = this.db.getOrderById(item.orderId);
      if (!order || order.status !== 'READY' || order.rider_id !== null) continue;
      const excluded = [
        ...new Set(
          this.db
            .listOffersForOrder(order.id)
            .filter((o) => o.status === 'EXPIRED' || o.status === 'REJECTED')
            .map((o) => o.rider_id)
        )
      ];
      this.db.updateOrderDispatchStatus(order.id, 'QUEUED');
      await this.queue.enqueue({
        order_id: order.id,
        attempt: excluded.length + 1,
        excluded_rider_ids: excluded,
        reason: 'RIDER_WENT_OFFLINE'
      });
    }

    return staleRiders.map((r) => r.id);
  }
}
