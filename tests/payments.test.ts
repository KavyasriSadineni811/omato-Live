import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TomatoApp } from '../src/app.js';
import { createTestApp, seedEvalActors, sendSignedPaymentWebhook } from './helpers.js';

describe('M6 Payment Webhooks & Payment Gate', () => {
  let tomato: TomatoApp;

  beforeEach(async () => {
    tomato = await createTestApp();
  });

  afterEach(async () => {
    await tomato.closeAll();
  });

  it('blocks ACCEPT before payment, verifies HMAC signatures, and processes webhooks idempotently', async () => {
    const actors = await seedEvalActors(tomato, { riders: 1, restaurants: 1, customers: 1 });
    const order = (
      await tomato.app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: {
          authorization: `Bearer ${actors.customers[0].token}`,
          'idempotency-key': 'pay-order-1'
        },
        payload: { restaurant_id: actors.restaurants[0].id, total: 350 }
      })
    ).json();

    // 1. Restaurant CANNOT accept unpaid order
    const unpaidAccept = await tomato.app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${actors.restaurants[0].token}` },
      payload: { status: 'ACCEPTED' }
    });
    expect(unpaidAccept.statusCode).toBe(409);
    expect(unpaidAccept.json().error.code).toBe('PAYMENT_REQUIRED');

    const payload = {
      id: 'evt_pay_001',
      type: 'payment.succeeded' as const,
      data: { order_id: order.id, amount: 350 }
    };

    // 2. Missing signature rejected
    const noSig = await tomato.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      payload
    });
    expect(noSig.statusCode).toBe(401);

    // 3. Wrong secret rejected
    const badSecret = await sendSignedPaymentWebhook(tomato, payload, { secret: 'wrong_secret' });
    expect(badSecret.statusCode).toBe(401);

    // 4. Tampered raw body (signed for amount 350, sent with amount 351) rejected with 401
    const tampered = await sendSignedPaymentWebhook(tomato, payload, {
      signBodyOverride: JSON.stringify(payload),
      rawBodyOverride: JSON.stringify({ ...payload, data: { order_id: order.id, amount: 351 } })
    });
    expect(tampered.statusCode).toBe(401);

    // 4b. Valid signature with mismatched amount rejected with 422
    const mismatch = await sendSignedPaymentWebhook(tomato, {
      ...payload,
      id: 'evt_pay_mismatch',
      data: { order_id: order.id, amount: 351 }
    });
    expect(mismatch.statusCode).toBe(422);
    expect(mismatch.json().error.code).toBe('PAYMENT_AMOUNT_MISMATCH');

    // 5. Stale timestamp rejected
    const stale = await sendSignedPaymentWebhook(tomato, payload, {
      timestamp: Math.floor(Date.now() / 1000) - 999
    });
    expect(stale.statusCode).toBe(401);

    // 6. Valid signature with whsec_aiopen_r2_test succeeds
    const ok = await sendSignedPaymentWebhook(tomato, payload);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ received: true, duplicate: false, payment_status: 'PAID' });

    // 7. Duplicate event ID is handled idempotently (no double payment row)
    const dup = await sendSignedPaymentWebhook(tomato, payload);
    expect(dup.statusCode).toBe(200);
    expect(dup.json()).toMatchObject({ received: true, duplicate: true, event_id: 'evt_pay_001' });
    expect(tomato.db.getPaymentsByOrder(order.id)).toHaveLength(1);

    // 8. Now restaurant CAN accept order
    const accepted = await tomato.app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${actors.restaurants[0].token}` },
      payload: { status: 'ACCEPTED' }
    });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json().status).toBe('ACCEPTED');
  });
});
