import http from 'node:http';
import https from 'node:https';
import { verifyWebhookRequest } from './signature.mjs';
import { parseAndBindPayload } from './payload.mjs';

const DEFAULT_MAX_BODY_BYTES = 64 * 1024;
const DEFAULT_WEBHOOK_PATH = '/webhooks/colnera';

/**
 * Creates the signed webhook receiver server (HTTPS when tls { key, cert } is supplied,
 * or HTTP when behind a TLS-terminating reverse proxy / in local tests).
 *
 * Acknowledges receipt (202 Accepted or 200 OK on idempotent duplicate) ONLY after
 * durably persisting the AgentRun, and dispatches runner execution asynchronously so
 * Colnera's outbound webhook queue finishes well before the model starts.
 */
export function createWebhookServer({
  secret,
  allowedRepositoryIds,
  allowedProjectIds = null,
  store,
  runner,
  merger = null,
  webhookPath = DEFAULT_WEBHOOK_PATH,
  maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
  maxSkewSeconds = 300,
  nowSeconds = () => Math.floor(Date.now() / 1000),
  tls = null,
  onRunFinished = null,
}) {
  const inflight = new Set();

  const handler = async (req, res) => {
    try {
      await handleRequest(req, res);
    } catch {
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'internal_error', message: 'Internal runner error.' });
      }
    }
  };

  const handleRequest = async (req, res) => {
    const urlPath = (req.url ?? '/').split('?')[0];

    if (req.method === 'GET' && urlPath === '/health') {
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method !== 'POST' || urlPath !== webhookPath) {
      sendJson(res, 404, { error: 'not_found' });
      return;
    }

    const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
    if (!contentType.startsWith('application/json')) {
      sendJson(res, 415, { error: 'unsupported_media_type', message: 'Content-Type must be application/json.' });
      return;
    }

    let rawBody;
    try {
      rawBody = await readBody(req, maxBodyBytes);
    } catch (error) {
      if (error?.code === 'PAYLOAD_TOO_LARGE') {
        sendJson(res, 413, { error: 'payload_too_large', message: 'Request body exceeds size limit.' });
        return;
      }
      sendJson(res, 400, { error: 'bad_request', message: 'Failed to read request body.' });
      return;
    }

    const sig = verifyWebhookRequest({
      headers: req.headers,
      rawBody,
      secret,
      nowSeconds: nowSeconds(),
      maxSkewSeconds,
    });
    if (!sig.ok) {
      sendJson(res, sig.status, { error: sig.code, message: sig.message });
      return;
    }

    const parsed = parseAndBindPayload({
      rawBody,
      headerEvent: sig.event,
      headerDeliveryId: sig.deliveryId,
      allowedRepositoryIds,
      allowedProjectIds,
    });
    if (!parsed.ok) {
      sendJson(res, parsed.status, { error: parsed.code, message: parsed.message });
      return;
    }

    const recorded = store.recordAccepted(parsed.request, sig.timestamp);
    if (recorded.outcome === 'conflict' || recorded.outcome === 'replay') {
      sendJson(res, 409, { error: recorded.outcome, message: recorded.message });
      return;
    }

    if (recorded.outcome === 'duplicate') {
      sendJson(res, 200, {
        accepted: true,
        duplicate: true,
        request_id: recorded.run.request_id,
        head_sha: recorded.run.head_sha,
        status: recorded.run.status,
      });
      return;
    }

    // Respond immediately after durable storage; execute review asynchronously.
    sendJson(res, 202, {
      accepted: true,
      duplicate: false,
      request_id: recorded.run.request_id,
      head_sha: recorded.run.head_sha,
      status: recorded.run.status,
    });

    const executor = recorded.run.kind === 'merge' ? merger : runner;
    if (executor) {
      const task = new Promise((resolve) => {
        setImmediate(async () => {
          try {
            const finalRun = await executor.execute(recorded.run.request_id);
            onRunFinished?.(finalRun);
          } catch {
            // Errors are recorded on the durable run by LeadReviewRunner / PullRequestMerger.
          } finally {
            resolve();
          }
        });
      });
      inflight.add(task);
      task.finally(() => inflight.delete(task));
    } else if (recorded.run.kind === 'merge') {
      store.updateRun(recorded.run.request_id, {
        status: 'skipped_merge_disabled',
        completed_at: new Date().toISOString(),
        result: {
          head_sha: recorded.run.head_sha,
          merged: false,
          skip_reason: 'Runner auto-merge is not enabled (set RUNNER_AUTO_MERGE=1).',
          error: null,
        },
      });
    }
  };

  const server = tls
    ? https.createServer({ key: tls.key, cert: tls.cert }, handler)
    : http.createServer(handler);

  server.waitForIdle = async () => {
    while (inflight.size > 0) {
      await Promise.all([...inflight]);
    }
  };

  return server;
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let failed = false;

    req.on('data', (chunk) => {
      if (failed) return;
      total += chunk.length;
      if (total > maxBytes) {
        failed = true;
        const err = new Error('Payload too large');
        err.code = 'PAYLOAD_TOO_LARGE';
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!failed) {
        resolve(Buffer.concat(chunks).toString('utf8'));
      }
    });
    req.on('error', (err) => {
      if (!failed) {
        failed = true;
        reject(err);
      }
    });
  });
}

function sendJson(res, statusCode, body) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload, 'utf8'),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}
