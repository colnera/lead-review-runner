import { EXPECTED_EVENT, MERGE_EVENT, SUPPORTED_EVENTS, isUuid } from './signature.mjs';

const FULL_SHA_PATTERN = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const REPO_FULL_NAME_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const ALLOWED_MERGE_METHODS = new Set(['merge', 'squash', 'rebase']);

/**
 * Validates signed `pull_request.review_requested` and `submission.accepted` payloads and binds
 * them to the runner's configured repository (and optional project) allowlist.
 */
export function parseAndBindPayload({
  rawBody,
  headerEvent,
  headerDeliveryId,
  allowedRepositoryIds,
  allowedProjectIds = null,
}) {
  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return { ok: false, status: 400, code: 'invalid_json', message: 'Request body must be valid JSON.' };
  }

  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, status: 400, code: 'invalid_payload', message: 'Request body must be a JSON object.' };
  }

  if (!SUPPORTED_EVENTS.has(payload.event) || payload.event !== headerEvent) {
    return { ok: false, status: 400, code: 'event_mismatch', message: 'Payload event does not match header.' };
  }

  if (!isUuid(payload.delivery_id) || payload.delivery_id.toLowerCase() !== headerDeliveryId.toLowerCase()) {
    return { ok: false, status: 400, code: 'delivery_mismatch', message: 'Payload delivery_id does not match X-Colnera-Delivery.' };
  }

  const isMerge = payload.event === MERGE_EVENT;
  const rawRequestId = isMerge ? payload.merge_request_id : payload.review_request_id;
  if (!isUuid(rawRequestId)) {
    return {
      ok: false,
      status: 400,
      code: 'invalid_request_id',
      message: isMerge ? 'Missing or invalid merge_request_id.' : 'Missing or invalid review_request_id.',
    };
  }

  if (!isUuid(payload.project_id)) {
    return { ok: false, status: 400, code: 'invalid_project_id', message: 'Missing or invalid project_id.' };
  }

  if (typeof payload.occurred_at !== 'string' || Number.isNaN(Date.parse(payload.occurred_at))) {
    return { ok: false, status: 400, code: 'invalid_occurred_at', message: 'Missing or invalid occurred_at timestamp.' };
  }

  const repo = payload.repository;
  if (repo === null || typeof repo !== 'object' || Array.isArray(repo)) {
    return { ok: false, status: 400, code: 'invalid_repository', message: 'Missing repository object.' };
  }

  const githubRepositoryId = repo.github_repository_id;
  if (!Number.isSafeInteger(githubRepositoryId) || githubRepositoryId <= 0) {
    return { ok: false, status: 400, code: 'invalid_repository_id', message: 'repository.github_repository_id must be a positive integer.' };
  }

  if (typeof repo.full_name !== 'string' || !REPO_FULL_NAME_PATTERN.test(repo.full_name)) {
    return { ok: false, status: 400, code: 'invalid_repository_name', message: 'repository.full_name must be owner/repo.' };
  }

  const pr = payload.pull_request;
  if (pr === null || typeof pr !== 'object' || Array.isArray(pr)) {
    return { ok: false, status: 400, code: 'invalid_pull_request', message: 'Missing pull_request object.' };
  }

  if (!Number.isSafeInteger(pr.number) || pr.number <= 0) {
    return { ok: false, status: 400, code: 'invalid_pr_number', message: 'pull_request.number must be a positive integer.' };
  }

  if (typeof pr.head_sha !== 'string' || !FULL_SHA_PATTERN.test(pr.head_sha.toLowerCase())) {
    return { ok: false, status: 400, code: 'invalid_head_sha', message: 'pull_request.head_sha must be a full hex commit SHA.' };
  }

  let mergeExtra = {};
  if (isMerge) {
    if (!isUuid(payload.task_id)) {
      return { ok: false, status: 400, code: 'invalid_task_id', message: 'Missing or invalid task_id.' };
    }
    if (!isUuid(payload.submission_id)) {
      return { ok: false, status: 400, code: 'invalid_submission_id', message: 'Missing or invalid submission_id.' };
    }
    if (payload.review_id !== null && payload.review_id !== undefined && !isUuid(payload.review_id)) {
      return { ok: false, status: 400, code: 'invalid_review_id', message: 'review_id must be a UUID when present.' };
    }
    const rawMethod = pr.merge_method ?? null;
    if (rawMethod !== null && (typeof rawMethod !== 'string' || !ALLOWED_MERGE_METHODS.has(rawMethod))) {
      return { ok: false, status: 400, code: 'invalid_merge_method', message: 'pull_request.merge_method must be merge, squash, rebase, or null.' };
    }
    mergeExtra = {
      task_id: payload.task_id.toLowerCase(),
      task_number: Number.isSafeInteger(payload.task_number) && payload.task_number > 0 ? payload.task_number : null,
      submission_id: payload.submission_id.toLowerCase(),
      review_id: typeof payload.review_id === 'string' ? payload.review_id.toLowerCase() : null,
      merge_method: rawMethod,
    };
  }

  const allowedRepos = new Set(allowedRepositoryIds ?? []);
  if (allowedRepos.size === 0 || !allowedRepos.has(githubRepositoryId)) {
    return { ok: false, status: 403, code: 'repository_not_bound', message: 'Repository is not bound to this runner.' };
  }

  if (allowedProjectIds !== null) {
    const allowedProjects = new Set([...allowedProjectIds].map((id) => id.toLowerCase()));
    if (!allowedProjects.has(payload.project_id.toLowerCase())) {
      return { ok: false, status: 403, code: 'project_not_bound', message: 'Project is not bound to this runner.' };
    }
  }

  return {
    ok: true,
    request: {
      kind: isMerge ? 'merge' : 'review',
      event: isMerge ? MERGE_EVENT : EXPECTED_EVENT,
      request_id: rawRequestId.toLowerCase(),
      delivery_id: payload.delivery_id.toLowerCase(),
      occurred_at: payload.occurred_at,
      project_id: payload.project_id.toLowerCase(),
      github_repository_id: githubRepositoryId,
      repository_full_name: repo.full_name,
      pr_number: pr.number,
      head_sha: pr.head_sha.toLowerCase(),
      ...mergeExtra,
    },
  };
}
