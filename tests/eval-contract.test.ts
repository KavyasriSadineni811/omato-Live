import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TomatoApp } from '../src/app.js';
import { createTestApp, sendSignedPaymentWebhook, waitFor } from './helpers.js';

describe('Automated Evaluation Contract & OpenAPI Docs', () => {
  let tomato: TomatoApp;

  beforeEach(async () => {
    tomato = await createTestApp();
  });

  afterEach(async () => {
    await tomato.closeAll();
  });

  it('satisfies exact eval hooks, order JSON shape, and /docs OpenAPI endpoints', async () => {
    // 1. OpenAPI docs available at /docs and /openapi.json
    const docsHtml = await tomato.app.inject({ method: 'GET', url: '/docs' });
    expect(docsHtml.statusCode).toBe(200);
    expect(docsHtml.headers['content-type']).toContain('text/html');
    expect(docsHtml.body).toContain('swagger-ui');

    const spec = await tomato.app.inject({ method: 'GET', url: '/openapi.json' });
    expect(spec.statusCode).toBe(200);
    expect(spec.json().openapi).toBe('3.1.0');
    expect(spec.json().paths['/api/orders']).toBeDefined();
    expect(spec.json().paths['/api/payments/webhook']).toBeDefined();

    // 2. Exact POST /api/eval/actors contract
    const evalRes = await tomato.app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: {
        riders: 2,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2
      }
    });
    expect(evalRes.statusCode).toBe(201);
    const actors = evalRes.json();
    expect(actors.riders).toHaveLength(2);
    expect(actors.riders[0]).toMatchObject({
      id: expect.any(String),
      token: expect.any(String),
      capacity: 2
    });
    expect(actors.restaurants[0]).toMatchObject({
      id: expect.any(String),
      token: expect.any(String)
    });
    expect(actors.customers[0]).toMatchObject({
      id: expect.any(String),
      token: expect.any(String)
    });

    // 3. Create order (includes id, status, total)
    const createRes = await tomato.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${actors.customers[0].token}`,
        'idempotency-key': 'eval-flow-1'
      },
      payload: {
        restaurant_id: actors.restaurants[0].id,
        items: [{ name: 'Biryani', qty: 1, price: 320 }]
      }
    });
    expect(createRes.statusCode).toBe(201);
    const order = createRes.json();
    expect(order).toMatchObject({
      id: expect.any(String),
      status: 'PLACED',
      total: 320
    });

    // 4. Signed webhook with whsec_aiopen_r2_test
    const whRes = await sendSignedPaymentWebhook(tomato, {
      id: 'evt_eval_1',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total }
    });
    expect(whRes.statusCode).toBe(200);

    // 5. ACCEPTED -> READY
    await tomato.app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${actors.restaurants[0].token}` },
      payload: { status: 'ACCEPTED' }
    });
    await tomato.app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${actors.restaurants[0].token}` },
      payload: { status: 'READY' }
    });

    // 6. GET /api/riders/:id/offers returns { offers: [{ offer_id, order_id }] }
    const found = await waitFor(async () => {
      for (const r of actors.riders) {
        const res = await tomato.app.inject({
          method: 'GET',
          url: `/api/riders/${r.id}/offers`,
          headers: { authorization: `Bearer ${r.token}` }
        });
        const match = res.json().offers.find((o: { order_id: string }) => o.order_id === order.id);
        if (match) return { rider: r, offer: match };
      }
      return null;
    });
    expect(found.offer.offer_id).toBeTruthy();
    expect(found.offer.order_id).toBe(order.id);

    // 7. Accept -> PICKED_UP -> DELIVERED
    const acc = await tomato.app.inject({
      method: 'POST',
      url: `/api/riders/${found.rider.id}/offers/${found.offer.offer_id}/accept`,
      headers: { authorization: `Bearer ${found.rider.token}` }
    });
    expect(acc.statusCode).toBe(200);

    const pick = await tomato.app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${found.rider.token}` },
      payload: { status: 'PICKED_UP' }
    });
    expect(pick.statusCode).toBe(200);

    const del = await tomato.app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${found.rider.token}` },
      payload: { status: 'DELIVERED' }
    });
    expect(del.statusCode).toBe(200);
    expect(del.json().status).toBe('DELIVERED');
  });
});
