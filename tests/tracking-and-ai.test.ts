import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TomatoApp } from '../src/app.js';
import { createTestApp, seedEvalActors, sendSignedPaymentWebhook, waitFor } from './helpers.js';

describe('M5 Live Tracking (SSE + ETA) & M7 AI Support Tool Calling', () => {
  let tomato: TomatoApp;

  beforeEach(async () => {
    tomato = await createTestApp();
  });

  afterEach(async () => {
    await tomato.closeAll();
  });

  it('streams initial snapshot, rider location, and ETA updates over SSE', async () => {
    await tomato.app.listen({ port: 0, host: '127.0.0.1' });
    const addr = tomato.app.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const actors = await seedEvalActors(tomato, {
      riders: 1,
      restaurants: 1,
      customers: 1,
      near: { lat: 12.9716, lng: 77.5946 }
    });

    const order = (
      await tomato.app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: {
          authorization: `Bearer ${actors.customers[0].token}`,
          'idempotency-key': 'sse-track-1'
        },
        payload: {
          restaurant_id: actors.restaurants[0].id,
          total: 299,
          dropoff: { lat: 12.99, lng: 77.61 }
        }
      })
    ).json();

    await sendSignedPaymentWebhook(tomato, {
      id: 'pay_sse_1',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 299 }
    });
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

    const offer = await waitFor(async () => {
      const r = await tomato.app.inject({
        method: 'GET',
        url: `/api/riders/${actors.riders[0].id}/offers`,
        headers: { authorization: `Bearer ${actors.riders[0].token}` }
      });
      return r.json().offers[0];
    });
    await tomato.app.inject({
      method: 'POST',
      url: `/api/riders/${actors.riders[0].id}/offers/${offer.offer_id}/accept`,
      headers: { authorization: `Bearer ${actors.riders[0].token}` }
    });
    await tomato.app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${actors.riders[0].token}` },
      payload: { status: 'PICKED_UP' }
    });

    const controller = new AbortController();
    const res = await fetch(
      `http://127.0.0.1:${port}/api/orders/${order.id}/track?token=${actors.customers[0].token}`,
      { signal: controller.signal }
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let collected = '';

    // Push two rider location pings moving closer to dropoff
    setTimeout(async () => {
      await tomato.app.inject({
        method: 'POST',
        url: `/api/riders/${actors.riders[0].id}/location`,
        headers: { authorization: `Bearer ${actors.riders[0].token}` },
        payload: { lat: 12.978, lng: 77.6, speed_mps: 9 }
      });
      await tomato.app.inject({
        method: 'POST',
        url: `/api/riders/${actors.riders[0].id}/location`,
        headers: { authorization: `Bearer ${actors.riders[0].token}` },
        payload: { lat: 12.987, lng: 77.608, speed_mps: 9 }
      });
    }, 80);

    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !collected.includes('event: rider_location')) {
      const chunk = await reader.read();
      if (chunk.done) break;
      collected += decoder.decode(chunk.value, { stream: true });
    }
    controller.abort();

    expect(collected).toContain('event: snapshot');
    expect(collected).toContain('event: rider_location');
    expect(collected).toContain('eta_seconds');
  });

  it('answers support questions via real tool calls and classifies delay reasons without inventing status', async () => {
    const actors = await seedEvalActors(tomato, { riders: 1, restaurants: 1, customers: 1 });
    const order = (
      await tomato.app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: {
          authorization: `Bearer ${actors.customers[0].token}`,
          'idempotency-key': 'ai-order-1'
        },
        payload: { restaurant_id: actors.restaurants[0].id, total: 180 }
      })
    ).json();

    // Unpaid PLACED order -> classifies PAYMENT_PENDING
    const res1 = await tomato.app.inject({
      method: 'POST',
      url: '/api/support/ask',
      headers: { authorization: `Bearer ${actors.customers[0].token}` },
      payload: {
        order_id: order.id,
        question: 'Where is my order and why is it late?'
      }
    });
    expect(res1.statusCode).toBe(200);
    const body1 = res1.json();
    expect(body1.grounded).toBe(true);
    expect(body1.status).toBe('PLACED');
    expect(body1.delay_classification.reason).toBe('PAYMENT_PENDING');
    expect(body1.tool_calls.map((t: { tool: string }) => t.tool)).toContain('get_order_status');
    expect(body1.tool_calls.map((t: { tool: string }) => t.tool)).toContain('classify_delay_reason');
    expect(body1.answer).toContain('PLACED');

    // Non-existent order ID -> does NOT invent a status
    const res2 = await tomato.app.inject({
      method: 'POST',
      url: '/api/support/ask',
      headers: { authorization: `Bearer ${actors.customers[0].token}` },
      payload: {
        order_id: 'ord_does_not_exist',
        question: 'Where is my order?'
      }
    });
    expect(res2.statusCode).toBe(200);
    expect(res2.json().status).toBeNull();
    expect(res2.json().answer.toLowerCase()).toContain('could not find');
  });
});
