export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'READY'
  | 'PICKED_UP'
  | 'DELIVERED'
  | 'CANCELLED';

export type PaymentStatus = 'PENDING' | 'PAID' | 'FAILED' | 'REFUNDED';

export type OfferStatus = 'PENDING' | 'ACCEPTED' | 'REJECTED' | 'EXPIRED' | 'SUPERSEDED';

export type RiderStatus = 'ONLINE' | 'OFFLINE';

export interface LatLng {
  lat: number;
  lng: number;
}

export interface OrderItem {
  name: string;
  quantity: number;
  price: number;
}

export interface UserRecord {
  id: string;
  email: string;
  password_hash: string;
  role: Role;
  name: string;
  created_at: string;
}

export interface RestaurantRecord {
  id: string;
  owner_id: string;
  name: string;
  lat: number;
  lng: number;
  avg_prep_seconds: number;
  created_at: string;
}

export interface RiderRecord {
  id: string;
  name: string;
  capacity: number;
  status: RiderStatus;
  lat: number | null;
  lng: number | null;
  heading: number | null;
  speed_mps: number | null;
  last_seen_at: number | null;
  created_at: string;
}

export interface OrderRecord {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  dispatch_status: 'IDLE' | 'QUEUED' | 'OFFERED' | 'ASSIGNED' | 'NO_RIDER_AVAILABLE';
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
  eta_updated_at: string | null;
  placed_at: string;
  accepted_at: string | null;
  ready_at: string | null;
  assigned_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  cancel_reason: string | null;
  idempotency_key: string | null;
  request_hash: string | null;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface OrderEventRecord {
  id: string;
  order_id: string;
  from_status: OrderStatus | null;
  to_status: OrderStatus;
  actor_id: string;
  actor_role: Role | 'system';
  reason: string | null;
  metadata: Record<string, unknown> | null;
  created_at: string;
}

export interface OfferRecord {
  id: string;
  order_id: string;
  rider_id: string;
  status: OfferStatus;
  distance_m: number;
  score: number;
  surge_multiplier: number;
  batched_with_order_id: string | null;
  expires_at: number;
  created_at: string;
  responded_at: string | null;
}

export interface PaymentRecord {
  id: string;
  order_id: string;
  provider_event_id: string;
  amount: number;
  status: PaymentStatus;
  raw_type: string;
  created_at: string;
}

export interface DispatchJob {
  id: string;
  order_id: string;
  attempt: number;
  excluded_rider_ids: string[];
  reason: string;
  run_after: number;
}

export interface AuthPayload {
  sub: string;
  role: Role;
  name?: string;
  iat?: number;
  exp?: number;
}

export interface DelayClassification {
  reason:
    | 'ON_TIME'
    | 'PAYMENT_PENDING'
    | 'RESTAURANT_PREP_DELAY'
    | 'RIDER_ASSIGNMENT_DELAY'
    | 'RIDER_OFFLINE_OR_STALE'
    | 'TRANSIT_DELAY'
    | 'ORDER_CANCELLED'
    | 'DELIVERED';
  severity: 'NONE' | 'LOW' | 'MEDIUM' | 'HIGH';
  delay_minutes: number;
  evidence: string[];
  recommended_action: string;
  ops_queue: string;
}

/** Strict state machine legal transitions (M2). */
export const ORDER_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: []
};

export const ACTIVE_ORDER_STATUSES: OrderStatus[] = ['READY', 'PICKED_UP'];

export function isLegalTransition(from: OrderStatus, to: OrderStatus): boolean {
  return ORDER_TRANSITIONS[from].includes(to);
}

export function isTerminalStatus(status: OrderStatus): boolean {
  return status === 'DELIVERED' || status === 'CANCELLED';
}
