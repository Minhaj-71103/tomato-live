import { Type } from 'typebox';
import type { App } from '../app.js';
import { requireRole } from '../auth/tokens.js';
import { askAliases } from '../core/aliases.js';
import { badRequest } from '../core/errors.js';
import { limitByActor } from '../core/rateLimit.js';
import { bearer } from '../core/schemas.js';
import { answerByRules, matchesFacts } from './answer.js';
import { likelyOrder, SupportTools } from './facts.js';
import { answerByModel } from './model.js';

export async function supportRoutes(app: App) {
  app.post(
    '/api/support/ask',
    {
      onRequest: [requireRole('customer', 'admin'), limitByActor('support', 30)],
      preValidation: askAliases,
      schema: {
        tags: ['Support'],
        summary: 'Ask where an order is or why it is late',
        description:
          'Answers come from tool calls on live order data. A model answer that does not match the data is replaced by a rule-based one; `source` says which was used.',
        security: bearer,
        body: Type.Object({
          question: Type.String({ minLength: 1, maxLength: 1000 }),
          order_id: Type.Optional(Type.String()),
        }),
      },
    },
    async (req) => {
      const actor = req.actor!;
      const { question } = req.body;
      if (actor.role === 'admin' && !req.body.order_id) throw badRequest('An admin must send order_id');
      const orderId = req.body.order_id ?? (await likelyOrder(actor.id));
      if (!orderId) {
        return { answer: 'You have no orders yet, so there is nothing to track.', order_id: null, status: null, eta_seconds: null, delay: null, tool_calls: [], source: 'rules' };
      }

      let tools = new SupportTools(actor, orderId);
      const { facts } = await tools.load(); // 404 here if the order is not theirs, before any model sees anything
      let source: 'llm' | 'rules' = 'llm';
      let answer = await answerByModel(question, tools).catch((err: Error) => {
        req.log.warn({ err: err.message }, 'support model failed, answering by rules');
        return null;
      });
      if (answer && !matchesFacts(answer, facts)) {
        req.log.warn({ orderId }, 'model answer did not match the order, answering by rules');
        answer = null;
      }
      if (!answer) {
        source = 'rules';
        tools = new SupportTools(actor, orderId);
        answer = await answerByRules(question, tools);
      }
      const { facts: used, etaSeconds } = await tools.load();
      return { answer, order_id: used.order_id, status: used.status, eta_seconds: etaSeconds, delay: used.delay, tool_calls: tools.calls, source };
    },
  );
}
