import { readFileSync } from 'node:fs';

/**
 * Opt-in, comment-only GitHub feedback.
 *
 * Trust boundaries:
 * - Posting is off unless the operator sets RUNNER_GITHUB_POSTING=comment.
 * - The posting credential is separate from the read token, lives only in this module's
 *   private fields, and is never passed to the model/client subprocess.
 * - The only write is POST .../pulls/{n}/reviews with event COMMENT and commit_id = the
 *   requested head SHA. Destination, event and commit come from the signed, bound request
 *   stored in the AgentRun, never from model output.
 * - Model output is untrusted: it is size-capped and neutralized (mentions, references,
 *   commands, raw HTML, entities, control and bidi characters) before it becomes the body.
 * - Before posting, the PR is rechecked (open, not draft, same base repo, same head SHA).
 * - Each attempt is persisted before the POST. An ambiguous response is reconciled no sooner
 *   than DEFAULT_RECONCILE_DELAY_MS later by listing the PR's reviews for the operator
 *   identity, commit and body marker; only if none is found is it posted again, at most once.
 */

export const REVIEW_EVENT = 'COMMENT';
export const POSTING_MODE = 'comment';
export const MARKER_PREFIX = 'colnera-lead-review:v1';

/** GitHub's review body limit is 65,536 characters; keep the model part well under it. */
export const DEFAULT_MAX_SUMMARY_CHARS = 60_000;
const GITHUB_BODY_LIMIT = 65_536;
const DEFAULT_API_BASE = 'https://api.github.com';
const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
/** One post plus at most one re-post, and only after reconciliation found nothing. */
const MAX_POSTS = 2;
/** GitHub may finish a timed-out request later; wait this long before reconciling it. */
export const DEFAULT_RECONCILE_DELAY_MS = 60_000;
const MAX_TIMER_MS = 2 ** 31 - 1;
const MAX_REVIEW_PAGES = 10;

const ACTIVE_PUBLICATION = new Set(['pending', 'posting']);
const ZWSP = '\u200B';
const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})/;

/**
 * Reads the posting switch and credential from the runner's own environment.
 * Error messages never contain the token value.
 */
export function loadPostingConfig(env = process.env, { readFile = (path) => readFileSync(path, 'utf8') } = {}) {
  const mode = String(env.RUNNER_GITHUB_POSTING ?? '').trim().toLowerCase();
  if (mode === '' || mode === 'off') {
    return { enabled: false, token: null, login: null };
  }
  if (mode !== POSTING_MODE) {
    throw new Error('RUNNER_GITHUB_POSTING must be "comment" (comment-only reviews) or unset/"off".');
  }

  const tokenFile = String(env.RUNNER_POSTING_TOKEN_FILE ?? '').trim();
  const tokenEnv = String(env.COLNERA_POSTING_GITHUB_TOKEN ?? '').trim();
  if (tokenFile && tokenEnv) {
    throw new Error('Set only one of RUNNER_POSTING_TOKEN_FILE or COLNERA_POSTING_GITHUB_TOKEN.');
  }

  let token = tokenEnv;
  if (tokenFile) {
    try {
      token = String(readFile(tokenFile)).trim();
    } catch {
      throw new Error('RUNNER_POSTING_TOKEN_FILE could not be read.');
    }
  }
  if (!token) {
    throw new Error('Comment-only posting needs a separate operator credential: set RUNNER_POSTING_TOKEN_FILE (preferred) or COLNERA_POSTING_GITHUB_TOKEN.');
  }
  if (/\s/.test(token)) {
    throw new Error('The posting credential must be a single token without whitespace.');
  }
  for (const name of ['GITHUB_TOKEN', 'GH_TOKEN']) {
    const other = String(env[name] ?? '').trim();
    if (other && other === token) {
      throw new Error(`The posting credential must differ from ${name} (the read-only review token).`);
    }
  }

  const login = String(env.RUNNER_POSTING_LOGIN ?? '').trim();
  if (login && !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/.test(login)) {
    throw new Error('RUNNER_POSTING_LOGIN must be a GitHub login (for an App, "<slug>[bot]").');
  }

  return { enabled: true, token, login: login || null };
}

const fromCodePoint = (n) => String.fromCodePoint(n);

/**
 * Invisible or layout-changing characters removed from model output: C0/C1 controls (except
 * newline and tab), soft hyphen, Arabic letter mark, Mongolian vowel separator, zero-width
 * characters (except the emoji joiner U+200D), line/paragraph separators, bidi controls,
 * word joiners, invisible operators, the byte-order mark and the Unicode tag block.
 */
const INVISIBLE_RANGES = [
  [0x0000, 0x0008], [0x000b, 0x001f], [0x007f, 0x009f], [0x00ad, 0x00ad], [0x061c, 0x061c],
  [0x180e, 0x180e], [0x200b, 0x200c], [0x200e, 0x200f], [0x2028, 0x202e], [0x2060, 0x2064],
  [0x2066, 0x2069], [0xfeff, 0xfeff], [0xe0000, 0xe007f],
];
const INVISIBLE = new RegExp(
  `[${INVISIBLE_RANGES.map(([a, b]) => (a === b ? fromCodePoint(a) : `${fromCodePoint(a)}-${fromCodePoint(b)}`)).join('')}]`,
  'gu',
);
const GITHUB_THREAD_PATH = String.raw`github\.com\/[^\s/]+\/[^\s/]+\/(?:issues|pull|discussions)\/\d+`;
const THREAD_URL_WITH_SCHEME = new RegExp(String.raw`(https?:)(\/\/(?:www\.)?${GITHUB_THREAD_PATH})`, 'gi');
const THREAD_URL_WWW = new RegExp(String.raw`\bwww\.(?=${GITHUB_THREAD_PATH})`, 'gi');

/**
 * Neutralizes untrusted model output for a GitHub Markdown review body.
 * Returns { text, truncated }. Inserted zero-width spaces are invisible when rendered.
 * The size cap applies after sanitizing, in UTF-16 code units (what GitHub's limit counts).
 */
export function sanitizeModelOutput(raw, { maxChars = DEFAULT_MAX_SUMMARY_CHARS } = {}) {
  let text = String(raw ?? '').replace(/\r\n?/g, '\n').replace(INVISIBLE, '');

  text = text
    // @user, @org/team, @claude, @dependabot ... never notify or trigger bots.
    .replace(/@(?=[A-Za-z0-9_-])/g, `@${ZWSP}`)
    // #123, owner/repo#123 and GH-123 never cross-reference other issues or PRs.
    .replace(/#(?=\d)/g, `#${ZWSP}`)
    .replace(/\bGH-(?=\d)/gi, (m) => `${m}${ZWSP}`)
    // Issue/PR/discussion URLs, with or without a scheme, would also create cross-references.
    .replace(THREAD_URL_WITH_SCHEME, `$1${ZWSP}$2`)
    .replace(THREAD_URL_WWW, `www${ZWSP}.`)
    // Raw HTML (including comments that could hide text or forge the runner's marker).
    .replace(/<(?=[A-Za-z!/?])/g, `<${ZWSP}`)
    // Character references that could decode into a mention or markup.
    .replace(/&(?=#|[A-Za-z][A-Za-z0-9]*;)/g, `&${ZWSP}`)
    // Images post as plain links, so rendering the review fetches nothing.
    .replace(/!\[/g, `!${ZWSP}[`)
    // Every `]:` and `](` gets a zero-width space between the bracket and what follows, anywhere
    // in the text. Link reference definitions (also in list items, with escaped or multi-line
    // labels) and the `[//]: # (...)` comment idiom never render; inline links can hide their
    // URL behind empty text (`[](url)`) and carry hover-only titles. All of them become plain,
    // visible text, so nothing in the review is hidden from later readers.
    .replace(/\](?=[(:])/g, `]${ZWSP}`)
    // Slash commands read by bots from the start of a line (/approve, /merge, /lgtm ...).
    .replace(/^([ \t>]*)\//gm, `$1${ZWSP}/`);

  let truncated = false;
  if (text.length > maxChars) {
    let end = maxChars;
    const last = text.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) {
      end -= 1; // never split a surrogate pair
    }
    text = text.slice(0, end);
    truncated = true;
  }

  // Close an unbalanced code fence so the runner's footer renders outside it.
  let openFence = null;
  for (const line of text.split('\n')) {
    const match = FENCE_LINE.exec(line);
    if (!match) continue;
    const fence = match[1];
    if (openFence === null) {
      openFence = fence;
    } else if (fence[0] === openFence[0] && fence.length >= openFence.length) {
      openFence = null;
    }
  }
  if (openFence !== null) {
    text = `${text}\n${openFence}`;
  }

  return { text: text.trim(), truncated };
}

export function reviewMarker(run) {
  return `<!-- ${MARKER_PREFIX} request_id=${run.request_id} head_sha=${run.head_sha} -->`;
}

/**
 * Builds the review body. Only `summary` is model-controlled; every other line is fixed
 * runner text built from the stored, signed request.
 */
export function buildReviewBody(run, { maxSummaryChars = DEFAULT_MAX_SUMMARY_CHARS } = {}) {
  const { text, truncated } = sanitizeModelOutput(run.result?.summary ?? '', { maxChars: maxSummaryChars });
  const lines = [
    '### Lead review runner · advisory comment',
    '',
    `Automated review of commit \`${run.head_sha}\` (request \`${run.request_id}\`). Comment only: it does not approve, request changes or merge, and it never accepts a Colnera task.`,
    '',
  ];
  if (run.result?.diff_truncated) {
    lines.push('> The diff exceeded the runner limit, so only part of it was reviewed.', '');
  }
  lines.push(text || '_The review client returned no findings text._', '');
  if (truncated) {
    lines.push('_The review text was shortened to fit the comment limit._', '');
  }
  lines.push(reviewMarker(run));
  const body = lines.join('\n');
  if (body.length > GITHUB_BODY_LIMIT) {
    throw new Error('Review body exceeds the GitHub limit; lower maxSummaryChars.');
  }
  return body;
}

const ALLOWED_REQUESTS = [
  { method: 'GET', pattern: /^\/user$/ },
  { method: 'GET', pattern: /^\/repositories\/\d+\/pulls\/\d+\/reviews\?per_page=100&page=\d+$/ },
  { method: 'POST', pattern: /^\/repositories\/\d+\/pulls\/\d+\/reviews$/ },
];

function assertAllowed(method, path) {
  if (!ALLOWED_REQUESTS.some((rule) => rule.method === method && rule.pattern.test(path))) {
    throw new Error(`Refusing GitHub request outside the comment-only allowlist: ${method} ${path.split('?')[0]}`);
  }
}

/**
 * The only component that holds the posting credential. It can resolve its own identity,
 * list a PR's reviews and create a COMMENT review. Every other request is refused.
 */
export class GitHubReviewPoster {
  #token;
  #login;

  constructor({ token, login = null, apiBaseUrl = DEFAULT_API_BASE, fetchImpl = fetch, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS }) {
    if (typeof token !== 'string' || token.length === 0) {
      throw new Error('GitHubReviewPoster needs a posting credential.');
    }
    this.#token = token;
    this.#login = login;
    this.apiBaseUrl = apiBaseUrl.replace(/\/+$/, '');
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  toJSON() {
    return { apiBaseUrl: this.apiBaseUrl, login: this.#login };
  }

  async resolveIdentity() {
    if (this.#login) return this.#login;
    const response = await this.#request('GET', '/user');
    if (!response.ok) {
      throw new Error(`Could not resolve the posting identity (HTTP ${response.status}). For a GitHub App token set RUNNER_POSTING_LOGIN.`);
    }
    const user = await response.json();
    if (typeof user?.login !== 'string' || user.login.length === 0) {
      throw new Error('Could not resolve the posting identity: no login returned.');
    }
    this.#login = user.login;
    return this.#login;
  }

  async listReviews({ githubRepositoryId, prNumber }) {
    const reviews = [];
    for (let page = 1; page <= MAX_REVIEW_PAGES; page += 1) {
      const response = await this.#request('GET', `/repositories/${githubRepositoryId}/pulls/${prNumber}/reviews?per_page=100&page=${page}`);
      if (!response.ok) {
        throw new Error(`Listing reviews failed with HTTP ${response.status}.`);
      }
      const batch = await response.json();
      if (!Array.isArray(batch)) {
        throw new Error('Listing reviews returned an unexpected body.');
      }
      reviews.push(...batch);
      if (batch.length < 100) return reviews;
    }
    throw new Error(`The pull request has more than ${MAX_REVIEW_PAGES * 100} reviews; cannot reconcile safely.`);
  }

  /**
   * Returns { ok: true, id } on success, { ok: false, ambiguous: false } when GitHub
   * definitely refused (4xx), and { ok: false, ambiguous: true } when a review may exist.
   */
  async createCommentReview({ githubRepositoryId, prNumber, headSha, body }) {
    const path = `/repositories/${githubRepositoryId}/pulls/${prNumber}/reviews`;
    assertAllowed('POST', path);
    if (typeof headSha !== 'string' || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(headSha)) {
      throw new Error('Refusing to post a review without a full head SHA.');
    }
    const payload = JSON.stringify({ commit_id: headSha, event: REVIEW_EVENT, body });
    let response;
    try {
      response = await this.#request('POST', path, payload);
    } catch (error) {
      const reason = error?.name === 'AbortError' ? 'timed out' : 'network error';
      return { ok: false, ambiguous: true, error: `Posting the review failed (${reason}); outcome unknown.` };
    }
    if (response.status >= 200 && response.status < 300) {
      let review = null;
      try {
        review = await response.json();
      } catch {
        // Fall through to ambiguous.
      }
      if (Number.isSafeInteger(review?.id) && review.id > 0) {
        return { ok: true, id: review.id, login: typeof review?.user?.login === 'string' ? review.user.login : null };
      }
      return { ok: false, ambiguous: true, error: 'GitHub accepted the review but returned no review ID.' };
    }
    if (response.status >= 400 && response.status < 500) {
      return { ok: false, ambiguous: false, http_status: response.status, error: `GitHub refused the review with HTTP ${response.status}.` };
    }
    return { ok: false, ambiguous: true, http_status: response.status, error: `GitHub answered HTTP ${response.status}; outcome unknown.` };
  }

  async #request(method, path, body = undefined) {
    assertAllowed(method, path);
    const headers = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${this.#token}`,
      'User-Agent': 'Colnera-Lead-Review-Runner/0.1',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.fetchImpl(`${this.apiBaseUrl}${path}`, {
        method,
        headers,
        body,
        redirect: 'error',
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Publishes one comment-only review per AgentRun, durably and idempotently.
 * AgentRun.publication.status: pending -> posting -> posted | reconciled | skipped_* | failed.
 *
 * An ambiguous POST (timeout, network error, 5xx, 2xx without an ID) is never retried in the
 * same pass: GitHub may still finish it. The run stays `posting` and is reconciled once
 * `reconcileDelayMs` has passed since the attempt (by a timer, or at the next startup). Only
 * when reconciliation finds no review is it posted again, and at most once.
 */
export class CommentReviewPublisher {
  #inflight = new Set();
  #timers = new Map();
  #halted = null;

  constructor({
    store,
    github,
    poster,
    reconcileDelayMs = DEFAULT_RECONCILE_DELAY_MS,
    maxSummaryChars = DEFAULT_MAX_SUMMARY_CHARS,
    now = () => Date.now(),
    schedule = defaultSchedule,
  }) {
    this.store = store;
    this.github = github;
    this.poster = poster;
    this.reconcileDelayMs = reconcileDelayMs;
    this.maxSummaryChars = maxSummaryChars;
    this.now = now;
    this.schedule = schedule;
  }

  /** Cancels pending reconciliation timers (their runs stay `posting` for the next startup). */
  close() {
    for (const handle of this.#timers.values()) {
      clearTimeout(handle);
    }
    this.#timers.clear();
  }

  async publish(requestId) {
    if (this.#inflight.has(requestId)) {
      return this.store.getRun(requestId);
    }
    this.#inflight.add(requestId);
    try {
      return await this.#publish(requestId);
    } finally {
      this.#inflight.delete(requestId);
    }
  }

  async #publish(requestId) {
    let run = this.store.getRun(requestId);
    if (!run || !ACTIVE_PUBLICATION.has(run.publication?.status)) {
      return run;
    }
    if (run.status !== 'completed') {
      return this.#finish(run, { status: 'skipped_no_result', reason: `Review status is ${run.status}.` });
    }
    if (this.#halted) {
      return this.#finish(run, { status: 'failed', reason: this.#halted });
    }

    let login;
    try {
      login = await this.poster.resolveIdentity();
    } catch (error) {
      // Keep the run pending (or posting) so the next startup retries once the identity resolves.
      return this.#patch(run, { last_error: messageOf(error) });
    }
    if (run.publication.operator_login && run.publication.operator_login.toLowerCase() !== login.toLowerCase()) {
      return this.#finish(run, {
        status: 'failed',
        reason: 'The posting identity changed since an earlier attempt; reconcile by hand before posting again.',
      });
    }

    const target = {
      githubRepositoryId: run.github_repository_id,
      prNumber: run.pr_number,
    };
    let body;
    try {
      body = buildReviewBody(run, { maxSummaryChars: this.maxSummaryChars });
    } catch (error) {
      return this.#finish(run, { status: 'failed', reason: messageOf(error) });
    }
    const attempts = run.publication.attempts ?? 0;

    if (run.publication.status === 'posting') {
      const lastAttempt = Date.parse(run.publication.last_attempt_at ?? '');
      const waited = Number.isFinite(lastAttempt) ? this.now() - lastAttempt : Number.POSITIVE_INFINITY;
      if (waited < this.reconcileDelayMs) {
        this.#scheduleReconcile(requestId, this.reconcileDelayMs - waited);
        return run;
      }
      let existing;
      try {
        existing = await this.#findExisting(target, run.head_sha, login, reviewMarker(run));
      } catch (error) {
        // Cannot prove absence: stay `posting` and try again later.
        this.#scheduleReconcile(requestId, this.reconcileDelayMs);
        return this.#patch(run, { last_error: `Reconciliation failed: ${messageOf(error)}` });
      }
      if (existing) {
        return this.#finish(run, { status: 'reconciled', reason: null }, existing.id);
      }
      if (attempts >= MAX_POSTS) {
        return this.#finish(run, {
          status: 'failed',
          reason: `No review was found after ${attempts} posting attempts; nothing more is posted.`,
        });
      }
    }

    let check;
    try {
      check = await this.github.inspectPullRequest({ ...target, expectedHeadSha: run.head_sha });
    } catch (error) {
      if (run.publication.status === 'posting') {
        this.#scheduleReconcile(requestId, this.reconcileDelayMs);
      }
      return this.#patch(run, { last_error: `Recheck failed: ${messageOf(error)}` });
    }
    if (!check.eligible) {
      return this.#finish(run, { status: check.status, reason: check.reason });
    }

    // Write-ahead: persist the attempt before the request, so a crash is reconciled, never blindly retried.
    run = this.#patch(run, {
      status: 'posting',
      attempts: attempts + 1,
      operator_login: login,
      last_attempt_at: new Date(this.now()).toISOString(),
    });

    let outcome;
    try {
      outcome = await this.poster.createCommentReview({ ...target, headSha: run.head_sha, body });
    } catch (error) {
      // Refused before any request left the runner (allowlist or input validation).
      return this.#finish(run, { status: 'failed', reason: messageOf(error) });
    }
    if (outcome.ok) {
      if (typeof outcome.login !== 'string' || outcome.login.toLowerCase() !== login.toLowerCase()) {
        // Reconciliation would never match this author, so stop posting until the operator fixes it.
        this.#halted = `GitHub posted as ${String(outcome.login)}, not the configured identity ${login}. Posting is halted; fix RUNNER_POSTING_LOGIN or the credential and restart.`;
        return this.#finish(run, { status: 'failed', reason: this.#halted }, outcome.id);
      }
      return this.#finish(run, { status: 'posted', reason: null }, outcome.id);
    }
    if (!outcome.ambiguous) {
      return this.#finish(run, { status: 'failed', reason: outcome.error });
    }
    this.#scheduleReconcile(requestId, this.reconcileDelayMs);
    return this.#patch(run, { last_error: outcome.error });
  }

  #scheduleReconcile(requestId, delayMs) {
    if (this.#timers.has(requestId)) return;
    const handle = this.schedule(() => {
      this.#timers.delete(requestId);
      this.publish(requestId).catch((error) => {
        console.error(`[lead-review-runner] Reconciliation failed for run ${requestId}:`, messageOf(error));
      });
    }, clampDelay(delayMs, this.reconcileDelayMs));
    this.#timers.set(requestId, handle);
  }

  async #findExisting(target, headSha, login, marker) {
    const reviews = await this.poster.listReviews(target);
    const wanted = login.toLowerCase();
    return reviews.find((review) => typeof review?.user?.login === 'string'
      && review.user.login.toLowerCase() === wanted
      && typeof review.commit_id === 'string'
      && review.commit_id.toLowerCase() === headSha
      && typeof review.body === 'string'
      && review.body.split('\n').some((line) => line.trim() === marker)
      && Number.isSafeInteger(review.id)) ?? null;
  }

  #patch(run, patch) {
    const current = this.store.getRun(run.request_id) ?? run;
    return this.store.updateRun(run.request_id, {
      publication: { ...current.publication, ...patch },
    });
  }

  #finish(run, { status, reason }, reviewId = null) {
    const current = this.store.getRun(run.request_id) ?? run;
    return this.store.updateRun(run.request_id, {
      github_review_id: reviewId ?? current.github_review_id ?? null,
      publication: {
        ...current.publication,
        status,
        reason,
        finished_at: new Date(this.now()).toISOString(),
      },
    });
  }
}

function defaultSchedule(fn, ms) {
  const handle = setTimeout(fn, ms);
  handle.unref?.();
  return handle;
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Keeps a reconcile timer within [0, reconcileDelayMs] and below setTimeout's 2^31-1 ms limit, so
 * a `last_attempt_at` in the future (a clock change) waits one window instead of overflowing
 * to 1 ms and spinning.
 */
export function clampDelay(delayMs, maxMs) {
  const ceiling = Math.min(Math.max(0, Number(maxMs) || 0), MAX_TIMER_MS);
  const value = Number.isFinite(delayMs) ? delayMs : ceiling;
  return Math.min(Math.max(0, value), ceiling);
}
