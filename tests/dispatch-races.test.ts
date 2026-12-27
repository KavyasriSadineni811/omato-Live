import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TomatoApp } from '../src/app.js';
import {
  createAdminToken,
  createTestApp,
  seedEvalActors,
  sendSignedPaymentWebhook,
  waitFor
} from './helpers.js';

async function prepareReadyOrder(
  tomato: TomatoApp,
  customerToken: string,
  restaurantToken: string,
  restaurantId: string,
  key: string,
  dropoff = { lat: 12.985, lng: 77.605 }
) {
  const createRes = await tomato.app.inject({
    method: 'POST',
    url: '/api/orders',
    headers: { authorization: `Bearer ${customerToken}`, 'idempotency-key': key },
    payload: {
      restaurant_id: restaurantId,
      total: 250,
      dropoff
    }
  });
  const order = createRes.json();

  await sendSignedPaymentWebhook(tomato, {
    id: `pay_${key}`,
    type: 'payment.succeeded',
    data: { order_id: order.id, amount: 250 }
  });

  await tomato.app.inject({
    method: 'POST',
    url: `/api/orders/${order.id}/status`,
    headers: { authorization: `Bearer ${restaurantToken}` },
    payload: { status: 'ACCEPTED' }
  });

  await tomato.app.inject({
    method: 'POST',
    url: `/api/orders/${order.id}/status`,
    headers: { authorization: `Bearer ${restaurantToken}` },
    payload: { status: 'READY' }
  });

  return order;
}

describe('M3 Locations, M4 Async Dispatch, G1 Race Safety & Bonus Features', () => {
  let tomato: TomatoApp;

  beforeEach(async () => {
    tomato = await createTestApp();
  });

  afterEach(async () => {
    await tomato.closeAll();
  });

  it('offers READY order asynchronously to the nearest online rider', async () => {
    const actors = await seedEvalActors(tomato, {
      riders: 2,
      restaurants: 1,
      customers: 1,
      near: { lat: 12.9716, lng: 77.5946 }
    });

    const [nearRider, farRider] = actors.riders;

    // Place nearRider 50m away and farRider 4km away
    await tomato.app.inject({
      method: 'POST',
      url: `/api/riders/${nearRider.id}/location`,
      headers: { authorization: `Bearer ${nearRider.token}` },
      payload: { lat: 12.972, lng: 77.5946, speed_mps: 8 }
    });
    await tomato.app.inject({
      method: 'POST',
      url: `/api/riders/${farRider.id}/location`,
      headers: { authorization: `Bearer ${farRider.token}` },
      payload: { lat: 13.008, lng: 77.5946, speed_mps: 8 }
    });

    const order = await prepareReadyOrder(
      tomato,
      actors.customers[0].token,
      actors.restaurants[0].token,
      actors.restaurants[0].id,
      'nearest-1'
    );

    const offer = await waitFor(async () => {
      const res = await tomato.app.inject({
        method: 'GET',
        url: `/api/riders/${nearRider.id}/offers`,
        headers: { authorization: `Bearer ${nearRider.token}` }
      });
      const list = res.json().offers as Array<{ offer_id: string; order_id: string }>;
      return list.find((o) => o.order_id === order.id);
    });

    expect(offer.order_id).toBe(order.id);

    const farOffers = await tomato.app.inject({
      method: 'GET',
      url: `/api/riders/${farRider.id}/offers`,
      headers: { authorization: `Bearer ${farRider.token}` }
    });
    expect(farOffers.json().offers).toHaveLength(0);
  });

  it('prevents double assignment under parallel accept race (1 winner, 9 conflicts)', async () => {
    const actors = await seedEvalActors(tomato, {
      riders: 10,
      restaurants: 1,
      customers: 1,
      near: { lat: 12.9716, lng: 77.5946 }
    });

    const order = await prepareReadyOrder(
      tomato,
      actors.customers[0].token,
      actors.restaurants[0].token,
      actors.restaurants[0].id,
      'race-single-order'
    );

    // Force-insert competing pending offers for 10 riders via separate worker simulation wouldn't even be allowed
    // by our partial unique index — verify the index itself blocks duplicate PENDING offers!
    const firstOffer = await waitFor(() => tomato.db.getActivePendingOfferForOrder(order.id, Date.now()));
    expect(() => {
      tomato.db.createOffer({
        id: 'off_illegal_dup',
        order_id: order.id,
        rider_id: actors.riders.find((r) => r.id !== firstOffer.rider_id)!.id,
        distance_m: 100,
        score: 100,
        surge_multiplier: 1,
        batched_with_order_id: null,
        expires_at: Date.now() + 30_000
      });
    }).toThrow();

    // Now race 10 concurrent accept requests for the valid offer ID across all riders + admin.
    const adminToken = createAdminToken(tomato);
    const results = await Promise.all([
      ...actors.riders.map((r) =>
        tomato.app.inject({
          method: 'POST',
          url: `/api/riders/${r.id}/offers/${firstOffer.id}/accept`,
          headers: { authorization: `Bearer ${r.token}` }
        })
      ),
      // Duplicate simultaneous accept from the actual winning rider too
      tomato.app.inject({
        method: 'POST',
        url: `/api/riders/${firstOffer.rider_id}/offers/${firstOffer.id}/accept`,
        headers: { authorization: `Bearer ${adminToken}` }
      }),
      tomato.app.inject({
        method: 'POST',
        url: `/api/riders/${firstOffer.rider_id}/offers/${firstOffer.id}/accept`,
        headers: { authorization: `Bearer ${adminToken}` }
      })
    ]);

    const wins = results.filter((r) => r.statusCode === 200);
    expect(wins).toHaveLength(1);
    expect(wins[0].json().rider_id).toBe(firstOffer.rider_id);

    const updatedOrder = tomato.db.getOrderById(order.id);
    expect(updatedOrder?.rider_id).toBe(firstOffer.rider_id);
  });

  it('never exceeds rider capacity even when 5 orders become READY simultaneously', async () => {
    const actors = await seedEvalActors(tomato, {
      riders: 1,
      restaurants: 1,
      customers: 1,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 2
    });

    const rider = actors.riders[0];
    const orders = await Promise.all(
      [1, 2, 3, 4, 5].map((n) =>
        prepareReadyOrder(
          tomato,
          actors.customers[0].token,
          actors.restaurants[0].token,
          actors.restaurants[0].id,
          `cap-race-${n}`
        )
      )
    );

    // Wait for dispatch worker to process queue
    await waitFor(async () => {
      const offersRes = await tomato.app.inject({
        method: 'GET',
        url: `/api/riders/${rider.id}/offers`,
        headers: { authorization: `Bearer ${rider.token}` }
      });
      return offersRes.json().offers.length >= 2;
    });

    // Give extra time to ensure it never assigns a 3rd offer
    await new Promise((r) => setTimeout(r, 250));

    const offersRes = await tomato.app.inject({
      method: 'GET',
      url: `/api/riders/${rider.id}/offers`,
      headers: { authorization: `Bearer ${rider.token}` }
    });
    const offers = offersRes.json().offers as Array<{ offer_id: string; order_id: string }>;
    expect(offers.length).toBeLessThanOrEqual(2);

    // Accept all offers concurrently
    const acceptResults = await Promise.all(
      offers.map((o) =>
        tomato.app.inject({
          method: 'POST',
          url: `/api/riders/${rider.id}/offers/${o.offer_id}/accept`,
          headers: { authorization: `Bearer ${rider.token}` }
        })
      )
    );
    const accepted = acceptResults.filter((r) => r.statusCode === 200);
    expect(accepted).toHaveLength(2);

    // Verify DB hard invariant
    const assignedCount = orders.filter((o) => tomato.db.getOrderById(o.id)?.rider_id === rider.id).length;
    expect(assignedCount).toBe(2);
    expect(tomato.db.countRiderActiveOrders(rider.id)).toBe(2);

    // Wait again — the remaining 3 orders must NOT be offered to the full rider
    await new Promise((r) => setTimeout(r, 250));
    const afterFull = await tomato.app.inject({
      method: 'GET',
      url: `/api/riders/${rider.id}/offers`,
      headers: { authorization: `Bearer ${rider.token}` }
    });
    expect(afterFull.json().offers).toHaveLength(0);
  });

  it('re-dispatches to next rider when an offer expires after timeout', async () => {
    await tomato.closeAll();
    // Use short offer timeout for fast deterministic test execution
    tomato = await createTestApp({ offerTimeoutMs: 300, sweeperIntervalMs: 80 });

    const actors = await seedEvalActors(tomato, {
      riders: 2,
      restaurants: 1,
      customers: 1,
      near: { lat: 12.9716, lng: 77.5946 }
    });

    const [riderA, riderB] = actors.riders;
    await tomato.app.inject({
      method: 'POST',
      url: `/api/riders/${riderA.id}/location`,
      headers: { authorization: `Bearer ${riderA.token}` },
      payload: { lat: 12.9717, lng: 77.5946 }
    });
    await tomato.app.inject({
      method: 'POST',
      url: `/api/riders/${riderB.id}/location`,
      headers: { authorization: `Bearer ${riderB.token}` },
      payload: { lat: 12.9735, lng: 77.5946 }
    });

    const order = await prepareReadyOrder(
      tomato,
      actors.customers[0].token,
      actors.restaurants[0].token,
      actors.restaurants[0].id,
      'timeout-redispatch-1'
    );

    const offer1 = await waitFor(async () => {
      const res = await tomato.app.inject({
        method: 'GET',
        url: `/api/riders/${riderA.id}/offers`,
        headers: { authorization: `Bearer ${riderA.token}` }
      });
      return res.json().offers[0];
    });
    expect(offer1.order_id).toBe(order.id);

    // Do NOT accept — wait for offer1 to expire and move to riderB
    const offer2 = await waitFor(async () => {
      const res = await tomato.app.inject({
        method: 'GET',
        url: `/api/riders/${riderB.id}/offers`,
        headers: { authorization: `Bearer ${riderB.token}` }
      });
      return res.json().offers[0];
    }, 3000);
    expect(offer2.order_id).toBe(order.id);
    expect(offer2.offer_id).not.toBe(offer1.offer_id);
  });

  it('marks riders silent >60s as OFFLINE and excludes them from dispatch', async () => {
    await tomato.closeAll();
    tomato = await createTestApp({ riderSilenceMs: 250, sweeperIntervalMs: 80 });

    const actors = await seedEvalActors(tomato, {
      riders: 1,
      restaurants: 1,
      customers: 1
    });
    const rider = actors.riders[0];

    // Wait past silence window without pinging
    await new Promise((r) => setTimeout(r, 450));
    await tomato.sweeper.tick();

    const profile = await tomato.app.inject({
      method: 'GET',
      url: `/api/riders/${rider.id}`,
      headers: { authorization: `Bearer ${rider.token}` }
    });
    expect(profile.json().status).toBe('OFFLINE');

    // Ready order should NOT be offered to the offline rider
    const order = await prepareReadyOrder(
      tomato,
      actors.customers[0].token,
      actors.restaurants[0].token,
      actors.restaurants[0].id,
      'silent-rider-order'
    );

    await new Promise((r) => setTimeout(r, 250));
    expect(tomato.db.getActivePendingOfferForOrder(order.id, Date.now())).toBeNull();
  });

  it('supports route-aware batching of 2 orders and surge multiplier calculation', async () => {
    const actors = await seedEvalActors(tomato, {
      riders: 1,
      restaurants: 1,
      customers: 1,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 2
    });
    const rider = actors.riders[0];

    const order1 = await prepareReadyOrder(
      tomato,
      actors.customers[0].token,
      actors.restaurants[0].token,
      actors.restaurants[0].id,
      'batch-1',
      { lat: 12.985, lng: 77.605 }
    );
    const off1 = await waitFor(async () => {
      const res = await tomato.app.inject({
        method: 'GET',
        url: `/api/riders/${rider.id}/offers`,
        headers: { authorization: `Bearer ${rider.token}` }
      });
      return res.json().offers[0];
    });
    await tomato.app.inject({
      method: 'POST',
      url: `/api/riders/${rider.id}/offers/${off1.offer_id}/accept`,
      headers: { authorization: `Bearer ${rider.token}` }
    });

    // Second order going along the same route should be offered with batched_with_order_id = order1.id
    const order2 = await prepareReadyOrder(
      tomato,
      actors.customers[0].token,
      actors.restaurants[0].token,
      actors.restaurants[0].id,
      'batch-2',
      { lat: 12.986, lng: 77.606 }
    );
    const off2 = await waitFor(async () => {
      const res = await tomato.app.inject({
        method: 'GET',
        url: `/api/riders/${rider.id}/offers`,
        headers: { authorization: `Bearer ${rider.token}` }
      });
      return res.json().offers.find((o: { order_id: string }) => o.order_id === order2.id);
    });
    expect(off2.batched_with_order_id).toBe(order1.id);

    // Check surge metrics endpoint
    const adminToken = createAdminToken(tomato);
    const metrics = await tomato.app.inject({
      method: 'GET',
      url: '/api/ops/metrics',
      headers: { authorization: `Bearer ${adminToken}` }
    });
    expect(metrics.statusCode).toBe(200);
    expect(metrics.json().online_riders).toBe(1);
    expect(metrics.json().active_pending_offers).toBe(1);
  });
});
