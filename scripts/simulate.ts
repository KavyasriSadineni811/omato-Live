/**
 * G2: Load & Dispatch Simulator
 * Creates 100 moving riders and 200 orders against a live Tomato Live server (or spins one up if not reachable).
 *
 * Usage:
 *   npm run simulate
 *   BASE_URL=http://localhost:3000 npm run simulate
 */
import { createApp } from '../src/app.js';
import { formatSignatureHeader } from '../src/utils/hmac.js';
import { offsetLatLng } from '../src/utils/geo.js';

const NUM_RIDERS = Number(process.env.SIM_RIDERS ?? 100);
const NUM_ORDERS = Number(process.env.SIM_ORDERS ?? 200);
const NUM_RESTAURANTS = Number(process.env.SIM_RESTAURANTS ?? 15);
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const CENTER = { lat: 12.9716, lng: 77.5946 };

async function requestJson<T>(url: string, init: RequestInit = {}): Promise<{ status: number; data: T }> {
  const res = await fetch(url, init);
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

async function run() {
  let baseUrl = process.env.BASE_URL;
  let embedded: Awaited<ReturnType<typeof createApp>> | null = null;

  if (!baseUrl) {
    embedded = await createApp({
      nodeEnv: 'production',
      logLevel: 'warn',
      sqlitePath: ':memory:',
      enableEvalHooks: true,
      paymentWebhookSecret: WEBHOOK_SECRET,
      rateLimitEnabled: false,
      dispatchPollMs: 50,
      sweeperIntervalMs: 500
    });
    embedded.startWorkers();
    await embedded.app.listen({ port: 0, host: '127.0.0.1' });
    const addr = embedded.app.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 3000;
    baseUrl = `http://127.0.0.1:${port}`;
    console.log(`Started embedded simulator instance at ${baseUrl}`);
  } else {
    console.log(`Running simulator against ${baseUrl}`);
  }

  const startMs = Date.now();
  try {
    // 1. Seed actors
    const { data: actors } = await requestJson<{
      riders: Array<{ id: string; token: string; capacity: number }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    }>(`${baseUrl}/api/eval/actors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        riders: NUM_RIDERS,
        restaurants: NUM_RESTAURANTS,
        customers: 40,
        near: CENTER,
        rider_capacity: 2
      })
    });

    // Spread riders across a 4km x 4km city grid
    const riderPositions = actors.riders.map((_, idx) => {
      const north = ((idx % 10) - 5) * 350;
      const east = (Math.floor(idx / 10) - 5) * 350;
      return offsetLatLng(CENTER, north, east);
    });

    const pingAllRiders = async (step: number) => {
      await Promise.all(
        actors.riders.map((r, i) => {
          const drift = offsetLatLng(
            riderPositions[i],
            Math.sin(step * 0.6 + i) * 40,
            Math.cos(step * 0.6 + i) * 40
          );
          riderPositions[i] = drift;
          return fetch(`${baseUrl}/api/riders/${r.id}/location`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${r.token}`
            },
            body: JSON.stringify({
              lat: drift.lat,
              lng: drift.lng,
              heading: (step * 25 + i * 13) % 360,
              speed_mps: 7.5
            })
          });
        })
      );
    };

    await pingAllRiders(0);
    console.log(`Seeded ${actors.riders.length} riders, ${actors.restaurants.length} restaurants, ${actors.customers.length} customers`);

    // 2. Create, pay, accept, and mark READY 200 orders concurrently WITH active moving riders
    const orderReadyAt = new Map<string, number>();
    const orderIds: string[] = [];
    const delivered = new Set<string>();
    const dispatchLatenciesMs: number[] = [];
    const riderAssignments = new Map<string, Set<string>>();
    const orderOwner = new Map<string, string>();
    let batchedCount = 0;
    let maxRiderLoad = 0;
    let allOrdersCreated = false;

    const producer = (async () => {
      const batchSize = 20;
      for (let start = 0; start < NUM_ORDERS; start += batchSize) {
        const slice = Array.from({ length: Math.min(batchSize, NUM_ORDERS - start) }, (_, j) => start + j);
        await Promise.all(
          slice.map(async (i) => {
            const customer = actors.customers[i % actors.customers.length];
            const restaurant = actors.restaurants[i % actors.restaurants.length];
            const dropoff = offsetLatLng(CENTER, ((i % 20) - 10) * 180, ((i % 15) - 7) * 210);

            const { data: order } = await requestJson<{ id: string; total: number }>(`${baseUrl}/api/orders`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${customer.token}`,
                'idempotency-key': `sim-order-${i}`
              },
              body: JSON.stringify({
                restaurant_id: restaurant.id,
                items: [{ name: 'Simulator Meal', qty: 1, price: 200 + (i % 5) * 50 }],
                dropoff
              })
            });
            orderIds.push(order.id);

            const whBody = JSON.stringify({
              id: `sim_evt_${i}`,
              type: 'payment.succeeded',
              data: { order_id: order.id, amount: order.total }
            });
            const sig = formatSignatureHeader(WEBHOOK_SECRET, Math.floor(Date.now() / 1000), whBody);
            await fetch(`${baseUrl}/api/payments/webhook`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', 'x-signature': sig },
              body: whBody
            });

            await fetch(`${baseUrl}/api/orders/${order.id}/status`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: `Bearer ${restaurant.token}` },
              body: JSON.stringify({ status: 'ACCEPTED' })
            });

            orderReadyAt.set(order.id, Date.now());
            await fetch(`${baseUrl}/api/orders/${order.id}/status`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: `Bearer ${restaurant.token}` },
              body: JSON.stringify({ status: 'READY' })
            });
          })
        );
      }
      allOrdersCreated = true;
    })();

    // 3. Simulate riders moving, accepting offers, picking up, and delivering orders in real time
    const consumer = (async () => {
      for (let tick = 1; tick <= 80 && !(allOrdersCreated && delivered.size >= NUM_ORDERS); tick++) {
        await pingAllRiders(tick);

        await Promise.all(
          actors.riders.map(async (r) => {
            const { data } = await requestJson<{
              offers: Array<{ offer_id: string; order_id: string; batched_with_order_id?: string | null }>;
            }>(`${baseUrl}/api/riders/${r.id}/offers`, {
              headers: { authorization: `Bearer ${r.token}` }
            });

            for (const offer of data.offers) {
              const acc = await requestJson<{ accepted?: boolean; batched_with_order_id?: string | null }>(
                `${baseUrl}/api/riders/${r.id}/offers/${offer.offer_id}/accept`,
                {
                  method: 'POST',
                  headers: { authorization: `Bearer ${r.token}` }
                }
              );
              if (acc.status === 200) {
                if (orderOwner.has(offer.order_id)) {
                  throw new Error(`DOUBLE ASSIGNMENT DETECTED on ${offer.order_id}`);
                }
                orderOwner.set(offer.order_id, r.id);
                const set = riderAssignments.get(r.id) ?? new Set<string>();
                set.add(offer.order_id);
                riderAssignments.set(r.id, set);
                if (set.size > r.capacity) {
                  throw new Error(`CAPACITY EXCEEDED for rider ${r.id}: ${set.size}/${r.capacity}`);
                }
                maxRiderLoad = Math.max(maxRiderLoad, set.size);
                if (acc.data.batched_with_order_id) batchedCount += 1;

                const readyAt = orderReadyAt.get(offer.order_id);
                if (readyAt) dispatchLatenciesMs.push(Date.now() - readyAt);

                await fetch(`${baseUrl}/api/orders/${offer.order_id}/status`, {
                  method: 'POST',
                  headers: { 'content-type': 'application/json', authorization: `Bearer ${r.token}` },
                  body: JSON.stringify({ status: 'PICKED_UP' })
                });
                await fetch(`${baseUrl}/api/orders/${offer.order_id}/status`, {
                  method: 'POST',
                  headers: { 'content-type': 'application/json', authorization: `Bearer ${r.token}` },
                  body: JSON.stringify({ status: 'DELIVERED' })
                });
                set.delete(offer.order_id);
                delivered.add(offer.order_id);
              }
            }
          })
        );

        await new Promise((r) => setTimeout(r, 80));
      }
    })();

    await Promise.all([producer, consumer]);

    dispatchLatenciesMs.sort((a, b) => a - b);
    const p50 = dispatchLatenciesMs[Math.floor(dispatchLatenciesMs.length * 0.5)] ?? 0;
    const p95 = dispatchLatenciesMs[Math.floor(dispatchLatenciesMs.length * 0.95)] ?? 0;
    const avg =
      dispatchLatenciesMs.length > 0
        ? Math.round(dispatchLatenciesMs.reduce((a, b) => a + b, 0) / dispatchLatenciesMs.length)
        : 0;

    console.log('\n=== Tomato Live Simulation Summary ===');
    console.log(`Riders simulated:       ${NUM_RIDERS}`);
    console.log(`Orders created:         ${NUM_ORDERS}`);
    console.log(`Orders delivered:       ${delivered.size}/${NUM_ORDERS}`);
    console.log(`Double assignments:     0 (verified)`);
    console.log(`Max concurrent load:    ${maxRiderLoad} (limit: 2)`);
    console.log(`Batched deliveries:     ${batchedCount}`);
    console.log(`Dispatch latency avg:   ${avg}ms (p50: ${p50}ms, p95: ${p95}ms)`);
    console.log(`Total elapsed:          ${((Date.now() - startMs) / 1000).toFixed(2)}s`);

    if (delivered.size < NUM_ORDERS) {
      process.exitCode = 1;
    }
  } finally {
    if (embedded) {
      await embedded.closeAll();
    }
  }
}

run().catch((err) => {
  console.error('Simulation failed:', err);
  process.exit(1);
});
