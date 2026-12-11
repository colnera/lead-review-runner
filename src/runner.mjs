/**
 * Executes an accepted AgentRun for a single exact pull request head SHA.
 *
 * Lifecycle:
 *   accepted -> running -> (skipped_* | completed | timed_out | failed)
 *
 * Results are saved against the exact reviewed head_sha in DurableRunStore.
 *
 * GitHub feedback is a separate, opt-in step: without a `publisher` nothing is posted
 * and a completed run records `publication.status = 'disabled'`. With a CommentReviewPublisher,
 * a completed run records `publication.status = 'pending'` in the same durable write as the
 * result, then the publisher posts one comment-only review (see publisher.mjs).
 */
export class LeadReviewRunner {
  constructor({ store, github, client, publisher = null }) {
    this.store = store;
    this.github = github;
    this.client = client;
    this.publisher = publisher;
  }

  /**
   * Recovers any unfinished runs left in `accepted` or `running` after a runner crash/restart.
   * Re-runs each unfinished request cleanly against its exact requested head_sha.
   */
  async recoverUnfinished() {
    const recovered = [];
    for (const run of this.store.listRuns()) {
      if (run.kind === 'merge') {
        continue;
      }
      if (run.status === 'completed' && UNFINISHED_PUBLICATION.has(run.publication?.status)) {
        try {
          recovered.push(await this.#publish(run.request_id));
        } catch (err) {
          console.error(`[lead-review-runner] Publication recovery failed for run ${run.request_id}:`, err instanceof Error ? err.message : String(err));
        }
        continue;
      }
      if (run.status === 'accepted' || run.status === 'running') {
        try {
          if (run.status === 'running') {
            this.store.updateRun(run.request_id, { status: 'accepted' });
          }
          recovered.push(await this.execute(run.request_id));
        } catch (err) {
          console.error(`[lead-review-runner] Recovery failed for run ${run.request_id}:`, err instanceof Error ? err.message : String(err));
        }
      }
    }
    return recovered;
  }

  async execute(requestId) {
    const run = this.store.getRun(requestId);
    if (!run) {
      throw new Error(`Cannot execute unknown AgentRun: ${requestId}`);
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
        return this.store.updateRun(requestId, {
          status: inspection.status,
          completed_at: new Date().toISOString(),
          result: {
            head_sha: run.head_sha,
            skip_reason: inspection.reason,
            summary: null,
            error: null,
          },
        });
      }

      const { diff, truncated: diffTruncated, byteLength: diffBytes } = await this.github.fetchPullRequestDiff({
        githubRepositoryId: run.github_repository_id,
        prNumber: run.pr_number,
      });

      // Re-verify PR state and exact head SHA after reading the diff so a mid-fetch push cannot taint the review.
      const postDiffCheck = await this.github.inspectPullRequest({
        githubRepositoryId: run.github_repository_id,
        prNumber: run.pr_number,
        expectedHeadSha: run.head_sha,
      });
      if (!postDiffCheck.eligible) {
        return this.store.updateRun(requestId, {
          status: postDiffCheck.status,
          completed_at: new Date().toISOString(),
          result: {
            head_sha: run.head_sha,
            skip_reason: postDiffCheck.reason,
            summary: null,
            error: null,
          },
        });
      }

      const outcome = await this.client.run({
        request: run,
        pr: inspection.pr,
        diff,
        diffTruncated,
      });

      const completedRun = this.store.updateRun(requestId, {
        status: outcome.status,
        publication: outcome.status === 'completed'
          ? { status: this.publisher ? 'pending' : 'disabled', attempts: 0 }
          : null,
        completed_at: new Date().toISOString(),
        result: {
          head_sha: run.head_sha,
          is_fork: inspection.pr.is_fork,
          diff_bytes: diffBytes,
          diff_truncated: diffTruncated,
          exit_code: outcome.exit_code ?? null,
          duration_ms: outcome.duration_ms ?? null,
          summary: outcome.summary ?? '',
          error: outcome.error ?? null,
          skip_reason: null,
        },
      });
      if (completedRun.publication?.status !== 'pending') {
        return completedRun;
      }
    } catch (error) {
      return this.store.updateRun(requestId, {
        status: 'failed',
        completed_at: new Date().toISOString(),
        result: {
          head_sha: run.head_sha,
          skip_reason: null,
          summary: null,
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
    // Publishing runs outside the review try/catch so a posting problem never rewrites the review result.
    return this.#publish(requestId);
  }

  /** Posts (or, when posting was switched off since, records 'disabled' for) a pending publication. */
  async #publish(requestId) {
    if (this.publisher) {
      return this.publisher.publish(requestId);
    }
    const run = this.store.getRun(requestId);
    return this.store.updateRun(requestId, {
      publication: { ...run.publication, status: 'disabled', reason: 'GitHub posting is not enabled on this runner.' },
    });
  }
}

const UNFINISHED_PUBLICATION = new Set(['pending', 'posting']);
