import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { DbContext } from '../../infra/db.js';
import { Errors } from '../../utils/errors.js';
import type { OrderService } from '../orders/service.js';
import type { SupportAgent } from './agent.js';

const askSchema = z.object({
  order_id: z.string().min(1).optional(),
  question: z.string().min(1).max(1000)
});

function extractOrderIdFromText(text: string): string | null {
  const match = text.match(/\bord_[a-zA-Z0-9]+\b/);
  return match ? match[0] : null;
}

export function registerSupportRoutes(
  app: FastifyInstance,
  deps: { agent: SupportAgent; orderService: OrderService; db: DbContext }
): void {
  const { agent, orderService, db } = deps;

  app.post('/api/support/ask', { preHandler: [app.authenticate] }, async (req) => {
    const body = askSchema.parse(req.body);

    let targetOrderId = body.order_id ?? extractOrderIdFromText(body.question);
    if (!targetOrderId && req.user!.role === 'customer') {
      const recent = db.listOrdersForCustomer(req.user!.sub, 1);
      targetOrderId = recent[0]?.id ?? null;
    }

    if (!targetOrderId) {
      throw Errors.badRequest(
        'ORDER_ID_REQUIRED',
        'Please specify order_id or include the order ID (ord_...) in your question'
      );
    }

    const order = db.getOrderById(targetOrderId);
    if (order && !orderService.canAccessOrder(order, req.user!)) {
      throw Errors.forbidden('You do not have access to this order');
    }

    return agent.ask(body.question, targetOrderId);
  });
}
