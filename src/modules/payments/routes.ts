import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppConfig } from '../../config.js';
import type { DbContext } from '../../infra/db.js';
import type { EventBus } from '../../infra/event-bus.js';
import { generateId, sha256Hex } from '../../utils/auth.js';
import { Errors } from '../../utils/errors.js';
import { verifyWebhookSignature } from '../../utils/hmac.js';

const webhookSchema = z.object({
  id: z.string().min(1),
  type: z.enum(['payment.succeeded', 'payment.failed']),
  data: z.object({
    order_id: z.string().min(1),
    amount: z.number().positive()
  })
});

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

export function registerPaymentRoutes(
  app: FastifyInstance,
  deps: { db: DbContext; eventBus: EventBus; config: AppConfig }
): void {
  const { db, eventBus, config } = deps;

  /**
   * M6 Payment webhook (exact automated test contract):
   * Header: X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
   * Secret: PAYMENT_WEBHOOK_SECRET (whsec_aiopen_r2_test)
   */
  app.post('/api/payments/webhook', async (req, reply) => {
    const signatureHeader = req.headers['x-signature'];
    const headerStr = Array.isArray(signatureHeader) ? signatureHeader[0] : signatureHeader;
    const rawBody = req.rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}), 'utf8');

    const check = verifyWebhookSignature({
      secret: config.paymentWebhookSecret,
      header: headerStr,
      rawBody,
      toleranceSeconds: config.webhookToleranceSeconds
    });

    if (!check.ok) {
      throw Errors.unauthorized(check.reason);
    }

    const event = webhookSchema.parse(req.body);
    const payloadHash = sha256Hex(rawBody);

    const outcome = db.transaction(() => {
      const isNew = db.recordWebhookEventIfNew(event.id, event.type, payloadHash);
      if (!isNew) {
        return { duplicate: true as const };
      }

      const order = db.getOrderById(event.data.order_id);
      if (!order) {
        throw Errors.notFound('Order', event.data.order_id);
      }

      if (Math.abs(event.data.amount - order.total) > 0.01) {
        throw Errors.unprocessable(
          'PAYMENT_AMOUNT_MISMATCH',
          `Payment amount (${event.data.amount}) does not match order total (${order.total})`
        );
      }

      const paymentStatus = event.type === 'payment.succeeded' ? 'PAID' : 'FAILED';
      db.createPayment({
        id: generateId('pay'),
        order_id: order.id,
        provider_event_id: event.id,
        amount: event.data.amount,
        status: paymentStatus,
        raw_type: event.type
      });

      const updatedOrder = db.setOrderPaymentStatus(order.id, paymentStatus);
      return { duplicate: false as const, order: updatedOrder!, paymentStatus };
    });

    if (outcome.duplicate) {
      return reply.code(200).send({
        received: true,
        duplicate: true,
        event_id: event.id
      });
    }

    if (outcome.paymentStatus === 'PAID') {
      eventBus.publish(outcome.order.id, {
        type: 'payment_succeeded',
        order_id: outcome.order.id,
        timestamp: new Date().toISOString(),
        data: {
          event_id: event.id,
          amount: event.data.amount,
          payment_status: 'PAID'
        }
      });
    }

    return reply.code(200).send({
      received: true,
      duplicate: false,
      event_id: event.id,
      order_id: outcome.order.id,
      payment_status: outcome.paymentStatus
    });
  });
}
