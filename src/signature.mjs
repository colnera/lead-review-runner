import { createHmac, timingSafeEqual } from 'node:crypto';

export const DEFAULT_MAX_TIMESTAMP_SKEW_SECONDS = 300;
export const EXPECTED_EVENT = 'pull_request.review_requested';
export const MERGE_EVENT = 'submission.accepted';
export const SUPPORTED_EVENTS = new Set([EXPECTED_EVENT, MERGE_EVENT]);

/**
 * Computes Colnera's canonical project webhook HMAC-SHA256 signature:
 *   X-Colnera-Signature-256: sha256=<hmac(secret, "{timestamp}.{rawBody}")>
 */
export function signWebhook(secret, timestamp, rawBody) {
  const digest = createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`, 'utf8')
    .digest('hex');
  return `sha256=${digest}`;
}

/**
 * Verifies headers, timestamp window, and constant-time HMAC signature against the decoded UTF-8 request body.
 */
export function verifyWebhookRequest({
  headers,
  rawBody,
  secret,
  nowSeconds = Math.floor(Date.now() / 1000),
  maxSkewSeconds = DEFAULT_MAX_TIMESTAMP_SKEW_SECONDS,
}) {
  if (typeof secret !== 'string' || secret.length === 0) {
    return { ok: false, status: 500, code: 'missing_secret', message: 'Webhook secret is not configured.' };
  }

  const normalized = normalizeHeaders(headers);
  const event = normalized['x-colnera-event'];
  const deliveryId = normalized['x-colnera-delivery'];
  const rawTimestamp = normalized['x-colnera-timestamp'];
  const signature = normalized['x-colnera-signature-256'];

  if (!SUPPORTED_EVENTS.has(event)) {
    return { ok: false, status: 400, code: 'unsupported_event', message: 'Unsupported or missing X-Colnera-Event header.' };
  }

  if (typeof deliveryId !== 'string' || !isUuid(deliveryId)) {
    return { ok: false, status: 400, code: 'invalid_delivery_id', message: 'Missing or invalid X-Colnera-Delivery header.' };
  }

  if (typeof rawTimestamp !== 'string' || !/^\d+$/.test(rawTimestamp)) {
    return { ok: false, status: 401, code: 'invalid_timestamp', message: 'Missing or invalid X-Colnera-Timestamp header.' };
  }

  const timestamp = Number.parseInt(rawTimestamp, 10);
  if (!Number.isSafeInteger(timestamp)) {
    return { ok: false, status: 401, code: 'invalid_timestamp', message: 'Timestamp is out of range.' };
  }

  if (Math.abs(nowSeconds - timestamp) > maxSkewSeconds) {
    return { ok: false, status: 401, code: 'expired_timestamp', message: 'Webhook timestamp is outside the allowed replay window.' };
  }

  if (typeof signature !== 'string' || !/^sha256=[0-9a-f]{64}$/.test(signature)) {
    return { ok: false, status: 401, code: 'invalid_signature', message: 'Missing or malformed X-Colnera-Signature-256 header.' };
  }

  const expected = signWebhook(secret, timestamp, rawBody);
  const actualBuf = Buffer.from(signature, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    return { ok: false, status: 401, code: 'invalid_signature', message: 'Webhook signature verification failed.' };
  }

  return {
    ok: true,
    event,
    deliveryId: deliveryId.toLowerCase(),
    timestamp,
  };
}

export function isUuid(value) {
  return typeof value === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function normalizeHeaders(headers) {
  const out = {};
  for (const [key, value] of Object.entries(headers ?? {})) {
    out[key.toLowerCase()] = Array.isArray(value) ? value[0] : value;
  }
  return out;
}
