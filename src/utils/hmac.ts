import crypto from 'node:crypto';

export interface ParsedSignature {
  timestamp: number;
  v1: string;
}

export function parseSignatureHeader(header: string | undefined): ParsedSignature | null {
  if (!header) return null;
  let tStr: string | undefined;
  let v1: string | undefined;

  for (const part of header.split(',')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key === 't') tStr = val;
    if (key === 'v1') v1 = val;
  }

  if (!tStr || !v1 || !/^\d+$/.test(tStr) || !/^[0-9a-fA-F]{64}$/.test(v1)) {
    return null;
  }

  const timestamp = Number.parseInt(tStr, 10);
  if (!Number.isSafeInteger(timestamp)) return null;

  return { timestamp, v1: v1.toLowerCase() };
}

export function computeWebhookSignature(secret: string, timestamp: number, rawBody: string | Buffer): string {
  const bodyStr = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
  const payload = `${timestamp}.${bodyStr}`;
  return crypto.createHmac('sha256', secret).update(payload, 'utf8').digest('hex');
}

export function formatSignatureHeader(secret: string, timestamp: number, rawBody: string | Buffer): string {
  const v1 = computeWebhookSignature(secret, timestamp, rawBody);
  return `t=${timestamp},v1=${v1}`;
}

export function verifyWebhookSignature(params: {
  secret: string;
  header: string | undefined;
  rawBody: string | Buffer;
  toleranceSeconds: number;
  nowSeconds?: number;
}): { ok: true; timestamp: number } | { ok: false; reason: string } {
  const parsed = parseSignatureHeader(params.header);
  if (!parsed) {
    return { ok: false, reason: 'Missing or malformed X-Signature header' };
  }

  if (params.toleranceSeconds > 0) {
    const now = params.nowSeconds ?? Math.floor(Date.now() / 1000);
    if (Math.abs(now - parsed.timestamp) > params.toleranceSeconds) {
      return { ok: false, reason: 'Webhook signature timestamp outside allowed tolerance' };
    }
  }

  const expectedHex = computeWebhookSignature(params.secret, parsed.timestamp, params.rawBody);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const actualBuf = Buffer.from(parsed.v1, 'hex');

  if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
    return { ok: false, reason: 'Webhook signature verification failed' };
  }

  return { ok: true, timestamp: parsed.timestamp };
}
