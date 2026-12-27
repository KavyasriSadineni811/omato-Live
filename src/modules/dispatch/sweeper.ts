import type { AppConfig } from '../../config.js';
import type { RiderService } from '../riders/service.js';

/** Background sweeper for 30s offer expirations and 60s silent-rider eviction. */
export class DispatchSweeper {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private ticking = false;

  constructor(
    private readonly riderService: RiderService,
    private readonly config: AppConfig
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.config.sweeperIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.riderService.expireAndRedispatchDueOffers();
      await this.riderService.sweepSilentRiders();
    } finally {
      this.ticking = false;
    }
  }
}
