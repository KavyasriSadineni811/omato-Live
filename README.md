# Tomato Live — Order Dispatch & Live Tracking Backend

High-concurrency backend for real-time food order dispatch, 5-second rider GPS ingestion, live SSE/WebSocket tracking with dynamic ETA, HMAC-signed payment webhooks, and tool-grounded AI support.

## Architecture

One modular deployable (`src/`) with swappable infrastructure drivers:

- **Order API (`src/modules/orders`)**: Idempotent creation (`Idempotency-Key`), strict state machine (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` with cancellation rules), payment gate, full audit timeline (`order_events`).
- **Async Dispatch Queue & Worker (`src/infra/queue.ts`, `src/modules/dispatch`)**: Transitioning an order to `READY` enqueues a job and returns immediately — dispatch never executes inside the HTTP request. A background worker picks the nearest online rider inside expanding radius tiers (`2 → 5 → 10 → 20 km`), applies **route-aware batching** and **surge scoring**, and creates a 30-second offer guarded by a database partial unique index (`idx_one_pending_offer_per_order`).
- **Rider Location Store (`src/infra/geo-store.ts`, `src/modules/riders`)**:
  - Production mode (`REDIS_URL` set): **Redis GEO** (`GEOADD` / `GEOSEARCH`) + heartbeat sorted set (`ZRANGEBYSCORE`) + **Redis Pub/Sub** + **Redis List Queue**.
  - Single-node / embedded mode: O(1) spatial grid bucketing + Haversine sorting + WAL SQLite (`node:sqlite`) + durable `dispatch_jobs` table.
  - Riders silent for **> 60 seconds** are swept offline, evicted from the geo index, and their pending offers are re-dispatched.
- **Realtime Gateway (`src/modules/orders/routes.ts`)**:
  - **SSE**: `GET /api/orders/:id/track` (supports `Authorization: Bearer <jwt>` or `?token=<jwt>`)
  - **WebSocket**: `ws://<host>/ws/orders/:id/track?token=<jwt>`
  - Streams `snapshot`, `status_changed`, `payment_succeeded`, `offer_sent`, `rider_assigned`, `rider_location`, and `eta_updated`.
- **Payments (`src/modules/payments`)**: Raw-body HMAC-SHA256 verification (`X-Signature: t=<unix>,v1=<hex>`) using `timingSafeEqual`, timestamp replay protection, idempotent `webhook_events` deduplication, and amount validation.
- **AI Support (`src/modules/support`)**: `POST /api/support/ask` runs grounded tool calls (`get_order_status`, `get_order_timeline`, `get_rider_tracking`, `classify_delay_reason`) against real database state — never inventing a status. Works with **OpenAI** or **Gemini** tool-calling when an API key is configured, and seamlessly falls back to a deterministic tool-calling planner when offline.
- **OpenAPI Docs**: Interactive Swagger UI served offline at `/docs` (raw spec at `/openapi.json`).

## Exact Automated Test Contract

| Endpoint | Purpose |
| --- | --- |
| `POST /api/eval/actors` | Enabled via `ENABLE_EVAL_HOOKS=true`. Body: `{"riders": n, "restaurants": n, "customers": n, "near": {"lat", "lng"}, "rider_capacity": 2}` → returns `{"riders": [{"id", "token", "capacity"}], "restaurants": [{"id", "token"}], "customers": [{"id", "token"}]}`. |
| `GET /api/riders/:id/offers` | Returns `{"offers": [{"offer_id", "order_id", ...}]}` for active unexpired offers. |
| `POST /api/payments/webhook` | Raw-body HMAC-SHA256 header `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. Set `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`. |
| `POST /api/orders` | Requires `Idempotency-Key` header. Order JSON always includes `id`, `status`, and `total`. |
| `POST /api/orders/:id/status` | Enforces legal transitions & payment gate; enqueues dispatch asynchronously on `READY`. |
| `POST /api/riders/:id/location` | Stores ping in GeoStore and broadcasts live ETA updates. |
| `POST /api/riders/:id/offers/:offerId/accept` | Atomic transaction enforcing order exclusivity & rider capacity. |
| `GET /api/orders/:id` | Returns full order state including `rider_location` and live `eta_seconds`. |
| `GET /api/orders/:id/track` | SSE live tracking stream (mirror WebSocket at `ws://<host>/ws/orders/:id/track?token=<jwt>`). |
| `POST /api/support/ask` | Grounded AI support with tool trace & ops delay classification. |
| `GET /docs` | Interactive OpenAPI 3.1 Swagger UI. |

## Error Format (Consistent Across All Endpoints)

```json
{
  "error": {
    "code": "PAYMENT_REQUIRED",
    "message": "Order cannot be accepted while payment_status is 'PENDING'. Payment must succeed first.",
    "request_id": "req_a1b2c3d4e5f6"
  }
}
```

## Quick Start

### Local (Zero External Setup)

```bash
cp .env.example .env
npm install
npm run dev
```

Visit `http://localhost:3000/docs` for Swagger UI or `http://localhost:3000/health` for status.

### Docker Compose (API + Redis GEO/Queue/PubSub)

```bash
docker compose up --build
```

## Tests & Simulator

```bash
# Run full integration & concurrency race test suite (M1-M7, G1, bonus)
npm test

# Run the 100-rider / 200-order live simulator (G2)
npm run simulate

# Run simulator against a deployed server
BASE_URL=https://your-deployment.example.com npm run simulate
```

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `JWT_SECRET` | dev secret | HS256 signing key (override in prod) |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | HMAC secret for payment webhooks |
| `ENABLE_EVAL_HOOKS` | `true` | Enables `POST /api/eval/actors` |
| `REDIS_URL` | *(unset)* | Enables Redis GEO, queue & Pub/Sub |
| `SQLITE_PATH` | `./data/tomato.sqlite` | SQLite WAL file path |
| `OFFER_TIMEOUT_MS` | `30000` | Offer acceptance timeout (30s) |
| `RIDER_SILENCE_MS` | `60000` | Rider offline threshold (60s) |
| `ENABLE_BATCHING` | `true` | Enables 2-order route-aware batching |
| `RATE_LIMIT_ENABLED` | `true` | Enables sliding-window rate limiting |
| `GEMINI_API_KEY` / `OPENAI_API_KEY` | *(unset)* | Optional LLM key for AI support tool calling |
