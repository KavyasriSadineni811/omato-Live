import type { LatLng, OrderRecord } from '../types/domain.js';

const EARTH_RADIUS_M = 6_371_000;
const ROAD_TORTUOSITY_FACTOR = 1.35;

export function toRadians(deg: number): number {
  return (deg * Math.PI) / 180;
}

export function toDegrees(rad: number): number {
  return (rad * 180) / Math.PI;
}

/** Haversine great-circle distance in meters. */
export function haversineDistanceMeters(a: LatLng, b: LatLng): number {
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const lat1 = toRadians(a.lat);
  const lat2 = toRadians(b.lat);

  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h = sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLng * sinLng;
  const c = 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
  return EARTH_RADIUS_M * c;
}

/** Initial compass bearing from point a to point b in degrees [0, 360). */
export function bearingDegrees(a: LatLng, b: LatLng): number {
  const lat1 = toRadians(a.lat);
  const lat2 = toRadians(b.lat);
  const dLng = toRadians(b.lng - a.lng);
  const y = Math.sin(dLng) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  const brng = toDegrees(Math.atan2(y, x));
  return (brng + 360) % 360;
}

export function angularDifferenceDegrees(a: number, b: number): number {
  const diff = Math.abs(a - b) % 360;
  return diff > 180 ? 360 - diff : diff;
}

/** Coarse spatial grid cell key (~1.1 km x 1.1 km at equator) for surge zones & fast bucketing. */
export function gridCellId(lat: number, lng: number, cellSizeDeg = 0.01): string {
  const row = Math.floor(lat / cellSizeDeg);
  const col = Math.floor(lng / cellSizeDeg);
  return `${row}:${col}`;
}

export interface EtaResult {
  eta_seconds: number;
  eta_at: string;
  distance_to_target_m: number;
  leg: 'AWAITING_RIDER' | 'TO_PICKUP' | 'TO_DROPOFF' | 'COMPLETED' | 'CANCELLED';
  speed_mps: number;
}

export function calculateEta(
  order: Pick<
    OrderRecord,
    'status' | 'pickup_lat' | 'pickup_lng' | 'dropoff_lat' | 'dropoff_lng' | 'rider_id' | 'surge_multiplier'
  >,
  riderLocation: { lat: number; lng: number; speed_mps?: number | null } | null,
  defaultSpeedMps = 7.5
): EtaResult {
  const now = Date.now();
  if (order.status === 'DELIVERED') {
    return {
      eta_seconds: 0,
      eta_at: new Date(now).toISOString(),
      distance_to_target_m: 0,
      leg: 'COMPLETED',
      speed_mps: 0
    };
  }
  if (order.status === 'CANCELLED') {
    return {
      eta_seconds: 0,
      eta_at: new Date(now).toISOString(),
      distance_to_target_m: 0,
      leg: 'CANCELLED',
      speed_mps: 0
    };
  }

  const rawSpeed = riderLocation?.speed_mps;
  const effectiveSpeed =
    typeof rawSpeed === 'number' && Number.isFinite(rawSpeed) && rawSpeed > 0.5
      ? Math.max(3, Math.min(18, rawSpeed * 0.6 + defaultSpeedMps * 0.4))
      : defaultSpeedMps;

  // Mild traffic slowdown multiplier during surge.
  const congestionFactor = 1 + Math.min(0.4, Math.max(0, (order.surge_multiplier - 1) * 0.25));
  const pickup: LatLng = { lat: order.pickup_lat, lng: order.pickup_lng };
  const dropoff: LatLng = { lat: order.dropoff_lat, lng: order.dropoff_lng };

  const pickupToDropoffM = haversineDistanceMeters(pickup, dropoff);

  if (order.status === 'PICKED_UP' && riderLocation) {
    const distM = haversineDistanceMeters(riderLocation, dropoff);
    const travelSec = (distM * ROAD_TORTUOSITY_FACTOR * congestionFactor) / effectiveSpeed;
    const etaSeconds = Math.max(15, Math.round(travelSec + 45));
    return {
      eta_seconds: etaSeconds,
      eta_at: new Date(now + etaSeconds * 1000).toISOString(),
      distance_to_target_m: Math.round(distM),
      leg: 'TO_DROPOFF',
      speed_mps: Number(effectiveSpeed.toFixed(2))
    };
  }

  if (riderLocation) {
    const toPickupM = haversineDistanceMeters(riderLocation, pickup);
    const travelToPickup = (toPickupM * ROAD_TORTUOSITY_FACTOR * congestionFactor) / effectiveSpeed;
    const travelToDropoff = (pickupToDropoffM * ROAD_TORTUOSITY_FACTOR * congestionFactor) / effectiveSpeed;
    const prepBuffer = order.status === 'READY' ? 60 : order.status === 'ACCEPTED' ? 300 : 480;
    const etaSeconds = Math.max(60, Math.round(travelToPickup + prepBuffer + travelToDropoff + 45));
    return {
      eta_seconds: etaSeconds,
      eta_at: new Date(now + etaSeconds * 1000).toISOString(),
      distance_to_target_m: Math.round(toPickupM),
      leg: 'TO_PICKUP',
      speed_mps: Number(effectiveSpeed.toFixed(2))
    };
  }

  const travelToDropoff = (pickupToDropoffM * ROAD_TORTUOSITY_FACTOR * congestionFactor) / defaultSpeedMps;
  const dispatchWait = order.status === 'READY' ? 180 : order.status === 'ACCEPTED' ? 420 : 600;
  const etaSeconds = Math.max(120, Math.round(dispatchWait + travelToDropoff + 60));
  return {
    eta_seconds: etaSeconds,
    eta_at: new Date(now + etaSeconds * 1000).toISOString(),
    distance_to_target_m: Math.round(pickupToDropoffM),
    leg: 'AWAITING_RIDER',
    speed_mps: Number(defaultSpeedMps.toFixed(2))
  };
}

/** Move a coordinate slightly by meters (used for actor seeding & simulation). */
export function offsetLatLng(base: LatLng, northMeters: number, eastMeters: number): LatLng {
  const dLat = northMeters / 111_320;
  const dLng = eastMeters / (111_320 * Math.max(0.01, Math.cos(toRadians(base.lat))));
  return {
    lat: Number((base.lat + dLat).toFixed(6)),
    lng: Number((base.lng + dLng).toFixed(6))
  };
}
