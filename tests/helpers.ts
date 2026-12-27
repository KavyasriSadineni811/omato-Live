import type { AppConfig } from '../src/config.js';
import { createApp, type TomatoApp } from '../src/app.js';
import { signToken } from '../src/utils/auth.js';
import { formatSignatureHeader } from '../src/utils/hmac.js';

export const TEST_WEBHOOK_SECRET = 'whsec_aiopen_r2_test';

export async function createTestApp(overrides: Partial<AppConfig> = {}): Promise<TomatoApp> {
  const tomato = await createApp({
    nodeEnv: 'test',
    sqlitePath: ':memory:',
    redisUrl: undefined,
    databaseUrl: undefined,
    enableEvalHooks: true,
    paymentWebhookSecret: TEST_WEBHOOK_SECRET,
    rateLimitEnabled: false,
    dispatchPollMs: 40,
    sweeperIntervalMs: 100,
    offerTimeoutMs: 30_000,
    riderSilenceMs: 60_000,
    ...overrides
  });
  tomato.startWorkers();
  return tomato;
}

export async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs = 5000,
  intervalMs = 30
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

export function createAdminToken(tomato: TomatoApp): string {
  return signToken({ sub: 'adm_test', role: 'admin', name: 'Test Admin' }, tomato.config.jwtSecret);
}

export async function sendSignedPaymentWebhook(
  tomato: TomatoApp,
  payload: { id: string; type: 'payment.succeeded' | 'payment.failed'; data: { order_id: string; amount: number } },
  options: { secret?: string; timestamp?: number; rawBodyOverride?: string; signBodyOverride?: string } = {}
) {
  const rawBody = options.rawBodyOverride ?? JSON.stringify(payload);
  const signBody = options.signBodyOverride ?? rawBody;
  const ts = options.timestamp ?? Math.floor(Date.now() / 1000);
  const sig = formatSignatureHeader(options.secret ?? TEST_WEBHOOK_SECRET, ts, signBody);

  return tomato.app.inject({
    method: 'POST',
    url: '/api/payments/webhook',
    headers: {
      'content-type': 'application/json',
      'x-signature': sig
    },
    payload: rawBody
  });
}

export async function seedEvalActors(
  tomato: TomatoApp,
  input: {
    riders: number;
    restaurants: number;
    customers: number;
    near?: { lat: number; lng: number };
    rider_capacity?: number;
  }
) {
  const res = await tomato.app.inject({
    method: 'POST',
    url: '/api/eval/actors',
    payload: {
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 2,
      ...input
    }
  });
  return res.json() as {
    riders: Array<{ id: string; token: string; capacity: number }>;
    restaurants: Array<{ id: string; token: string }>;
    customers: Array<{ id: string; token: string }>;
  };
}
