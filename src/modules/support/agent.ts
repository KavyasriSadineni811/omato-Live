import type { AppConfig } from '../../config.js';
import type { DelayClassification } from '../../types/domain.js';
import {
  SUPPORT_TOOL_DEFINITIONS,
  type SupportToolkit,
  type ToolCallTrace
} from './tools.js';

export interface SupportAnswer {
  answer: string;
  order_id: string | null;
  status: string | null;
  eta_seconds: number | null;
  delay_classification: DelayClassification | null;
  tool_calls: ToolCallTrace[];
  grounded: true;
  mode: 'gemini-tools' | 'openai-tools' | 'deterministic-tools';
}

const SYSTEM_PROMPT = [
  'You are Tomato Live AI Support.',
  'Always call the provided tools before answering any question about an order.',
  'NEVER invent, guess, or fabricate an order status, ETA, payment status, or rider location.',
  'Quote only facts returned verbatim by tool calls.',
  'Be concise, helpful, and include the classified delay reason when explaining lateness.'
].join(' ');

function formatEta(etaSeconds: number | null | undefined): string {
  if (typeof etaSeconds !== 'number' || !Number.isFinite(etaSeconds)) return 'unavailable';
  if (etaSeconds < 60) return `${Math.round(etaSeconds)} seconds`;
  const mins = Math.round(etaSeconds / 60);
  return `${mins} minute${mins === 1 ? '' : 's'} (${Math.round(etaSeconds)}s)`;
}

function buildDeterministicAnswer(
  question: string,
  statusRes: Record<string, unknown>,
  trackingRes: Record<string, unknown>,
  delay: DelayClassification
): string {
  if (!statusRes.found) {
    return `I checked our live order system and could not find order '${String(statusRes.order_id)}'. Please verify the order ID.`;
  }

  const orderId = String(statusRes.order_id);
  const status = String(statusRes.status);
  const paymentStatus = String(statusRes.payment_status);
  const riderId = statusRes.rider_id ? String(statusRes.rider_id) : null;
  const etaSeconds =
    typeof trackingRes.eta_seconds === 'number'
      ? trackingRes.eta_seconds
      : typeof statusRes.eta_seconds === 'number'
        ? statusRes.eta_seconds
        : null;
  const distM =
    typeof trackingRes.distance_to_target_m === 'number'
      ? `${trackingRes.distance_to_target_m}m`
      : null;

  const qLower = question.toLowerCase();
  const askingWhyLate =
    qLower.includes('late') ||
    qLower.includes('delay') ||
    qLower.includes('why') ||
    qLower.includes('slow') ||
    qLower.includes('stuck');

  const lines: string[] = [];

  if (status === 'DELIVERED') {
    lines.push(`Order ${orderId} has been DELIVERED (at ${String(statusRes.delivered_at)}).`);
  } else if (status === 'CANCELLED') {
    lines.push(
      `Order ${orderId} is CANCELLED (reason: ${String(statusRes.cancel_reason ?? 'unspecified')}, payment status: ${paymentStatus}).`
    );
  } else if (status === 'PICKED_UP') {
    const riderDesc = riderId
      ? `Rider ${riderId} (${String(trackingRes.rider_status ?? 'ONLINE')})`
      : 'Your rider';
    const distDesc = distM ? `, approximately ${distM} from your drop-off` : '';
    lines.push(
      `Order ${orderId} is currently PICKED_UP and on the way. ${riderDesc} is en route${distDesc}. Live ETA: ${formatEta(etaSeconds)}.`
    );
  } else if (status === 'READY') {
    if (riderId) {
      const distDesc = distM ? `, ${distM} from pickup` : '';
      lines.push(
        `Order ${orderId} is READY at the restaurant and assigned to rider ${riderId} (${String(trackingRes.rider_status ?? 'ONLINE')}${distDesc}). Live ETA: ${formatEta(etaSeconds)}.`
      );
    } else {
      lines.push(
        `Order ${orderId} is READY at the restaurant and awaiting rider assignment (dispatch status: ${String(statusRes.dispatch_status)}). Estimated ETA: ${formatEta(etaSeconds)}.`
      );
    }
  } else if (status === 'ACCEPTED') {
    lines.push(
      `Order ${orderId} is ACCEPTED by the restaurant and being prepared (payment status: ${paymentStatus}). Estimated ETA: ${formatEta(etaSeconds)}.`
    );
  } else {
    lines.push(
      `Order ${orderId} is currently PLACED (payment status: ${paymentStatus}). It cannot be accepted until payment succeeds.`
    );
  }

  if (askingWhyLate || delay.reason !== 'ON_TIME') {
    if (delay.reason === 'ON_TIME') {
      lines.push(
        `Delay check: ${delay.reason} — no active delay detected (${delay.evidence.join('; ')}).`
      );
    } else if (delay.reason !== 'DELIVERED') {
      lines.push(
        `Delay classification: ${delay.reason} (severity: ${delay.severity}, ops queue: ${delay.ops_queue}). Evidence: ${delay.evidence.join('; ')}. Recommended action: ${delay.recommended_action}.`
      );
    }
  }

  return lines.join(' ');
}

export class SupportAgent {
  constructor(
    private readonly toolkit: SupportToolkit,
    private readonly config: AppConfig
  ) {}

  async ask(question: string, orderId: string): Promise<SupportAnswer> {
    if (this.config.openaiApiKey) {
      try {
        return await this.runOpenAiToolLoop(question, orderId);
      } catch {
        // Gracefully fall back to deterministic tool execution if external API fails.
      }
    }

    if (this.config.geminiApiKey) {
      try {
        return await this.runGeminiToolLoop(question, orderId);
      } catch {
        // Gracefully fall back to deterministic tool execution if external API fails.
      }
    }

    return this.runDeterministic(question, orderId);
  }

  private async runDeterministic(question: string, orderId: string): Promise<SupportAnswer> {
    const traces: ToolCallTrace[] = [];
    const statusTrace = await this.toolkit.executeTool('get_order_status', { order_id: orderId });
    traces.push(statusTrace);

    const timelineTrace = await this.toolkit.executeTool('get_order_timeline', { order_id: orderId });
    traces.push(timelineTrace);

    const trackingTrace = await this.toolkit.executeTool('get_rider_tracking', { order_id: orderId });
    traces.push(trackingTrace);

    const delayTrace = await this.toolkit.executeTool('classify_delay_reason', { order_id: orderId });
    traces.push(delayTrace);

    const delay = delayTrace.result as unknown as DelayClassification;
    const answer = buildDeterministicAnswer(question, statusTrace.result, trackingTrace.result, delay);

    const eta =
      typeof trackingTrace.result.eta_seconds === 'number'
        ? trackingTrace.result.eta_seconds
        : typeof statusTrace.result.eta_seconds === 'number'
          ? statusTrace.result.eta_seconds
          : null;

    return {
      answer,
      order_id: statusTrace.result.found ? orderId : null,
      status: statusTrace.result.found ? String(statusTrace.result.status) : null,
      eta_seconds: statusTrace.result.found ? eta : null,
      delay_classification: statusTrace.result.found ? delay : null,
      tool_calls: traces,
      grounded: true,
      mode: 'deterministic-tools'
    };
  }

  private async runOpenAiToolLoop(question: string, orderId: string): Promise<SupportAnswer> {
    const traces: ToolCallTrace[] = [];
    const messages: Array<Record<string, unknown>> = [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: `Order ID: ${orderId}\nQuestion: ${question}` }
    ];

    const tools = SUPPORT_TOOL_DEFINITIONS.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.parameters }
    }));

    for (let step = 0; step < 4; step++) {
      const resp = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.config.openaiApiKey}`
        },
        body: JSON.stringify({
          model: this.config.openaiModel,
          temperature: 0,
          messages,
          tools,
          tool_choice: step === 0 ? 'required' : 'auto'
        })
      });

      if (!resp.ok) throw new Error(`OpenAI API error: ${resp.status}`);
      const json = (await resp.json()) as {
        choices: Array<{
          message: {
            role: string;
            content: string | null;
            tool_calls?: Array<{
              id: string;
              function: { name: string; arguments: string };
            }>;
          };
        }>;
      };

      const msg = json.choices[0]?.message;
      if (!msg) break;
      messages.push(msg as unknown as Record<string, unknown>);

      if (msg.tool_calls && msg.tool_calls.length > 0) {
        for (const call of msg.tool_calls) {
          const parsedArgs = JSON.parse(call.function.arguments || '{}') as Record<string, unknown>;
          const trace = await this.toolkit.executeTool(call.function.name, {
            order_id: parsedArgs.order_id ?? orderId
          });
          traces.push(trace);
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: JSON.stringify(trace.result)
          });
        }
        continue;
      }

      if (msg.content && traces.length > 0) {
        const statusRes = this.toolkit.getOrderStatus(orderId);
        const delay = this.toolkit.classifyDelayReason(orderId);
        return {
          answer: msg.content,
          order_id: statusRes.found ? orderId : null,
          status: statusRes.found ? String(statusRes.status) : null,
          eta_seconds: typeof statusRes.eta_seconds === 'number' ? statusRes.eta_seconds : null,
          delay_classification: statusRes.found ? delay : null,
          tool_calls: traces,
          grounded: true,
          mode: 'openai-tools'
        };
      }
    }

    return this.runDeterministic(question, orderId);
  }

  private async runGeminiToolLoop(question: string, orderId: string): Promise<SupportAnswer> {
    const traces: ToolCallTrace[] = [];
    const contents: Array<Record<string, unknown>> = [
      { role: 'user', parts: [{ text: `Order ID: ${orderId}\nQuestion: ${question}` }] }
    ];
    const functionDeclarations = SUPPORT_TOOL_DEFINITIONS.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters
    }));

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${this.config.geminiModel}:generateContent?key=${this.config.geminiApiKey}`;

    for (let step = 0; step < 4; step++) {
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
          contents,
          tools: [{ functionDeclarations }],
          generationConfig: { temperature: 0 }
        })
      });
      if (!resp.ok) throw new Error(`Gemini API error: ${resp.status}`);
      const json = (await resp.json()) as {
        candidates?: Array<{
          content?: {
            parts?: Array<{
              text?: string;
              functionCall?: { name: string; args?: Record<string, unknown> };
            }>;
          };
        }>;
      };

      const parts = json.candidates?.[0]?.content?.parts ?? [];
      const fnCalls = parts.filter((p) => p.functionCall);

      if (fnCalls.length > 0) {
        contents.push({ role: 'model', parts });
        const responseParts: Array<Record<string, unknown>> = [];
        for (const call of fnCalls) {
          const fc = call.functionCall!;
          const trace = await this.toolkit.executeTool(fc.name, {
            order_id: fc.args?.order_id ?? orderId
          });
          traces.push(trace);
          responseParts.push({
            functionResponse: {
              name: fc.name,
              response: trace.result
            }
          });
        }
        contents.push({ role: 'user', parts: responseParts });
        continue;
      }

      const text = parts.map((p) => p.text ?? '').join('').trim();
      if (text && traces.length > 0) {
        const statusRes = this.toolkit.getOrderStatus(orderId);
        const delay = this.toolkit.classifyDelayReason(orderId);
        return {
          answer: text,
          order_id: statusRes.found ? orderId : null,
          status: statusRes.found ? String(statusRes.status) : null,
          eta_seconds: typeof statusRes.eta_seconds === 'number' ? statusRes.eta_seconds : null,
          delay_classification: statusRes.found ? delay : null,
          tool_calls: traces,
          grounded: true,
          mode: 'gemini-tools'
        };
      }
    }

    return this.runDeterministic(question, orderId);
  }
}
