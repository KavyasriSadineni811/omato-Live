import 'dotenv/config';

export interface AppConfig {
  port: number;
  host: string;
  nodeEnv: string;
  logLevel: string;
  jwtSecret: string;
  jwtExpiresIn: string;
  paymentWebhookSecret: string;
  webhookToleranceSeconds: number;
  enableEvalHooks: boolean;
  sqlitePath: string;
  databaseUrl?: string;
  redisUrl?: string;
  offerTimeoutMs: number;
  riderSilenceMs: number;
  dispatchMaxRadiusKm: number;
  dispatchRadiusTiersKm: number[];
  dispatchPollMs: number;
  sweeperIntervalMs: number;
  defaultCityLat: number;
  defaultCityLng: number;
  defaultRiderSpeedMps: number;
  enableBatching: boolean;
  batchPickupRadiusM: number;
  batchDropoffDetourM: number;
  rateLimitEnabled: boolean;
  rateLimitWindowMs: number;
  rateLimitMaxRequests: number;
  rateLimitLocationMaxRequests: number;
  geminiApiKey?: string;
  geminiModel: string;
  openaiApiKey?: string;
  openaiModel: string;
}

function parseBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  return ['true', '1', 'yes', 'on'].includes(value.trim().toLowerCase());
}

function parseIntEnv(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseFloatEnv(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const radiusRaw = process.env.DISPATCH_RADIUS_TIERS_KM ?? '2,5,10,20';
  const tiers = radiusRaw
    .split(',')
    .map((v) => Number.parseFloat(v.trim()))
    .filter((v) => Number.isFinite(v) && v > 0)
    .sort((a, b) => a - b);

  const base: AppConfig = {
    port: parseIntEnv(process.env.PORT, 3000),
    host: process.env.HOST ?? '0.0.0.0',
    nodeEnv: process.env.NODE_ENV ?? 'development',
    logLevel: process.env.LOG_LEVEL ?? 'info',
    jwtSecret: process.env.JWT_SECRET ?? 'tomato_live_dev_jwt_secret_change_in_production',
    jwtExpiresIn: process.env.JWT_EXPIRES_IN ?? '24h',
    paymentWebhookSecret: process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test',
    webhookToleranceSeconds: parseIntEnv(process.env.WEBHOOK_TOLERANCE_SECONDS, 300),
    enableEvalHooks: parseBool(process.env.ENABLE_EVAL_HOOKS, true),
    sqlitePath: process.env.SQLITE_PATH ?? './data/tomato.sqlite',
    databaseUrl: process.env.DATABASE_URL || undefined,
    redisUrl: process.env.REDIS_URL || undefined,
    offerTimeoutMs: parseIntEnv(process.env.OFFER_TIMEOUT_MS, 30_000),
    riderSilenceMs: parseIntEnv(process.env.RIDER_SILENCE_MS, 60_000),
    dispatchMaxRadiusKm: parseFloatEnv(process.env.DISPATCH_MAX_RADIUS_KM, 20),
    dispatchRadiusTiersKm: tiers.length > 0 ? tiers : [2, 5, 10, 20],
    dispatchPollMs: parseIntEnv(process.env.DISPATCH_POLL_MS, 250),
    sweeperIntervalMs: parseIntEnv(process.env.SWEEPER_INTERVAL_MS, 1000),
    defaultCityLat: parseFloatEnv(process.env.DEFAULT_CITY_LAT, 12.9716),
    defaultCityLng: parseFloatEnv(process.env.DEFAULT_CITY_LNG, 77.5946),
    defaultRiderSpeedMps: parseFloatEnv(process.env.DEFAULT_RIDER_SPEED_MPS, 7.5),
    enableBatching: parseBool(process.env.ENABLE_BATCHING, true),
    batchPickupRadiusM: parseFloatEnv(process.env.BATCH_PICKUP_RADIUS_M, 1000),
    batchDropoffDetourM: parseFloatEnv(process.env.BATCH_DROPOFF_DETOUR_M, 2500),
    rateLimitEnabled: parseBool(process.env.RATE_LIMIT_ENABLED, true),
    rateLimitWindowMs: parseIntEnv(process.env.RATE_LIMIT_WINDOW_MS, 60_000),
    rateLimitMaxRequests: parseIntEnv(process.env.RATE_LIMIT_MAX_REQUESTS, 300),
    rateLimitLocationMaxRequests: parseIntEnv(process.env.RATE_LIMIT_LOCATION_MAX_REQUESTS, 120),
    geminiApiKey: process.env.GEMINI_API_KEY || undefined,
    geminiModel: process.env.GEMINI_MODEL ?? 'gemini-2.0-flash',
    openaiApiKey: process.env.OPENAI_API_KEY || undefined,
    openaiModel: process.env.OPENAI_MODEL ?? 'gpt-4o-mini'
  };

  return { ...base, ...overrides };
}
