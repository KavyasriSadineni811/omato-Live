import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: typeof DatabaseSyncType };
import type {
  DispatchJob,
  OfferRecord,
  OfferStatus,
  OrderEventRecord,
  OrderItem,
  OrderRecord,
  OrderStatus,
  PaymentRecord,
  PaymentStatus,
  RestaurantRecord,
  RiderRecord,
  RiderStatus,
  Role,
  UserRecord
} from '../types/domain.js';
import { generateId } from '../utils/auth.js';

export interface DbContext {
  readonly driver: 'sqlite' | 'postgres';
  close(): void;
  transaction<T>(fn: () => T): T;

  // Users
  createUser(user: Omit<UserRecord, 'created_at'>): UserRecord;
  getUserById(id: string): UserRecord | null;
  getUserByEmail(email: string): UserRecord | null;

  // Restaurants
  createRestaurant(r: Omit<RestaurantRecord, 'created_at'>): RestaurantRecord;
  getRestaurantById(id: string): RestaurantRecord | null;
  getRestaurantByOwner(ownerId: string): RestaurantRecord | null;
  listRestaurants(limit?: number): RestaurantRecord[];

  // Riders
  createRider(r: Omit<RiderRecord, 'created_at'>): RiderRecord;
  getRiderById(id: string): RiderRecord | null;
  listRiders(): RiderRecord[];
  updateRiderLocation(
    riderId: string,
    loc: {
      lat: number;
      lng: number;
      heading: number | null;
      speed_mps: number | null;
      last_seen_at: number;
      status: RiderStatus;
    }
  ): RiderRecord | null;
  markRiderOffline(riderId: string): void;
  findStaleOnlineRiders(cutoffMs: number): RiderRecord[];
  countRiderActiveOrders(riderId: string): number;
  countRiderActivePendingOffers(riderId: string, nowMs: number): number;
  listRiderActiveOrders(riderId: string): OrderRecord[];

  // Orders
  createOrder(input: {
    id: string;
    customer_id: string;
    restaurant_id: string;
    items: OrderItem[];
    total: number;
    currency: string;
    pickup_lat: number;
    pickup_lng: number;
    dropoff_lat: number;
    dropoff_lng: number;
    notes: string | null;
    surge_multiplier: number;
    eta_seconds: number | null;
    idempotency_key: string | null;
    request_hash: string | null;
  }): OrderRecord;
  getOrderById(id: string): OrderRecord | null;
  getOrderByIdempotencyKey(customerId: string, key: string): OrderRecord | null;
  listOrdersByStatus(statuses: OrderStatus[], limit?: number): OrderRecord[];
  listActiveOrders(limit?: number): OrderRecord[];
  listRecentOrders(limit?: number): OrderRecord[];
  listOrdersForCustomer(customerId: string, limit?: number): OrderRecord[];
  updateOrderStatus(
    orderId: string,
    expectedStatus: OrderStatus,
    nextStatus: OrderStatus,
    patch?: {
      rider_id?: string | null;
      dispatch_status?: OrderRecord['dispatch_status'];
      cancel_reason?: string | null;
      payment_status?: PaymentStatus;
      eta_seconds?: number | null;
    }
  ): OrderRecord | null;
  updateOrderDispatchStatus(orderId: string, status: OrderRecord['dispatch_status']): void;
  updateOrderSurgeAndEta(orderId: string, surgeMultiplier: number, etaSeconds: number | null): void;
  updateOrderEta(orderId: string, etaSeconds: number | null): void;
  assignRiderToOrderAtomic(orderId: string, riderId: string): OrderRecord | null;
  setOrderPaymentStatus(orderId: string, paymentStatus: PaymentStatus): OrderRecord | null;

  // Order Events
  appendOrderEvent(event: {
    order_id: string;
    from_status: OrderStatus | null;
    to_status: OrderStatus;
    actor_id: string;
    actor_role: Role | 'system';
    reason?: string | null;
    metadata?: Record<string, unknown> | null;
  }): OrderEventRecord;
  getOrderEvents(orderId: string): OrderEventRecord[];

  // Offers
  createOffer(input: {
    id: string;
    order_id: string;
    rider_id: string;
    distance_m: number;
    score: number;
    surge_multiplier: number;
    batched_with_order_id: string | null;
    expires_at: number;
  }): OfferRecord;
  getOfferById(offerId: string): OfferRecord | null;
  getActivePendingOfferForOrder(orderId: string, nowMs: number): OfferRecord | null;
  listActivePendingOffersForRider(riderId: string, nowMs: number): OfferRecord[];
  listExpiredPendingOffers(nowMs: number): OfferRecord[];
  listOffersForOrder(orderId: string): OfferRecord[];
  updateOfferStatus(
    offerId: string,
    expectedStatus: OfferStatus,
    nextStatus: OfferStatus
  ): OfferRecord | null;
  supersedeOtherPendingOffersForOrder(orderId: string, winningOfferId: string): number;
  expirePendingOffersForRider(riderId: string): OfferRecord[];

  // Payments & Webhooks
  recordWebhookEventIfNew(eventId: string, eventType: string, payloadHash: string): boolean;
  createPayment(input: {
    id: string;
    order_id: string;
    provider_event_id: string;
    amount: number;
    status: PaymentStatus;
    raw_type: string;
  }): PaymentRecord;
  getPaymentsByOrder(orderId: string): PaymentRecord[];

  // Durable Dispatch Queue
  enqueueDispatchJob(job: DispatchJob): void;
  claimNextDispatchJob(nowMs: number): DispatchJob | null;
  completeDispatchJob(jobId: string): void;
  failDispatchJob(jobId: string, errMessage: string, retryAfterMs?: number): void;
  countPendingDispatchJobs(): number;

  // Metrics
  getOrderCountsByStatus(): Record<string, number>;
  countOnlineRiders(cutoffMs: number): number;
  countActivePendingOffers(nowMs: number): number;
}

const SQLITE_SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS restaurants (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  avg_prep_seconds INTEGER NOT NULL DEFAULT 600,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS riders (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  capacity INTEGER NOT NULL DEFAULT 2,
  status TEXT NOT NULL DEFAULT 'OFFLINE',
  lat REAL,
  lng REAL,
  heading REAL,
  speed_mps REAL,
  last_seen_at INTEGER,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL,
  restaurant_id TEXT NOT NULL,
  rider_id TEXT,
  status TEXT NOT NULL,
  payment_status TEXT NOT NULL DEFAULT 'PENDING',
  dispatch_status TEXT NOT NULL DEFAULT 'IDLE',
  items_json TEXT NOT NULL,
  total REAL NOT NULL,
  currency TEXT NOT NULL DEFAULT 'INR',
  pickup_lat REAL NOT NULL,
  pickup_lng REAL NOT NULL,
  dropoff_lat REAL NOT NULL,
  dropoff_lng REAL NOT NULL,
  notes TEXT,
  surge_multiplier REAL NOT NULL DEFAULT 1.0,
  eta_seconds INTEGER,
  eta_updated_at TEXT,
  placed_at TEXT NOT NULL,
  accepted_at TEXT,
  ready_at TEXT,
  assigned_at TEXT,
  picked_up_at TEXT,
  delivered_at TEXT,
  cancelled_at TEXT,
  cancel_reason TEXT,
  idempotency_key TEXT,
  request_hash TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_idempotency
  ON orders(customer_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS idx_orders_rider_status ON orders(rider_id, status);
CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id, created_at);

CREATE TABLE IF NOT EXISTS order_events (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  reason TEXT,
  metadata_json TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_order_events_order ON order_events(order_id, created_at);

CREATE TABLE IF NOT EXISTS offers (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  rider_id TEXT NOT NULL,
  status TEXT NOT NULL,
  distance_m REAL NOT NULL,
  score REAL NOT NULL,
  surge_multiplier REAL NOT NULL DEFAULT 1.0,
  batched_with_order_id TEXT,
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  responded_at TEXT,
  FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE,
  FOREIGN KEY (rider_id) REFERENCES riders(id) ON DELETE CASCADE
);

-- Guarantees at the database level that an order can never have two concurrent PENDING offers.
CREATE UNIQUE INDEX IF NOT EXISTS idx_one_pending_offer_per_order
  ON offers(order_id)
  WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS idx_offers_rider_status ON offers(rider_id, status, expires_at);
CREATE INDEX IF NOT EXISTS idx_offers_order ON offers(order_id, created_at);

CREATE TABLE IF NOT EXISTS webhook_events (
  event_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  received_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS payments (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  provider_event_id TEXT NOT NULL UNIQUE,
  amount REAL NOT NULL,
  status TEXT NOT NULL,
  raw_type TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_payments_order ON payments(order_id);

CREATE TABLE IF NOT EXISTS dispatch_jobs (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 1,
  excluded_rider_ids_json TEXT NOT NULL DEFAULT '[]',
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  run_after INTEGER NOT NULL,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dispatch_jobs_pending ON dispatch_jobs(status, run_after);
`;

function mapOrderRow(row: Record<string, unknown> | undefined): OrderRecord | null {
  if (!row) return null;
  return {
    id: String(row.id),
    customer_id: String(row.customer_id),
    restaurant_id: String(row.restaurant_id),
    rider_id: row.rider_id == null ? null : String(row.rider_id),
    status: String(row.status) as OrderStatus,
    payment_status: String(row.payment_status) as PaymentStatus,
    dispatch_status: String(row.dispatch_status) as OrderRecord['dispatch_status'],
    items: JSON.parse(String(row.items_json)) as OrderItem[],
    total: Number(row.total),
    currency: String(row.currency),
    pickup_lat: Number(row.pickup_lat),
    pickup_lng: Number(row.pickup_lng),
    dropoff_lat: Number(row.dropoff_lat),
    dropoff_lng: Number(row.dropoff_lng),
    notes: row.notes == null ? null : String(row.notes),
    surge_multiplier: Number(row.surge_multiplier),
    eta_seconds: row.eta_seconds == null ? null : Number(row.eta_seconds),
    eta_updated_at: row.eta_updated_at == null ? null : String(row.eta_updated_at),
    placed_at: String(row.placed_at),
    accepted_at: row.accepted_at == null ? null : String(row.accepted_at),
    ready_at: row.ready_at == null ? null : String(row.ready_at),
    assigned_at: row.assigned_at == null ? null : String(row.assigned_at),
    picked_up_at: row.picked_up_at == null ? null : String(row.picked_up_at),
    delivered_at: row.delivered_at == null ? null : String(row.delivered_at),
    cancelled_at: row.cancelled_at == null ? null : String(row.cancelled_at),
    cancel_reason: row.cancel_reason == null ? null : String(row.cancel_reason),
    idempotency_key: row.idempotency_key == null ? null : String(row.idempotency_key),
    request_hash: row.request_hash == null ? null : String(row.request_hash),
    version: Number(row.version),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at)
  };
}

function mapOfferRow(row: Record<string, unknown> | undefined): OfferRecord | null {
  if (!row) return null;
  return {
    id: String(row.id),
    order_id: String(row.order_id),
    rider_id: String(row.rider_id),
    status: String(row.status) as OfferStatus,
    distance_m: Number(row.distance_m),
    score: Number(row.score),
    surge_multiplier: Number(row.surge_multiplier),
    batched_with_order_id: row.batched_with_order_id == null ? null : String(row.batched_with_order_id),
    expires_at: Number(row.expires_at),
    created_at: String(row.created_at),
    responded_at: row.responded_at == null ? null : String(row.responded_at)
  };
}

function mapRiderRow(row: Record<string, unknown> | undefined): RiderRecord | null {
  if (!row) return null;
  return {
    id: String(row.id),
    name: String(row.name),
    capacity: Number(row.capacity),
    status: String(row.status) as RiderStatus,
    lat: row.lat == null ? null : Number(row.lat),
    lng: row.lng == null ? null : Number(row.lng),
    heading: row.heading == null ? null : Number(row.heading),
    speed_mps: row.speed_mps == null ? null : Number(row.speed_mps),
    last_seen_at: row.last_seen_at == null ? null : Number(row.last_seen_at),
    created_at: String(row.created_at)
  };
}

function mapEventRow(row: Record<string, unknown>): OrderEventRecord {
  return {
    id: String(row.id),
    order_id: String(row.order_id),
    from_status: row.from_status == null ? null : (String(row.from_status) as OrderStatus),
    to_status: String(row.to_status) as OrderStatus,
    actor_id: String(row.actor_id),
    actor_role: String(row.actor_role) as Role | 'system',
    reason: row.reason == null ? null : String(row.reason),
    metadata: row.metadata_json == null ? null : (JSON.parse(String(row.metadata_json)) as Record<string, unknown>),
    created_at: String(row.created_at)
  };
}

export function createSqliteDb(sqlitePath: string): DbContext {
  if (sqlitePath !== ':memory:') {
    const dir = path.dirname(path.resolve(sqlitePath));
    fs.mkdirSync(dir, { recursive: true });
  }

  const raw = new DatabaseSync(sqlitePath);
  raw.exec(SQLITE_SCHEMA);

  let txDepth = 0;

  const transaction = <T>(fn: () => T): T => {
    if (txDepth > 0) {
      return fn();
    }
    raw.exec('BEGIN IMMEDIATE');
    txDepth += 1;
    try {
      const result = fn();
      raw.exec('COMMIT');
      return result;
    } catch (err) {
      raw.exec('ROLLBACK');
      throw err;
    } finally {
      txDepth -= 1;
    }
  };

  return {
    driver: 'sqlite',

    close() {
      raw.close();
    },

    transaction,

    createUser(user) {
      const createdAt = new Date().toISOString();
      raw
        .prepare(
          `INSERT INTO users (id, email, password_hash, role, name, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(user.id, user.email.toLowerCase(), user.password_hash, user.role, user.name, createdAt);
      return { ...user, email: user.email.toLowerCase(), created_at: createdAt };
    },

    getUserById(id) {
      const row = raw.prepare('SELECT * FROM users WHERE id = ?').get(id) as
        | Record<string, unknown>
        | undefined;
      return row ? (row as unknown as UserRecord) : null;
    },

    getUserByEmail(email) {
      const row = raw.prepare('SELECT * FROM users WHERE email = ?').get(email.toLowerCase()) as
        | Record<string, unknown>
        | undefined;
      return row ? (row as unknown as UserRecord) : null;
    },

    createRestaurant(r) {
      const createdAt = new Date().toISOString();
      raw
        .prepare(
          `INSERT INTO restaurants (id, owner_id, name, lat, lng, avg_prep_seconds, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(r.id, r.owner_id, r.name, r.lat, r.lng, r.avg_prep_seconds, createdAt);
      return { ...r, created_at: createdAt };
    },

    getRestaurantById(id) {
      const row = raw.prepare('SELECT * FROM restaurants WHERE id = ?').get(id) as
        | Record<string, unknown>
        | undefined;
      return row ? (row as unknown as RestaurantRecord) : null;
    },

    getRestaurantByOwner(ownerId) {
      const row = raw.prepare('SELECT * FROM restaurants WHERE owner_id = ? LIMIT 1').get(ownerId) as
        | Record<string, unknown>
        | undefined;
      return row ? (row as unknown as RestaurantRecord) : null;
    },

    listRestaurants(limit = 100) {
      return raw
        .prepare('SELECT * FROM restaurants ORDER BY created_at DESC LIMIT ?')
        .all(limit) as unknown as RestaurantRecord[];
    },

    createRider(r) {
      const createdAt = new Date().toISOString();
      raw
        .prepare(
          `INSERT INTO riders (id, name, capacity, status, lat, lng, heading, speed_mps, last_seen_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          r.id,
          r.name,
          r.capacity,
          r.status,
          r.lat,
          r.lng,
          r.heading,
          r.speed_mps,
          r.last_seen_at,
          createdAt
        );
      return { ...r, created_at: createdAt };
    },

    getRiderById(id) {
      return mapRiderRow(
        raw.prepare('SELECT * FROM riders WHERE id = ?').get(id) as Record<string, unknown> | undefined
      );
    },

    listRiders() {
      return (raw.prepare('SELECT * FROM riders').all() as Record<string, unknown>[]).map(
        (r) => mapRiderRow(r)!
      );
    },

    updateRiderLocation(riderId, loc) {
      const res = raw
        .prepare(
          `UPDATE riders
           SET lat = ?, lng = ?, heading = ?, speed_mps = ?, last_seen_at = ?, status = ?
           WHERE id = ?`
        )
        .run(loc.lat, loc.lng, loc.heading, loc.speed_mps, loc.last_seen_at, loc.status, riderId);
      if (Number(res.changes) === 0) return null;
      return this.getRiderById(riderId);
    },

    markRiderOffline(riderId) {
      raw.prepare(`UPDATE riders SET status = 'OFFLINE' WHERE id = ?`).run(riderId);
    },

    findStaleOnlineRiders(cutoffMs) {
      const rows = raw
        .prepare(
          `SELECT * FROM riders
           WHERE status = 'ONLINE' AND (last_seen_at IS NULL OR last_seen_at < ?)`
        )
        .all(cutoffMs) as Record<string, unknown>[];
      return rows.map((r) => mapRiderRow(r)!);
    },

    countRiderActiveOrders(riderId) {
      const row = raw
        .prepare(
          `SELECT COUNT(*) AS cnt FROM orders
           WHERE rider_id = ? AND status IN ('READY', 'PICKED_UP')`
        )
        .get(riderId) as { cnt: number };
      return Number(row.cnt);
    },

    countRiderActivePendingOffers(riderId, nowMs) {
      const row = raw
        .prepare(
          `SELECT COUNT(*) AS cnt FROM offers
           WHERE rider_id = ? AND status = 'PENDING' AND expires_at > ?`
        )
        .get(riderId, nowMs) as { cnt: number };
      return Number(row.cnt);
    },

    listRiderActiveOrders(riderId) {
      const rows = raw
        .prepare(
          `SELECT * FROM orders
           WHERE rider_id = ? AND status IN ('READY', 'PICKED_UP')
           ORDER BY created_at ASC`
        )
        .all(riderId) as Record<string, unknown>[];
      return rows.map((r) => mapOrderRow(r)!);
    },

    createOrder(input) {
      const now = new Date().toISOString();
      raw
        .prepare(
          `INSERT INTO orders (
            id, customer_id, restaurant_id, rider_id, status, payment_status, dispatch_status,
            items_json, total, currency, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng,
            notes, surge_multiplier, eta_seconds, eta_updated_at,
            placed_at, idempotency_key, request_hash, version, created_at, updated_at
          ) VALUES (?, ?, ?, NULL, 'PLACED', 'PENDING', 'IDLE', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
        )
        .run(
          input.id,
          input.customer_id,
          input.restaurant_id,
          JSON.stringify(input.items),
          input.total,
          input.currency,
          input.pickup_lat,
          input.pickup_lng,
          input.dropoff_lat,
          input.dropoff_lng,
          input.notes,
          input.surge_multiplier,
          input.eta_seconds,
          input.eta_seconds !== null ? now : null,
          now,
          input.idempotency_key,
          input.request_hash,
          now,
          now
        );
      return this.getOrderById(input.id)!;
    },

    getOrderById(id) {
      return mapOrderRow(
        raw.prepare('SELECT * FROM orders WHERE id = ?').get(id) as Record<string, unknown> | undefined
      );
    },

    getOrderByIdempotencyKey(customerId, key) {
      return mapOrderRow(
        raw
          .prepare('SELECT * FROM orders WHERE customer_id = ? AND idempotency_key = ?')
          .get(customerId, key) as Record<string, unknown> | undefined
      );
    },

    listOrdersByStatus(statuses, limit = 200) {
      if (statuses.length === 0) return [];
      const placeholders = statuses.map(() => '?').join(',');
      const rows = raw
        .prepare(`SELECT * FROM orders WHERE status IN (${placeholders}) ORDER BY created_at DESC LIMIT ?`)
        .all(...statuses, limit) as Record<string, unknown>[];
      return rows.map((r) => mapOrderRow(r)!);
    },

    listActiveOrders(limit = 500) {
      return this.listOrdersByStatus(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP'], limit);
    },

    listRecentOrders(limit = 50) {
      const rows = raw
        .prepare('SELECT * FROM orders ORDER BY created_at DESC LIMIT ?')
        .all(limit) as Record<string, unknown>[];
      return rows.map((r) => mapOrderRow(r)!);
    },

    listOrdersForCustomer(customerId, limit = 20) {
      const rows = raw
        .prepare('SELECT * FROM orders WHERE customer_id = ? ORDER BY created_at DESC LIMIT ?')
        .all(customerId, limit) as Record<string, unknown>[];
      return rows.map((r) => mapOrderRow(r)!);
    },

    updateOrderStatus(orderId, expectedStatus, nextStatus, patch = {}) {
      const now = new Date().toISOString();
      const setParts = ['status = ?', 'version = version + 1', 'updated_at = ?'];
      const values: (string | number | null)[] = [nextStatus, now];

      if (nextStatus === 'ACCEPTED') {
        setParts.push('accepted_at = ?');
        values.push(now);
      } else if (nextStatus === 'READY') {
        setParts.push('ready_at = ?');
        values.push(now);
      } else if (nextStatus === 'PICKED_UP') {
        setParts.push('picked_up_at = ?');
        values.push(now);
      } else if (nextStatus === 'DELIVERED') {
        setParts.push('delivered_at = ?');
        values.push(now);
      } else if (nextStatus === 'CANCELLED') {
        setParts.push('cancelled_at = ?');
        values.push(now);
      }

      if (patch.rider_id !== undefined) {
        setParts.push('rider_id = ?');
        values.push(patch.rider_id);
      }
      if (patch.dispatch_status !== undefined) {
        setParts.push('dispatch_status = ?');
        values.push(patch.dispatch_status);
      }
      if (patch.cancel_reason !== undefined) {
        setParts.push('cancel_reason = ?');
        values.push(patch.cancel_reason);
      }
      if (patch.payment_status !== undefined) {
        setParts.push('payment_status = ?');
        values.push(patch.payment_status);
      }
      if (patch.eta_seconds !== undefined) {
        setParts.push('eta_seconds = ?', 'eta_updated_at = ?');
        values.push(patch.eta_seconds, patch.eta_seconds !== null ? now : null);
      }

      values.push(orderId, expectedStatus);
      const res = raw
        .prepare(`UPDATE orders SET ${setParts.join(', ')} WHERE id = ? AND status = ?`)
        .run(...values);
      if (Number(res.changes) === 0) return null;
      return this.getOrderById(orderId);
    },

    updateOrderDispatchStatus(orderId, status) {
      raw
        .prepare('UPDATE orders SET dispatch_status = ?, updated_at = ? WHERE id = ?')
        .run(status, new Date().toISOString(), orderId);
    },

    updateOrderSurgeAndEta(orderId, surgeMultiplier, etaSeconds) {
      const now = new Date().toISOString();
      raw
        .prepare(
          'UPDATE orders SET surge_multiplier = ?, eta_seconds = ?, eta_updated_at = ?, updated_at = ? WHERE id = ?'
        )
        .run(surgeMultiplier, etaSeconds, etaSeconds !== null ? now : null, now, orderId);
    },

    updateOrderEta(orderId, etaSeconds) {
      const now = new Date().toISOString();
      raw
        .prepare('UPDATE orders SET eta_seconds = ?, eta_updated_at = ?, updated_at = ? WHERE id = ?')
        .run(etaSeconds, etaSeconds !== null ? now : null, now, orderId);
    },

    assignRiderToOrderAtomic(orderId, riderId) {
      const now = new Date().toISOString();
      const res = raw
        .prepare(
          `UPDATE orders
           SET rider_id = ?, dispatch_status = 'ASSIGNED', assigned_at = ?, version = version + 1, updated_at = ?
           WHERE id = ? AND status = 'READY' AND rider_id IS NULL`
        )
        .run(riderId, now, now, orderId);
      if (Number(res.changes) === 0) return null;
      return this.getOrderById(orderId);
    },

    setOrderPaymentStatus(orderId, paymentStatus) {
      const now = new Date().toISOString();
      const res = raw
        .prepare('UPDATE orders SET payment_status = ?, version = version + 1, updated_at = ? WHERE id = ?')
        .run(paymentStatus, now, orderId);
      if (Number(res.changes) === 0) return null;
      return this.getOrderById(orderId);
    },

    appendOrderEvent(event) {
      const id = generateId('evt');
      const createdAt = new Date().toISOString();
      raw
        .prepare(
          `INSERT INTO order_events (id, order_id, from_status, to_status, actor_id, actor_role, reason, metadata_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          event.order_id,
          event.from_status,
          event.to_status,
          event.actor_id,
          event.actor_role,
          event.reason ?? null,
          event.metadata ? JSON.stringify(event.metadata) : null,
          createdAt
        );
      return {
        id,
        order_id: event.order_id,
        from_status: event.from_status,
        to_status: event.to_status,
        actor_id: event.actor_id,
        actor_role: event.actor_role,
        reason: event.reason ?? null,
        metadata: event.metadata ?? null,
        created_at: createdAt
      };
    },

    getOrderEvents(orderId) {
      const rows = raw
        .prepare('SELECT * FROM order_events WHERE order_id = ? ORDER BY created_at ASC, rowid ASC')
        .all(orderId) as Record<string, unknown>[];
      return rows.map(mapEventRow);
    },

    createOffer(input) {
      const now = new Date().toISOString();
      raw
        .prepare(
          `INSERT INTO offers (
            id, order_id, rider_id, status, distance_m, score, surge_multiplier, batched_with_order_id, expires_at, created_at
          ) VALUES (?, ?, ?, 'PENDING', ?, ?, ?, ?, ?, ?)`
        )
        .run(
          input.id,
          input.order_id,
          input.rider_id,
          input.distance_m,
          input.score,
          input.surge_multiplier,
          input.batched_with_order_id,
          input.expires_at,
          now
        );
      return this.getOfferById(input.id)!;
    },

    getOfferById(offerId) {
      return mapOfferRow(
        raw.prepare('SELECT * FROM offers WHERE id = ?').get(offerId) as
          | Record<string, unknown>
          | undefined
      );
    },

    getActivePendingOfferForOrder(orderId, nowMs) {
      return mapOfferRow(
        raw
          .prepare(
            `SELECT * FROM offers WHERE order_id = ? AND status = 'PENDING' AND expires_at > ? LIMIT 1`
          )
          .get(orderId, nowMs) as Record<string, unknown> | undefined
      );
    },

    listActivePendingOffersForRider(riderId, nowMs) {
      const rows = raw
        .prepare(
          `SELECT * FROM offers
           WHERE rider_id = ? AND status = 'PENDING' AND expires_at > ?
           ORDER BY created_at ASC`
        )
        .all(riderId, nowMs) as Record<string, unknown>[];
      return rows.map((r) => mapOfferRow(r)!);
    },

    listExpiredPendingOffers(nowMs) {
      const rows = raw
        .prepare(`SELECT * FROM offers WHERE status = 'PENDING' AND expires_at <= ?`)
        .all(nowMs) as Record<string, unknown>[];
      return rows.map((r) => mapOfferRow(r)!);
    },

    listOffersForOrder(orderId) {
      const rows = raw
        .prepare('SELECT * FROM offers WHERE order_id = ? ORDER BY created_at ASC')
        .all(orderId) as Record<string, unknown>[];
      return rows.map((r) => mapOfferRow(r)!);
    },

    updateOfferStatus(offerId, expectedStatus, nextStatus) {
      const now = new Date().toISOString();
      const res = raw
        .prepare(
          `UPDATE offers SET status = ?, responded_at = ? WHERE id = ? AND status = ?`
        )
        .run(nextStatus, now, offerId, expectedStatus);
      if (Number(res.changes) === 0) return null;
      return this.getOfferById(offerId);
    },

    supersedeOtherPendingOffersForOrder(orderId, winningOfferId) {
      const now = new Date().toISOString();
      const res = raw
        .prepare(
          `UPDATE offers SET status = 'SUPERSEDED', responded_at = ?
           WHERE order_id = ? AND status = 'PENDING' AND id != ?`
        )
        .run(now, orderId, winningOfferId);
      return Number(res.changes);
    },

    expirePendingOffersForRider(riderId) {
      const rows = raw
        .prepare(`SELECT * FROM offers WHERE rider_id = ? AND status = 'PENDING'`)
        .all(riderId) as Record<string, unknown>[];
      if (rows.length === 0) return [];
      const now = new Date().toISOString();
      raw
        .prepare(
          `UPDATE offers SET status = 'EXPIRED', responded_at = ? WHERE rider_id = ? AND status = 'PENDING'`
        )
        .run(now, riderId);
      return rows.map((r) => ({ ...mapOfferRow(r)!, status: 'EXPIRED' as OfferStatus, responded_at: now }));
    },

    recordWebhookEventIfNew(eventId, eventType, payloadHash) {
      const res = raw
        .prepare(
          `INSERT OR IGNORE INTO webhook_events (event_id, event_type, payload_hash, received_at)
           VALUES (?, ?, ?, ?)`
        )
        .run(eventId, eventType, payloadHash, new Date().toISOString());
      return Number(res.changes) > 0;
    },

    createPayment(input) {
      const createdAt = new Date().toISOString();
      raw
        .prepare(
          `INSERT INTO payments (id, order_id, provider_event_id, amount, status, raw_type, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          input.id,
          input.order_id,
          input.provider_event_id,
          input.amount,
          input.status,
          input.raw_type,
          createdAt
        );
      return { ...input, created_at: createdAt };
    },

    getPaymentsByOrder(orderId) {
      return raw
        .prepare('SELECT * FROM payments WHERE order_id = ? ORDER BY created_at DESC')
        .all(orderId) as unknown as PaymentRecord[];
    },

    enqueueDispatchJob(job) {
      const now = new Date().toISOString();
      raw
        .prepare(
          `INSERT INTO dispatch_jobs (id, order_id, attempt, excluded_rider_ids_json, reason, status, run_after, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'PENDING', ?, ?, ?)`
        )
        .run(
          job.id,
          job.order_id,
          job.attempt,
          JSON.stringify(job.excluded_rider_ids),
          job.reason,
          job.run_after,
          now,
          now
        );
    },

    claimNextDispatchJob(nowMs) {
      return transaction(() => {
        const row = raw
          .prepare(
            `SELECT * FROM dispatch_jobs
             WHERE status = 'PENDING' AND run_after <= ?
             ORDER BY run_after ASC, created_at ASC
             LIMIT 1`
          )
          .get(nowMs) as Record<string, unknown> | undefined;
        if (!row) return null;
        raw
          .prepare(`UPDATE dispatch_jobs SET status = 'PROCESSING', updated_at = ? WHERE id = ?`)
          .run(new Date().toISOString(), String(row.id));
        return {
          id: String(row.id),
          order_id: String(row.order_id),
          attempt: Number(row.attempt),
          excluded_rider_ids: JSON.parse(String(row.excluded_rider_ids_json)) as string[],
          reason: String(row.reason),
          run_after: Number(row.run_after)
        };
      });
    },

    completeDispatchJob(jobId) {
      raw
        .prepare(`UPDATE dispatch_jobs SET status = 'DONE', updated_at = ? WHERE id = ?`)
        .run(new Date().toISOString(), jobId);
    },

    failDispatchJob(jobId, errMessage, retryAfterMs) {
      const now = new Date().toISOString();
      if (retryAfterMs !== undefined) {
        raw
          .prepare(
            `UPDATE dispatch_jobs SET status = 'PENDING', last_error = ?, run_after = ?, updated_at = ? WHERE id = ?`
          )
          .run(errMessage, retryAfterMs, now, jobId);
      } else {
        raw
          .prepare(
            `UPDATE dispatch_jobs SET status = 'DEAD', last_error = ?, updated_at = ? WHERE id = ?`
          )
          .run(errMessage, now, jobId);
      }
    },

    countPendingDispatchJobs() {
      const row = raw
        .prepare(`SELECT COUNT(*) AS cnt FROM dispatch_jobs WHERE status IN ('PENDING', 'PROCESSING')`)
        .get() as { cnt: number };
      return Number(row.cnt);
    },

    getOrderCountsByStatus() {
      const rows = raw
        .prepare('SELECT status, COUNT(*) AS cnt FROM orders GROUP BY status')
        .all() as Array<{ status: string; cnt: number }>;
      const counts: Record<string, number> = {
        PLACED: 0,
        ACCEPTED: 0,
        READY: 0,
        PICKED_UP: 0,
        DELIVERED: 0,
        CANCELLED: 0
      };
      for (const r of rows) {
        counts[r.status] = Number(r.cnt);
      }
      return counts;
    },

    countOnlineRiders(cutoffMs) {
      const row = raw
        .prepare(
          `SELECT COUNT(*) AS cnt FROM riders WHERE status = 'ONLINE' AND last_seen_at IS NOT NULL AND last_seen_at >= ?`
        )
        .get(cutoffMs) as { cnt: number };
      return Number(row.cnt);
    },

    countActivePendingOffers(nowMs) {
      const row = raw
        .prepare(`SELECT COUNT(*) AS cnt FROM offers WHERE status = 'PENDING' AND expires_at > ?`)
        .get(nowMs) as { cnt: number };
      return Number(row.cnt);
    }
  };
}
