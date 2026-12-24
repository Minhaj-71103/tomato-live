import type { Status } from '../orders/model.js';
import type { OrderFacts, SupportTools } from './facts.js';

const minutes = (n: number) => `${n} minute${n === 1 ? '' : 's'}`;

function statusSentence(f: OrderFacts): string {
  const eta = f.eta_minutes === null ? '' : ` It should reach you in about ${minutes(f.eta_minutes)}.`;
  switch (f.status) {
    case 'PLACED':
      return f.payment_status === 'PAID'
        ? `Your order is placed and paid, and is waiting for the restaurant to accept it.${eta}`
        : 'Your order is placed, but the payment has not been confirmed yet. The restaurant can accept it once the payment succeeds.';
    case 'ACCEPTED':
      return `The restaurant has accepted your order and is preparing it.${eta}`;
    case 'READY':
      return f.rider_assigned
        ? `Your food is ready and a rider is on the way to the restaurant to collect it.${eta}`
        : `Your food is ready and we are finding a rider for it.${eta}`;
    case 'PICKED_UP':
      return `Your rider has picked up your order and is on the way to you.${eta}`;
    case 'DELIVERED':
      return 'Your order has been delivered.';
    case 'CANCELLED':
      return `Your order was cancelled.${f.payment_status === 'REFUND_PENDING' ? ' Your refund is pending.' : ''}`;
  }
}

function delaySentence({ delay, status }: OrderFacts): string {
  if (status === 'CANCELLED') return '';
  if (!delay.is_late) return status === 'DELIVERED' ? 'It arrived within the promised time.' : 'It is currently on time.';
  return `It is running late. ${delay.explanation}`;
}

const ASKS_WHY = /\b(why|late|delay\w*|slow|long|taking|stuck|wait\w*|reason|kyu\w*|kyo\w*|der)\b/i;
const ASKS_WHERE = /\b(where|status|track\w*|when|eta|arriv\w*|reach\w*|rider|order|food|kaha\w*|kab)\b/i;

/** Answers without a model. Used when no AI key is set, the model fails, or its answer does not match the facts. */
export async function answerByRules(question: string, tools: SupportTools): Promise<string> {
  await tools.getOrderStatus();
  const why = ASKS_WHY.test(question);
  if (why) await tools.getDelayReason();
  const { facts } = await tools.load();
  const parts = [statusSentence(facts)];
  if (why || facts.delay.is_late) parts.push(delaySentence(facts));
  if (!why && !ASKS_WHERE.test(question)) parts.push('I can help with where an order is and why it is late.');
  return parts.filter(Boolean).join(' ');
}

/** Wording that claims a status, and the statuses for which that claim is true. */
const CLAIMS: [RegExp, Status[]][] = [
  [/\bdelivered\b/i, ['DELIVERED']],
  [/\bcancel+ed\b/i, ['CANCELLED']],
  [/\b(picked up|collected|out for delivery|on (its|the) way to you)\b/i, ['PICKED_UP', 'DELIVERED']],
  [/\b(is|being|currently) (being )?(prepar\w+|cook\w+)\b/i, ['ACCEPTED']],
  [/\bready\b/i, ['READY', 'PICKED_UP', 'DELIVERED']],
];

/**
 * Checks a model's answer against the facts. It is deliberately strict: a true sentence such as
 * "not delivered yet" is rejected as well, which costs only a fall back to the rule-based answer.
 */
export function matchesFacts(answer: string, f: OrderFacts): boolean {
  if (CLAIMS.some(([claim, trueFor]) => claim.test(answer) && !trueFor.includes(f.status))) return false;
  if (/\b(late|delayed)\b/i.test(answer) && !/\b(not|isn't|n't) (running )?(late|delayed)\b/i.test(answer) && !f.delay.is_late) return false;
  const numbers = [...answer.matchAll(/(\d+)\s*(?:-\s*\d+\s*)?(?:min|minutes?|mins)\b/gi)].map((m) => Number(m[1]));
  if (numbers.some((n) => f.eta_minutes === null || Math.abs(n - f.eta_minutes) > 1)) return false;
  return !/\b\d+\s*(hours?|hrs?)\b|\b\d{1,2}[:.]\d{2}\b/i.test(answer);
}
