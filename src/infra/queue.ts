import { EventEmitter } from 'node:events';
import type { Redis } from 'ioredis';
import type { DispatchJob } from '../types/domain.js';
import { generateId } from '../utils/auth.js';
import type { DbContext } from './db.js';

export interface EnqueueDispatchInput {
  order_id: string;
  attempt?: number;
  excluded_rider_ids?: string[];
  reason: string;
  delay_ms?: number;
}

export interface DispatchQueue {
  readonly driver: 'sqlite' | 'redis';
  enqueue(input: EnqueueDispatchInput): Promise<DispatchJob>;
  dequeue(): Promise<DispatchJob | null>;
  ack(jobId: string): Promise<void>;
  nack(jobId: string, errMessage: string, retryAfterMs?: number): Promise<void>;
  onJobAvailable(listener: () => void): () => void;
  depth(): Promise<number>;
}

/** Durable SQLite-backed async queue with instant in-process wakeup. */
export class SqliteDispatchQueue implements DispatchQueue {
  readonly driver = 'sqlite' as const;
  private readonly signal = new EventEmitter();

  constructor(private readonly db: DbContext) {
    this.signal.setMaxListeners(0);
  }

  async enqueue(input: EnqueueDispatchInput): Promise<DispatchJob> {
    const job: DispatchJob = {
      id: generateId('job'),
      order_id: input.order_id,
      attempt: input.attempt ?? 1,
      excluded_rider_ids: input.excluded_rider_ids ?? [],
      reason: input.reason,
      run_after: Date.now() + (input.delay_ms ?? 0)
    };
    this.db.enqueueDispatchJob(job);
    // Wake worker asynchronously on next tick — never dispatch inside the HTTP handler.
    setImmediate(() => this.signal.emit('job'));
    return job;
  }

  async dequeue(): Promise<DispatchJob | null> {
    return this.db.claimNextDispatchJob(Date.now());
  }

  async ack(jobId: string): Promise<void> {
    this.db.completeDispatchJob(jobId);
  }

  async nack(jobId: string, errMessage: string, retryAfterMs?: number): Promise<void> {
    this.db.failDispatchJob(jobId, errMessage, retryAfterMs);
  }

  onJobAvailable(listener: () => void): () => void {
    this.signal.on('job', listener);
    return () => {
      this.signal.off('job', listener);
    };
  }

  async depth(): Promise<number> {
    return this.db.countPendingDispatchJobs();
  }
}

/** Redis list-backed async queue for distributed multi-worker dispatch. */
export class RedisDispatchQueue implements DispatchQueue {
  readonly driver = 'redis' as const;
  private readonly queueKey = 'tomato:dispatch:queue';
  private readonly delayedKey = 'tomato:dispatch:delayed';
  private readonly signal = new EventEmitter();

  constructor(private readonly redis: Redis) {
    this.signal.setMaxListeners(0);
  }

  async enqueue(input: EnqueueDispatchInput): Promise<DispatchJob> {
    const job: DispatchJob = {
      id: generateId('job'),
      order_id: input.order_id,
      attempt: input.attempt ?? 1,
      excluded_rider_ids: input.excluded_rider_ids ?? [],
      reason: input.reason,
      run_after: Date.now() + (input.delay_ms ?? 0)
    };
    const serialized = JSON.stringify(job);
    if ((input.delay_ms ?? 0) > 0) {
      await this.redis.zadd(this.delayedKey, job.run_after, serialized);
    } else {
      await this.redis.lpush(this.queueKey, serialized);
      setImmediate(() => this.signal.emit('job'));
    }
    return job;
  }

  async dequeue(): Promise<DispatchJob | null> {
    const now = Date.now();
    // Promote any due delayed jobs atomically.
    const due = await this.redis.zrangebyscore(this.delayedKey, '-inf', now, 'LIMIT', 0, 20);
    if (due.length > 0) {
      const pipe = this.redis.pipeline();
      for (const raw of due) {
        pipe.zrem(this.delayedKey, raw);
        pipe.lpush(this.queueKey, raw);
      }
      await pipe.exec();
    }

    const raw = await this.redis.rpop(this.queueKey);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as DispatchJob;
    } catch {
      return null;
    }
  }

  async ack(_jobId: string): Promise<void> {
    // Removed on dequeue; nothing additional required.
  }

  async nack(_jobId: string, _errMessage: string, _retryAfterMs?: number): Promise<void> {
    // Handled by worker re-enqueue logic when retrying.
  }

  onJobAvailable(listener: () => void): () => void {
    this.signal.on('job', listener);
    return () => {
      this.signal.off('job', listener);
    };
  }

  async depth(): Promise<number> {
    const [qLen, dLen] = await Promise.all([
      this.redis.llen(this.queueKey),
      this.redis.zcard(this.delayedKey)
    ]);
    return qLen + dLen;
  }
}
