import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const ALLOWED_MERGE_METHODS = new Set(['merge', 'squash', 'rebase']);
const DEFAULT_MERGE_TIMEOUT_MS = 60_000;

/** Env keys carrying merge credentials, scrubbed from process.env before spawning AI review clients. */
export const MERGE_SECRET_ENV_KEYS = Object.freeze(['COLNERA_MERGE_GITHUB_TOKEN', 'RUNNER_MERGE_TOKEN_FILE']);

/** Drops merge credential env vars so child review processes cannot inherit write credentials. */
export function scrubMergeEnv(env = process.env) {
  for (const key of MERGE_SECRET_ENV_KEYS) {
    delete env[key];
  }
  return env;
}

/**
 * Loads opt-in runner merge settings from the environment (merge on acceptance).
 * Requires a dedicated merge credential separate from the read-only GITHUB_TOKEN.
 */
export function loadMergeConfig(env = process.env, { readFile = (path) => readFileSync(path, 'utf8') } = {}) {
  const rawEnabled = String(env.RUNNER_AUTO_MERGE ?? '').trim().toLowerCase();
  const enabled = rawEnabled === '1' || rawEnabled === 'true' || rawEnabled === 'yes';
  if (!enabled) {
    return { enabled: false, token: null };
  }

  const tokenFile = String(env.RUNNER_MERGE_TOKEN_FILE ?? '').trim();
  const inlineToken = String(env.COLNERA_MERGE_GITHUB_TOKEN ?? '').trim();
  if (tokenFile && inlineToken) {
    throw new Error('Set only one of RUNNER_MERGE_TOKEN_FILE or COLNERA_MERGE_GITHUB_TOKEN.');
  }

  let token = inlineToken;
  if (tokenFile) {
    try {
      token = String(readFile(tokenFile)).trim();
    } catch {
      throw new Error('RUNNER_MERGE_TOKEN_FILE could not be read.');
    }
  }
  if (!token) {
    throw new Error('RUNNER_AUTO_MERGE requires a dedicated merge credential: set RUNNER_MERGE_TOKEN_FILE (preferred) or COLNERA_MERGE_GITHUB_TOKEN.');
  }
  if (/\s/.test(token)) {
    throw new Error('The merge credential must be a single token without whitespace.');
  }
  for (const name of ['GITHUB_TOKEN', 'GH_TOKEN']) {
    const other = String(env[name] ?? '').trim();
    if (other && other === token) {
      throw new Error(`The merge credential must differ from ${name} (the read-only review token).`);
    }
  }

  return { enabled: true, token };
}

/**
 * Plain GitHub CLI merge executor (`gh pr merge --match-head-commit <sha>`).
 * Uses execFile with an explicit argument list (no shell interpolation), pins to the exact reviewed commit,
 * strips read-only GITHUB_TOKEN so `gh` always uses the dedicated merge credential, and resolves
 * "repository default" (`null`) into an explicit `--merge` / `--squash` / `--rebase` flag.
 */
export class GhCliMerger {
  constructor({ command = 'gh', token = null, timeoutMs = DEFAULT_MERGE_TIMEOUT_MS, execFileImpl = execFileAsync } = {}) {
    this.command = command;
    this.token = token;
    this.timeoutMs = timeoutMs;
    this.execFileImpl = execFileImpl;
  }

  #buildEnv() {
    const env = { ...process.env };
    delete env.GITHUB_TOKEN;
    delete env.GH_TOKEN;
    if (this.token) {
      env.GH_TOKEN = this.token;
    }
    return env;
  }

  async resolveDefaultMergeMethod(repoFullName, env) {
    const { stdout } = await this.execFileImpl(
      this.command,
      ['repo', 'view', repoFullName, '--json', 'mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed'],
      {
        env,
        timeout: this.timeoutMs,
        maxBuffer: 1024 * 1024,
      },
    );
    const repo = JSON.parse(String(stdout ?? '{}'));
    if (repo.mergeCommitAllowed === true) return 'merge';
    if (repo.squashMergeAllowed === true) return 'squash';
    if (repo.rebaseMergeAllowed === true) return 'rebase';

    if (
      repo.mergeCommitAllowed === false &&
      repo.squashMergeAllowed === false &&
      repo.rebaseMergeAllowed === false
    ) {
      throw new Error('Repository does not allow merge commits, squash merges, or rebase merges.');
    }

    throw new Error(
      'Repository merge settings were not returned for this merge token; set an explicit merge method in Colnera or grant repository metadata read access.',
    );
  }

  async merge({ repoFullName, prNumber, headSha, mergeMethod = null }) {
    if (!this.token) {
      return {
        merged: false,
        reason: 'Missing dedicated merge credential for gh pr merge.',
      };
    }

    const env = this.#buildEnv();

    let resolvedMethod = mergeMethod !== null && ALLOWED_MERGE_METHODS.has(mergeMethod) ? mergeMethod : null;
    if (resolvedMethod === null) {
      try {
        resolvedMethod = await this.resolveDefaultMergeMethod(repoFullName, env);
      } catch (error) {
        const stderr = typeof error?.stderr === 'string' ? error.stderr.trim() : '';
        const stdout = typeof error?.stdout === 'string' ? error.stdout.trim() : '';
        const message = stderr || stdout || (error instanceof Error ? error.message : String(error));
        return {
          merged: false,
          reason: `Could not resolve repository default merge method: ${message}`.slice(0, 500),
        };
      }
    }

    const args = ['pr', 'merge', String(prNumber), '--repo', repoFullName, '--match-head-commit', headSha, `--${resolvedMethod}`];

    try {
      const { stdout, stderr } = await this.execFileImpl(this.command, args, {
        env,
        timeout: this.timeoutMs,
        maxBuffer: 1024 * 1024,
      });
      return {
        merged: true,
        method: resolvedMethod,
        output: String(stdout ?? '').trim() || String(stderr ?? '').trim() || 'Merged pull request.',
      };
    } catch (error) {
      const stderr = typeof error?.stderr === 'string' ? error.stderr.trim() : '';
      const stdout = typeof error?.stdout === 'string' ? error.stdout.trim() : '';
      const message = stderr || stdout || (error instanceof Error ? error.message : String(error));
      return {
        merged: false,
        reason: message.slice(0, 500),
      };
    }
  }
}

/**
 * Executes accepted `submission.accepted` merge runs without AI judgement:
 * verifies the PR by numeric base repo ID, open/non-draft state, and exact reviewed head_sha, then merges
 * pinned to head_sha. Never merges unreviewed commits; reports failures to onMergeFailed for a briefing.
 */
export class PullRequestMerger {
  constructor({ store, github, mergeExecutor, onMergeFailed = null }) {
    this.store = store;
    this.github = github;
    this.mergeExecutor = mergeExecutor;
    this.onMergeFailed = onMergeFailed;
  }

  async recoverUnfinished() {
    const recovered = [];
    for (const run of this.store.listRuns()) {
      if (run.kind !== 'merge') {
        continue;
      }
      if (run.status === 'accepted' || run.status === 'running') {
        try {
          if (run.status === 'running') {
            this.store.updateRun(run.request_id, { status: 'accepted' });
          }
          recovered.push(await this.execute(run.request_id));
        } catch (err) {
          console.error(`[lead-review-runner] Merge recovery failed for run ${run.request_id}:`, err instanceof Error ? err.message : String(err));
        }
      }
    }
    return recovered;
  }

  async execute(requestId) {
    const run = this.store.getRun(requestId);
    if (!run || run.kind !== 'merge') {
      throw new Error(`Cannot execute unknown merge run: ${requestId}`);
    }
    if (run.status !== 'accepted') {
      return run;
    }

    this.store.updateRun(requestId, { status: 'running' });

    try {
      const inspection = await this.github.inspectPullRequest({
        githubRepositoryId: run.github_repository_id,
        prNumber: run.pr_number,
        expectedHeadSha: run.head_sha,
      });

      if (!inspection.eligible) {
        const skipped = this.store.updateRun(requestId, {
          status: inspection.status,
          completed_at: new Date().toISOString(),
          result: {
            head_sha: run.head_sha,
            merge_method: run.merge_method ?? null,
            merged: false,
            skip_reason: inspection.reason,
            error: null,
          },
        });
        if (inspection.status === 'skipped_stale_head') {
          await this.#notifyFailure(skipped, inspection.reason);
        }
        return skipped;
      }

      const repoFullName = inspection.pr.base_repo_full_name || run.repository_full_name;
      const outcome = await this.mergeExecutor.merge({
        repoFullName,
        prNumber: run.pr_number,
        headSha: run.head_sha,
        mergeMethod: run.merge_method ?? null,
      });

      if (outcome.merged) {
        return this.store.updateRun(requestId, {
          status: 'merged',
          completed_at: new Date().toISOString(),
          result: {
            head_sha: run.head_sha,
            merge_method: outcome.method ?? run.merge_method ?? null,
            merged: true,
            output: outcome.output ?? null,
            skip_reason: null,
            error: null,
          },
        });
      }

      const failed = this.store.updateRun(requestId, {
        status: 'merge_failed',
        completed_at: new Date().toISOString(),
        result: {
          head_sha: run.head_sha,
          merge_method: run.merge_method ?? null,
          merged: false,
          skip_reason: null,
          error: outcome.reason ?? 'GitHub refused the pull request merge.',
        },
      });
      await this.#notifyFailure(failed, failed.result.error);
      return failed;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const failed = this.store.updateRun(requestId, {
        status: 'merge_failed',
        completed_at: new Date().toISOString(),
        result: {
          head_sha: run.head_sha,
          merge_method: run.merge_method ?? null,
          merged: false,
          skip_reason: null,
          error: reason,
        },
      });
      await this.#notifyFailure(failed, reason);
      return failed;
    }
  }

  async #notifyFailure(run, reason) {
    if (!this.onMergeFailed) {
      return;
    }
    try {
      await this.onMergeFailed({ run, reason });
    } catch (err) {
      console.error(`[lead-review-runner] Merge failure briefing hook failed for ${run.request_id}:`, err instanceof Error ? err.message : String(err));
    }
  }
}
