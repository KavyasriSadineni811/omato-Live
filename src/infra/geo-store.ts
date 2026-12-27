import type { Redis } from 'ioredis';
import { gridCellId, haversineDistanceMeters } from '../utils/geo.js';

export interface RiderLocationEntry {
  rider_id: string;
  lat: number;
  lng: number;
  heading: number | null;
  speed_mps: number | null;
  last_seen_at: number;
}

export interface GeoCandidate {
  rider_id: string;
  lat: number;
  lng: number;
  distance_m: number;
  heading: number | null;
  speed_mps: number | null;
  last_seen_at: number;
}

export interface GeoStore {
  readonly driver: 'memory' | 'redis';
  upsertRiderLocation(entry: RiderLocationEntry): Promise<void>;
  removeRider(riderId: string): Promise<void>;
  getRiderLocation(riderId: string, maxAgeMs: number): Promise<RiderLocationEntry | null>;
  findNearby(
    lat: number,
    lng: number,
    radiusKm: number,
    maxAgeMs: number,
    limit?: number
  ): Promise<GeoCandidate[]>;
  pruneStale(maxAgeMs: number): Promise<string[]>;
  close(): Promise<void>;
}

/** High-performance grid-indexed in-memory spatial store (used when Redis is not configured). */
export class InMemoryGeoStore implements GeoStore {
  readonly driver = 'memory' as const;
  private readonly riders = new Map<string, RiderLocationEntry>();
  private readonly riderCell = new Map<string, string>();
  private readonly cells = new Map<string, Set<string>>();
  private readonly cellSizeDeg = 0.01; // ~1.1 km

  async upsertRiderLocation(entry: RiderLocationEntry): Promise<void> {
    const newCell = gridCellId(entry.lat, entry.lng, this.cellSizeDeg);
    const oldCell = this.riderCell.get(entry.rider_id);
    if (oldCell && oldCell !== newCell) {
      const set = this.cells.get(oldCell);
      set?.delete(entry.rider_id);
      if (set && set.size === 0) this.cells.delete(oldCell);
    }
    this.riders.set(entry.rider_id, { ...entry });
    this.riderCell.set(entry.rider_id, newCell);
    let cellSet = this.cells.get(newCell);
    if (!cellSet) {
      cellSet = new Set();
      this.cells.set(newCell, cellSet);
    }
    cellSet.add(entry.rider_id);
  }

  async removeRider(riderId: string): Promise<void> {
    const cell = this.riderCell.get(riderId);
    if (cell) {
      const set = this.cells.get(cell);
      set?.delete(riderId);
      if (set && set.size === 0) this.cells.delete(cell);
      this.riderCell.delete(riderId);
    }
    this.riders.delete(riderId);
  }

  async getRiderLocation(riderId: string, maxAgeMs: number): Promise<RiderLocationEntry | null> {
    const entry = this.riders.get(riderId);
    if (!entry) return null;
    if (Date.now() - entry.last_seen_at > maxAgeMs) return null;
    return { ...entry };
  }

  async findNearby(
    lat: number,
    lng: number,
    radiusKm: number,
    maxAgeMs: number,
    limit = 50
  ): Promise<GeoCandidate[]> {
    const now = Date.now();
    const radiusM = radiusKm * 1000;
    const latDegSpan = radiusKm / 111.0;
    const lngDegSpan = radiusKm / Math.max(10, 111.0 * Math.cos((lat * Math.PI) / 180));

    const minRow = Math.floor((lat - latDegSpan) / this.cellSizeDeg);
    const maxRow = Math.floor((lat + latDegSpan) / this.cellSizeDeg);
    const minCol = Math.floor((lng - lngDegSpan) / this.cellSizeDeg);
    const maxCol = Math.floor((lng + lngDegSpan) / this.cellSizeDeg);

    const results: GeoCandidate[] = [];
    for (let r = minRow; r <= maxRow; r++) {
      for (let c = minCol; c <= maxCol; c++) {
        const ids = this.cells.get(`${r}:${c}`);
        if (!ids) continue;
        for (const id of ids) {
          const entry = this.riders.get(id);
          if (!entry) continue;
          if (now - entry.last_seen_at > maxAgeMs) continue;
          const dist = haversineDistanceMeters({ lat, lng }, { lat: entry.lat, lng: entry.lng });
          if (dist <= radiusM) {
            results.push({
              rider_id: entry.rider_id,
              lat: entry.lat,
              lng: entry.lng,
              distance_m: Math.round(dist),
              heading: entry.heading,
              speed_mps: entry.speed_mps,
              last_seen_at: entry.last_seen_at
            });
          }
        }
      }
    }

    results.sort((a, b) => a.distance_m - b.distance_m);
    return results.slice(0, limit);
  }

  async pruneStale(maxAgeMs: number): Promise<string[]> {
    const cutoff = Date.now() - maxAgeMs;
    const stale: string[] = [];
    for (const [id, entry] of this.riders.entries()) {
      if (entry.last_seen_at < cutoff) {
        stale.push(id);
      }
    }
    for (const id of stale) {
      await this.removeRider(id);
    }
    return stale;
  }

  async close(): Promise<void> {
    this.riders.clear();
    this.riderCell.clear();
    this.cells.clear();
  }
}

/** Redis GEO + heartbeat sorted set store for multi-instance production deployments. */
export class RedisGeoStore implements GeoStore {
  readonly driver = 'redis' as const;
  private readonly geoKey = 'tomato:riders:geo';
  private readonly heartbeatKey = 'tomato:riders:heartbeat';
  private readonly metaPrefix = 'tomato:rider:meta:';

  constructor(private readonly redis: Redis) {}

  async upsertRiderLocation(entry: RiderLocationEntry): Promise<void> {
    const pipe = this.redis.pipeline();
    pipe.geoadd(this.geoKey, entry.lng, entry.lat, entry.rider_id);
    pipe.zadd(this.heartbeatKey, entry.last_seen_at, entry.rider_id);
    pipe.hset(`${this.metaPrefix}${entry.rider_id}`, {
      lat: String(entry.lat),
      lng: String(entry.lng),
      heading: entry.heading === null ? '' : String(entry.heading),
      speed_mps: entry.speed_mps === null ? '' : String(entry.speed_mps),
      last_seen_at: String(entry.last_seen_at)
    });
    pipe.expire(`${this.metaPrefix}${entry.rider_id}`, 300);
    await pipe.exec();
  }

  async removeRider(riderId: string): Promise<void> {
    const pipe = this.redis.pipeline();
    pipe.zrem(this.geoKey, riderId);
    pipe.zrem(this.heartbeatKey, riderId);
    pipe.del(`${this.metaPrefix}${riderId}`);
    await pipe.exec();
  }

  async getRiderLocation(riderId: string, maxAgeMs: number): Promise<RiderLocationEntry | null> {
    const meta = await this.redis.hgetall(`${this.metaPrefix}${riderId}`);
    if (!meta || !meta.lat || !meta.lng || !meta.last_seen_at) return null;
    const lastSeen = Number(meta.last_seen_at);
    if (Date.now() - lastSeen > maxAgeMs) return null;
    return {
      rider_id: riderId,
      lat: Number(meta.lat),
      lng: Number(meta.lng),
      heading: meta.heading ? Number(meta.heading) : null,
      speed_mps: meta.speed_mps ? Number(meta.speed_mps) : null,
      last_seen_at: lastSeen
    };
  }

  async findNearby(
    lat: number,
    lng: number,
    radiusKm: number,
    maxAgeMs: number,
    limit = 50
  ): Promise<GeoCandidate[]> {
    const raw = (await this.redis.geosearch(
      this.geoKey,
      'FROMLONLAT',
      lng,
      lat,
      'BYRADIUS',
      radiusKm,
      'km',
      'ASC',
      'COUNT',
      limit * 2,
      'WITHDIST',
      'WITHCOORD'
    )) as Array<[string, string, [string, string]]>;

    if (!Array.isArray(raw) || raw.length === 0) return [];
    const now = Date.now();
    const pipe = this.redis.pipeline();
    for (const item of raw) {
      pipe.hgetall(`${this.metaPrefix}${item[0]}`);
    }
    const metaResults = await pipe.exec();
    const candidates: GeoCandidate[] = [];

    for (let i = 0; i < raw.length; i++) {
      const [riderId, distKmStr, coords] = raw[i];
      const meta = (metaResults?.[i]?.[1] ?? {}) as Record<string, string>;
      const lastSeen = meta.last_seen_at ? Number(meta.last_seen_at) : 0;
      if (!lastSeen || now - lastSeen > maxAgeMs) continue;
      candidates.push({
        rider_id: riderId,
        lng: Number(coords[0]),
        lat: Number(coords[1]),
        distance_m: Math.round(Number(distKmStr) * 1000),
        heading: meta.heading ? Number(meta.heading) : null,
        speed_mps: meta.speed_mps ? Number(meta.speed_mps) : null,
        last_seen_at: lastSeen
      });
      if (candidates.length >= limit) break;
    }

    return candidates;
  }

  async pruneStale(maxAgeMs: number): Promise<string[]> {
    const cutoff = Date.now() - maxAgeMs;
    const stale = await this.redis.zrangebyscore(this.heartbeatKey, '-inf', cutoff);
    for (const id of stale) {
      await this.removeRider(id);
    }
    return stale;
  }

  async close(): Promise<void> {
    // Shared Redis connection closed by owner.
  }
}
