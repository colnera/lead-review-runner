const DEFAULT_API_BASE = 'https://api.github.com';
const DEFAULT_MAX_DIFF_BYTES = 512 * 1024;
const DEFAULT_FETCH_TIMEOUT_MS = 15_000;

/**
 * Strictly read-only GitHub client used to inspect pull requests before a review.
 * Resolves the pull request by numeric base repository ID (/repositories/{id}/pulls/{number})
 * so repository renames or spoofed full_name payloads cannot redirect reads.
 * Never performs any write or comment requests.
 */
export class ReadOnlyGitHubClient {
  constructor({
    token,
    apiBaseUrl = DEFAULT_API_BASE,
    fetchImpl = fetch,
    maxDiffBytes = DEFAULT_MAX_DIFF_BYTES,
    timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  }) {
    this.token = token;
    this.apiBaseUrl = apiBaseUrl.replace(/\/+$/, '');
    this.fetchImpl = fetchImpl;
    this.maxDiffBytes = maxDiffBytes;
    this.timeoutMs = timeoutMs;
  }

  /**
   * Fetches PR metadata and verifies base repo ID, open state, non-draft state, and exact head SHA.
   */
  async inspectPullRequest({ githubRepositoryId, prNumber, expectedHeadSha }) {
    const url = `${this.apiBaseUrl}/repositories/${githubRepositoryId}/pulls/${prNumber}`;
    const response = await this.#get(url, 'application/vnd.github+json');

    if (response.status === 404 || response.status === 410) {
      return { eligible: false, status: 'skipped_closed', reason: 'Pull request not found or inaccessible.' };
    }
    if (!response.ok) {
      throw new Error(`GitHub PR read failed with HTTP ${response.status}.`);
    }

    const pr = await response.json();
    const actualBaseRepoId = pr?.base?.repo?.id;
    if (actualBaseRepoId !== githubRepositoryId) {
      return {
        eligible: false,
        status: 'skipped_repo_mismatch',
        reason: `Base repository ID mismatch (expected ${githubRepositoryId}, got ${String(actualBaseRepoId)}).`,
      };
    }

    if (pr.state !== 'open') {
      return {
        eligible: false,
        status: 'skipped_closed',
        reason: `Pull request state is ${String(pr.state)}.`,
      };
    }

    if (pr.draft === true) {
      return {
        eligible: false,
        status: 'skipped_draft',
        reason: 'Pull request is currently a draft.',
      };
    }

    const actualHeadSha = typeof pr?.head?.sha === 'string' ? pr.head.sha.toLowerCase() : '';
    if (actualHeadSha !== expectedHeadSha.toLowerCase()) {
      return {
        eligible: false,
        status: 'skipped_stale_head',
        reason: `Pull request head moved from ${expectedHeadSha} to ${actualHeadSha || 'unknown'}.`,
      };
    }

    const headRepoId = pr?.head?.repo?.id ?? null;
    const isFork = headRepoId === null || headRepoId !== actualBaseRepoId;

    return {
      eligible: true,
      pr: {
        number: prNumber,
        head_sha: actualHeadSha,
        base_sha: typeof pr?.base?.sha === 'string' ? pr.base.sha.toLowerCase() : null,
        base_ref: typeof pr?.base?.ref === 'string' ? pr.base.ref : '',
        head_ref: typeof pr?.head?.ref === 'string' ? pr.head.ref : '',
        base_repo_id: actualBaseRepoId,
        base_repo_full_name: typeof pr?.base?.repo?.full_name === 'string' ? pr.base.repo.full_name : '',
        is_fork: isFork,
        title: typeof pr?.title === 'string' ? pr.title : '',
        body: typeof pr?.body === 'string' ? pr.body : '',
        author_login: typeof pr?.user?.login === 'string' ? pr.user.login : 'unknown',
      },
    };
  }

  /**
   * Streams the unified diff for the pull request and stops reading as soon as maxDiffBytes
   * is reached so huge diffs cannot exhaust runner memory.
   */
  async fetchPullRequestDiff({ githubRepositoryId, prNumber }) {
    const url = `${this.apiBaseUrl}/repositories/${githubRepositoryId}/pulls/${prNumber}`;
    const response = await this.#get(url, 'application/vnd.github.v3.diff');
    if (!response.ok) {
      throw new Error(`GitHub diff read failed with HTTP ${response.status}.`);
    }

    if (!response.body || typeof response.body.getReader !== 'function') {
      const rawText = await response.text();
      const bytes = Buffer.byteLength(rawText, 'utf8');
      if (bytes <= this.maxDiffBytes) {
        return { diff: rawText, truncated: false, byteLength: bytes };
      }
      return {
        diff: Buffer.from(rawText, 'utf8').subarray(0, this.maxDiffBytes).toString('utf8'),
        truncated: true,
        byteLength: bytes,
      };
    }

    const reader = response.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    let truncated = false;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        if (totalBytes + buf.length > this.maxDiffBytes) {
          const remaining = this.maxDiffBytes - totalBytes;
          if (remaining > 0) {
            chunks.push(buf.subarray(0, remaining));
            totalBytes += remaining;
          }
          truncated = true;
          await reader.cancel();
          break;
        }
        chunks.push(buf);
        totalBytes += buf.length;
      }
    } finally {
      reader.releaseLock();
    }

    return {
      diff: Buffer.concat(chunks).toString('utf8'),
      truncated,
      byteLength: totalBytes,
    };
  }

  async #get(url, accept) {
    const headers = {
      Accept: accept,
      'User-Agent': 'Colnera-Lead-Review-Runner/0.1',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (typeof this.token === 'string' && this.token.length > 0) {
      headers.Authorization = `Bearer ${this.token}`;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.fetchImpl(url, {
        method: 'GET',
        headers,
        redirect: 'error',
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }
}
