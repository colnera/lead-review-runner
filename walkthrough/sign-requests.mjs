// Signs two synthetic review requests for the walkthrough, the way Colnera signs project webhooks:
//
//   X-Colnera-Signature-256: sha256=<hex HMAC-SHA256(secret, "{timestamp}.{body}")>
//
// It computes the HMAC itself, independently of src/signature.mjs, so the walkthrough checks the
// runner against the documented scheme. Every value is synthetic, and the secret is the one run.mjs
// uses, not a real webhook secret.
//
//   node walkthrough/sign-requests.mjs > signed.json
//   node walkthrough/run.mjs signed.json
//
// Or just `node walkthrough/run.mjs`, which signs fresh requests itself.
import { createHmac, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const WALKTHROUGH_SECRET = 'whsec_synthetic_walkthrough_only';

export function signRequests({ secret = WALKTHROUGH_SECRET, now = new Date() } = {}) {
  const projectId = randomUUID();
  const out = {};
  for (const [label, headSha] of [['current', 'a1'.repeat(20)], ['stale', 'b2'.repeat(20)]]) {
    const payload = {
      event: 'pull_request.review_requested',
      delivery_id: randomUUID(),
      occurred_at: now.toISOString().replace(/\.\d{3}Z$/, 'Z'),
      review_request_id: randomUUID(),
      project_id: projectId,
      repository: { github_repository_id: 123456, full_name: 'example/review-demo' },
      pull_request: { number: 42, head_sha: headSha },
    };
    const timestamp = Math.floor(now.getTime() / 1000);
    const body = JSON.stringify(payload);
    const digest = createHmac('sha256', secret).update(`${timestamp}.${body}`, 'utf8').digest('hex');
    out[label] = { body, timestamp, signature: `sha256=${digest}`, delivery_id: payload.delivery_id };
  }
  return out;
}

const entry = process.argv[1];
if (entry && realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))) {
  process.stdout.write(`${JSON.stringify(signRequests())}\n`);
}
