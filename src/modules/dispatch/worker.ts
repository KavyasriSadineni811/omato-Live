import type { AppConfig } from '../../config.js';
import type { DbContext } from '../../infra/db.js';
import type { EventBus } from '../../infra/event-bus.js';
import type { GeoStore } from '../../infra/geo-store.js';
import type { DispatchQueue } from '../../infra/queue.js';
import type { DispatchJob, OrderRecord } from '../../types/domain.js';
import { generateId } from '../../utils/auth.js';
import {
  angularDifferenceDegrees,
  bearingDegrees,
  calculateEta,
  gridCellId,
  haversineDistanceMeters
} from '../../utils/geo.js';

interface ScoredCandidate {
  riderId: string;
  distanceM: number;
  score: number;
  batchedWithOrderId: string | null;
  activeCount: number;
  capacity: number;
}

export class DispatchWorker {
  private timer: NodeJS.Timeout | null = null;
  private unsubscribeSignal: (() => void) | null = null;
  private running = false;
  private draining = false;

  constructor(
    private readonly db: DbContext,
    private readonly geo: GeoStore,
    private readonly queue: DispatchQueue,
    private readonly eventBus: EventBus,
    private readonly config: AppConfig
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.unsubscribeSignal = this.queue.onJobAvailable(() => {
      void this.drain();
    });
    this.timer = setInterval(() => {
      void this.drain();
    }, this.config.dispatchPollMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.unsubscribeSignal?.();
    this.unsubscribeSignal = null;
  }

  async drain(): Promise<void> {
    if (this.draining || !this.running) return;
    this.draining = true;
    try {
      while (this.running) {
        const job = await this.queue.dequeue();
        if (!job) break;
        try {
          await this.processJob(job);
          await this.queue.ack(job.id);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const retryMs = job.attempt < 5 ? Date.now() + 1000 * job.attempt : undefined;
          await this.queue.nack(job.id, message, retryMs);
        }
      }
    } finally {
      this.draining = false;
    }
  }

  private async computeSurge(order: OrderRecord): Promise<number> {
    const cell = gridCellId(order.pickup_lat, order.pickup_lng);
    const readyUnassigned = this.db
      .listOrdersByStatus(['READY'], 200)
      .filter((o) => o.rider_id === null && gridCellId(o.pickup_lat, o.pickup_lng) === cell).length;

    if (readyUnassigned <= 1) return 1.0;

    const localRiders = await this.geo.findNearby(
      order.pickup_lat,
      order.pickup_lng,
      1.5,
      this.config.riderSilenceMs,
      50
    );
    const freeSlots = localRiders.reduce((acc, entry) => {
      const rider = this.db.getRiderById(entry.rider_id);
      if (!rider || rider.status !== 'ONLINE') return acc;
      return acc + Math.max(0, rider.capacity - this.db.countRiderActiveOrders(rider.id));
    }, 0);

    const ratio = readyUnassigned / Math.max(1, freeSlots);
    if (ratio <= 0.75) return 1.0;
    return Number(Math.min(2.5, 1 + (ratio - 0.75) * 0.5).toFixed(2));
  }

  /** Checks whether a new order can cleanly batch onto a rider's single active order. */
  private findBatchableOrder(riderId: string, newOrder: OrderRecord): OrderRecord | null {
    if (!this.config.enableBatching) return null;
    const active = this.db.listRiderActiveOrders(riderId);
    if (active.length !== 1) return null;

    const existing = active[0];
    const pickupDist = haversineDistanceMeters(
      { lat: existing.pickup_lat, lng: existing.pickup_lng },
      { lat: newOrder.pickup_lat, lng: newOrder.pickup_lng }
    );
    if (pickupDist > this.config.batchPickupRadiusM) return null;

    const dropoffDist = haversineDistanceMeters(
      { lat: existing.dropoff_lat, lng: existing.dropoff_lng },
      { lat: newOrder.dropoff_lat, lng: newOrder.dropoff_lng }
    );

    const existingBearing = bearingDegrees(
      { lat: existing.pickup_lat, lng: existing.pickup_lng },
      { lat: existing.dropoff_lat, lng: existing.dropoff_lng }
    );
    const newBearing = bearingDegrees(
      { lat: newOrder.pickup_lat, lng: newOrder.pickup_lng },
      { lat: newOrder.dropoff_lat, lng: newOrder.dropoff_lng }
    );
    const angleDiff = angularDifferenceDegrees(existingBearing, newBearing);

    if (dropoffDist <= this.config.batchDropoffDetourM || angleDiff <= 55) {
      return existing;
    }
    return null;
  }

  private async selectBestCandidate(
    order: OrderRecord,
    excludedSet: Set<string>,
    surge: number
  ): Promise<ScoredCandidate | null> {
    const nowMs = Date.now();
    const tiers = this.config.dispatchRadiusTiersKm.filter(
      (r) => r <= this.config.dispatchMaxRadiusKm
    );
    const searchRadii = tiers.length > 0 ? tiers : [this.config.dispatchMaxRadiusKm];

    for (const radiusKm of searchRadii) {
      const nearby = await this.geo.findNearby(
        order.pickup_lat,
        order.pickup_lng,
        radiusKm,
        this.config.riderSilenceMs,
        50
      );

      const candidates: ScoredCandidate[] = [];
      for (const candidate of nearby) {
        if (excludedSet.has(candidate.rider_id)) continue;
        const rider = this.db.getRiderById(candidate.rider_id);
        if (!rider || rider.status !== 'ONLINE') continue;
        if (rider.last_seen_at === null || nowMs - rider.last_seen_at > this.config.riderSilenceMs) {
          continue;
        }

        const activeCount = this.db.countRiderActiveOrders(rider.id);
        const pendingOffers = this.db.countRiderActivePendingOffers(rider.id, nowMs);
        if (activeCount + pendingOffers >= rider.capacity) continue;

        const batchedOrder =
          activeCount === 1 && rider.capacity >= 2
            ? this.findBatchableOrder(rider.id, order)
            : null;

        // Score: lower is better (distance in meters).
        // During surge, slightly reward idle riders; when batching matches a route, give a strong bonus.
        let score = candidate.distance_m;
        if (batchedOrder) {
          score -= 400; // Route-matching batch bonus
        } else if (activeCount > 0 && surge > 1.2) {
          score += activeCount * 250 * surge;
        } else if (activeCount > 0) {
          score += activeCount * 350;
        }

        candidates.push({
          riderId: rider.id,
          distanceM: candidate.distance_m,
          score,
          batchedWithOrderId: batchedOrder?.id ?? null,
          activeCount,
          capacity: rider.capacity
        });
      }

      if (candidates.length > 0) {
        candidates.sort((a, b) => a.score - b.score || a.distanceM - b.distanceM);
        return candidates[0];
      }
    }

    return null;
  }

  private async processJob(job: DispatchJob): Promise<void> {
    const order = this.db.getOrderById(job.order_id);
    if (!order || order.status !== 'READY' || order.rider_id !== null) {
      return;
    }

    const nowMs = Date.now();
    const existingOffer = this.db.getActivePendingOfferForOrder(order.id, nowMs);
    if (existingOffer) {
      // Already has an active unexpired offer; never create duplicate offers.
      return;
    }

    const surge = await this.computeSurge(order);
    const excludedSet = new Set(job.excluded_rider_ids);

    // Retry candidates sequentially within one dispatch job in case of concurrent offer races.
    for (let attempt = 0; attempt < 5; attempt++) {
      const winner = await this.selectBestCandidate(order, excludedSet, surge);
      if (!winner) {
        this.db.updateOrderDispatchStatus(order.id, 'NO_RIDER_AVAILABLE');
        this.eventBus.publish(order.id, {
          type: 'dispatch_failed',
          order_id: order.id,
          timestamp: new Date().toISOString(),
          data: {
            reason: 'NO_RIDER_AVAILABLE',
            attempt: job.attempt,
            excluded_count: excludedSet.size
          }
        });

        // Schedule a future retry so newly online or freed riders can claim this order.
        if (job.attempt < 10) {
          // If we exhausted every known rider, clear exclusions on later retry cycle.
          const nextExcluded =
            excludedSet.size > 0 && job.attempt >= 3 ? [] : [...excludedSet];
          await this.queue.enqueue({
            order_id: order.id,
            attempt: job.attempt + 1,
            excluded_rider_ids: nextExcluded,
            reason: 'RETRY_NO_RIDER',
            delay_ms: 2000
          });
        }
        return;
      }

      try {
        const offerResult = this.db.transaction(() => {
          const freshOrder = this.db.getOrderById(order.id);
          if (!freshOrder || freshOrder.status !== 'READY' || freshOrder.rider_id !== null) {
            return { created: false as const, abort: true as const };
          }
          if (this.db.getActivePendingOfferForOrder(freshOrder.id, Date.now())) {
            return { created: false as const, abort: true as const };
          }
          const rider = this.db.getRiderById(winner.riderId);
          if (!rider || rider.status !== 'ONLINE') {
            return { created: false as const, abort: false as const };
          }
          const currentActive = this.db.countRiderActiveOrders(rider.id);
          const currentPending = this.db.countRiderActivePendingOffers(rider.id, Date.now());
          if (currentActive + currentPending >= rider.capacity) {
            return { created: false as const, abort: false as const };
          }

          const expiresAt = Date.now() + this.config.offerTimeoutMs;
          const offer = this.db.createOffer({
            id: generateId('off'),
            order_id: freshOrder.id,
            rider_id: rider.id,
            distance_m: winner.distanceM,
            score: winner.score,
            surge_multiplier: surge,
            batched_with_order_id: winner.batchedWithOrderId,
            expires_at: expiresAt
          });

          const eta = calculateEta(freshOrder, null, this.config.defaultRiderSpeedMps);
          this.db.updateOrderDispatchStatus(freshOrder.id, 'OFFERED');
          this.db.updateOrderSurgeAndEta(freshOrder.id, surge, eta.eta_seconds);

          return { created: true as const, offer, expiresAt };
        });

        if (offerResult.created) {
          this.eventBus.publish(order.id, {
            type: 'offer_sent',
            order_id: order.id,
            timestamp: new Date().toISOString(),
            data: {
              offer_id: offerResult.offer.id,
              rider_id: offerResult.offer.rider_id,
              distance_m: Math.round(offerResult.offer.distance_m),
              surge_multiplier: surge,
              batched_with_order_id: offerResult.offer.batched_with_order_id,
              expires_at: new Date(offerResult.expiresAt).toISOString()
            }
          });
          return;
        }

        if (offerResult.abort) {
          return;
        }
        // Rider lost capacity concurrently -> try next candidate.
        excludedSet.add(winner.riderId);
      } catch {
        // Unique constraint collision (another worker already created a pending offer for this order).
        return;
      }
    }
  }
}
