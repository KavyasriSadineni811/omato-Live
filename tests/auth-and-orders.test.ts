import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TomatoApp } from '../src/app.js';
import { createTestApp, sendSignedPaymentWebhook } from './helpers.js';

describe('M1 Auth/Roles & M2 Order State Machine', () => {
  let tomato: TomatoApp;

  beforeEach(async () => {
    tomato = await createTestApp();
  });

  afterEach(async () => {
    await tomato.closeAll();
  });

  it('registers users across roles, enforces RBAC, and returns consistent error envelope', async () => {
    const restRes = await tomato.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        email: 'chef@tomato.test',
        password: 'password123',
        name: 'Spice Kitchen',
        role: 'restaurant',
        lat: 12.9716,
        lng: 77.5946
      }
    });
    expect(restRes.statusCode).toBe(201);
    const rest = restRes.json();

    const custRes = await tomato.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        email: 'alice@tomato.test',
        password: 'password123',
        name: 'Alice',
        role: 'customer'
      }
    });
    expect(custRes.statusCode).toBe(201);
    const cust = custRes.json();

    // Missing auth returns consistent error envelope
    const noAuth = await tomato.app.inject({ method: 'GET', url: '/api/auth/me' });
    expect(noAuth.statusCode).toBe(401);
    expect(noAuth.json()).toMatchObject({
      error: {
        code: 'UNAUTHORIZED',
        message: expect.any(String),
        request_id: expect.any(String)
      }
    });

    // Validation error returns consistent error envelope
    const badLogin = await tomato.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'not-an-email', password: '' }
    });
    expect(badLogin.statusCode).toBe(400);
    expect(badLogin.json().error.code).toBe('VALIDATION_ERROR');

    // Restaurant cannot place customer order
    const forbiddenOrder = await tomato.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${rest.token}`,
        'idempotency-key': 'idem-forb-1'
      },
      payload: { restaurant_id: rest.user.restaurant_id, total: 200 }
    });
    expect(forbiddenOrder.statusCode).toBe(403);
    expect(forbiddenOrder.json().error.code).toBe('FORBIDDEN');

    // Customer can create order
    const okOrder = await tomato.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${cust.token}`,
        'idempotency-key': 'idem-cust-1'
      },
      payload: {
        restaurant_id: rest.user.restaurant_id,
        items: [{ name: 'Paneer Tikka', quantity: 2, price: 150 }]
      }
    });
    expect(okOrder.statusCode).toBe(201);
    const order = okOrder.json();
    expect(order.id).toMatch(/^ord_/);
    expect(order.status).toBe('PLACED');
    expect(order.total).toBe(300);
  });

  it('creates orders idempotently and rejects conflicting payload reuse', async () => {
    const restRes = await tomato.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'r2@tomato.test', password: 'password123', name: 'R2', role: 'restaurant' }
    });
    const rest = restRes.json();

    const custRes = await tomato.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'c2@tomato.test', password: 'password123', name: 'C2', role: 'customer' }
    });
    const cust = custRes.json();

    // Missing Idempotency-Key fails
    const missingKey = await tomato.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${cust.token}` },
      payload: { restaurant_id: rest.user.restaurant_id, total: 250 }
    });
    expect(missingKey.statusCode).toBe(400);
    expect(missingKey.json().error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');

    const payload = { restaurant_id: rest.user.restaurant_id, total: 250 };
    // Concurrent duplicate requests with same key return the exact same order ID
    const [r1, r2] = await Promise.all([
      tomato.app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: { authorization: `Bearer ${cust.token}`, 'idempotency-key': 'idem-same-key' },
        payload
      }),
      tomato.app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: { authorization: `Bearer ${cust.token}`, 'idempotency-key': 'idem-same-key' },
        payload
      })
    ]);

    expect([200, 201]).toContain(r1.statusCode);
    expect([200, 201]).toContain(r2.statusCode);
    expect(r1.json().id).toBe(r2.json().id);

    // Same key with DIFFERENT payload returns 409 conflict
    const conflict = await tomato.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${cust.token}`, 'idempotency-key': 'idem-same-key' },
      payload: { restaurant_id: rest.user.restaurant_id, total: 999 }
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
  });

  it('enforces strict legal order transitions and cancellation rules', async () => {
    const actors = (
      await tomato.app.inject({
        method: 'POST',
        url: '/api/eval/actors',
        payload: {
          riders: 1,
          restaurants: 1,
          customers: 1,
          near: { lat: 12.9716, lng: 77.5946 },
          rider_capacity: 2
        }
      })
    ).json();

    const createRes = await tomato.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${actors.customers[0].token}`,
        'idempotency-key': 'sm-test-1'
      },
      payload: { restaurant_id: actors.restaurants[0].id, total: 400 }
    });
    const order = createRes.json();

    // Illegal jump: PLACED -> READY
    const jump = await tomato.app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${actors.restaurants[0].token}` },
      payload: { status: 'READY' }
    });
    expect(jump.statusCode).toBe(409);
    expect(jump.json().error.code).toBe('INVALID_STATE_TRANSITION');

    // Pay order -> ACCEPTED -> READY
    const payRes = await sendSignedPaymentWebhook(tomato, {
      id: 'evt_sm_1',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 400 }
    });
    expect(payRes.statusCode).toBe(200);

    const acc = await tomato.app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${actors.restaurants[0].token}` },
      payload: { status: 'ACCEPTED' }
    });
    expect(acc.statusCode).toBe(200);
    expect(acc.json().status).toBe('ACCEPTED');

    // Customer can cancel before PICKED_UP (refunds paid order)
    const cancel = await tomato.app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${actors.customers[0].token}` },
      payload: { status: 'CANCELLED', reason: 'Changed mind' }
    });
    expect(cancel.statusCode).toBe(200);
    expect(cancel.json().status).toBe('CANCELLED');
    expect(cancel.json().payment_status).toBe('REFUNDED');

    // Cannot transition out of terminal CANCELLED state
    const afterCancel = await tomato.app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${actors.restaurants[0].token}` },
      payload: { status: 'READY' }
    });
    expect(afterCancel.statusCode).toBe(409);
    expect(afterCancel.json().error.code).toBe('INVALID_STATE_TRANSITION');
  });
});
