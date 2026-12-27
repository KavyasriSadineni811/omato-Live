import { EventEmitter } from 'node:events';
import type { Redis } from 'ioredis';

export interface TrackingEvent {
  type:
    | 'snapshot'
    | 'status_changed'
    | 'payment_succeeded'
    | 'offer_sent'
    | 'rider_assigned'
    | 'rider_location'
    | 'eta_updated'
    | 'dispatch_failed';
  order_id: string;
  timestamp: string;
  data: Record<string, unknown>;
}

export type TrackingListener = (event: TrackingEvent) => void;

export interface EventBus {
  readonly driver: 'memory' | 'redis';
  publish(orderId: string, event: TrackingEvent): void;
  subscribe(orderId: string, listener: TrackingListener): () => void;
  close(): Promise<void>;
}

export class LocalEventBus implements EventBus {
  readonly driver = 'memory' as const;
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(0);
  }

  publish(orderId: string, event: TrackingEvent): void {
    this.emitter.emit(`order:${orderId}`, event);
  }

  subscribe(orderId: string, listener: TrackingListener): () => void {
    const channel = `order:${orderId}`;
    this.emitter.on(channel, listener);
    return () => {
      this.emitter.off(channel, listener);
    };
  }

  async close(): Promise<void> {
    this.emitter.removeAllListeners();
  }
}

export class RedisEventBus implements EventBus {
  readonly driver = 'redis' as const;
  private readonly local = new EventEmitter();
  private readonly channelPrefix = 'tomato:track:';

  constructor(
    private readonly pub: Redis,
    private readonly sub: Redis
  ) {
    this.local.setMaxListeners(0);
    this.sub.psubscribe(`${this.channelPrefix}*`).catch(() => {});
    this.sub.on('pmessage', (_pattern, channel, message) => {
      const orderId = channel.slice(this.channelPrefix.length);
      try {
        const parsed = JSON.parse(message) as TrackingEvent;
        this.local.emit(orderId, parsed);
      } catch {
        // Ignore malformed messages
      }
    });
  }

  publish(orderId: string, event: TrackingEvent): void {
    this.pub.publish(`${this.channelPrefix}${orderId}`, JSON.stringify(event)).catch(() => {});
  }

  subscribe(orderId: string, listener: TrackingListener): () => void {
    this.local.on(orderId, listener);
    return () => {
      this.local.off(orderId, listener);
    };
  }

  async close(): Promise<void> {
    this.local.removeAllListeners();
    try {
      await this.sub.punsubscribe(`${this.channelPrefix}*`);
    } catch {
      // Ignore during shutdown
    }
  }
}
