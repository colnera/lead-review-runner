#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DurableRunStore } from './store.mjs';
import { ReadOnlyGitHubClient } from './github.mjs';
import { HeadlessReviewClient } from './client.mjs';
import { LeadReviewRunner } from './runner.mjs';
import { createWebhookServer } from './server.mjs';
import { CommentReviewPublisher, GitHubReviewPoster, loadPostingConfig } from './publisher.mjs';
import { GhCliMerger, PullRequestMerger, loadMergeConfig, scrubMergeEnv } from './merger.mjs';

export function parseStrictPositiveInt(raw, name, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  const str = String(raw ?? '').trim();
  if (!/^\d+$/.test(str)) {
    throw new Error(`${name} must be a positive integer.`);
  }
  const value = Number.parseInt(str, 10);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be between ${min} and ${max}.`);
  }
  return value;
}

/** Names of the posting-credential variables removed from the runner's environment at startup. */
export const POSTING_SECRET_ENV_KEYS = Object.freeze(['COLNERA_POSTING_GITHUB_TOKEN', 'RUNNER_POSTING_TOKEN_FILE']);

/**
 * Drops the posting credential (and its file path) from the given environment so later child
 * processes can't inherit it. Note this can't clear the copy the OS kept at exec time
 * (/proc/<pid>/environ on Linux); see the README.
 */
export function scrubPostingEnv(env = process.env) {
  for (const key of POSTING_SECRET_ENV_KEYS) {
    delete env[key];
  }
  return env;
}

function parseIdList(raw) {
  return String(raw ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => parseStrictPositiveInt(item, 'COLNERA_ALLOWED_REPO_IDS'));
}

function parseUuidList(raw) {
  const items = String(raw ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return items.length > 0 ? items : null;
}

export const USAGE = `Usage: lead-review-runner [--help | --version]

Receives Colnera's signed project webhooks, reviews the requested pull request head
with a headless Claude Code client, and (opt-in) posts one comment-only review or
merges an accepted pull request pinned to the accepted commit.

Configuration comes from environment variables:

  Required
    COLNERA_WEBHOOK_SECRET        Signing secret of this runner's address in Colnera.
    COLNERA_ALLOWED_REPO_IDS      Comma-separated numeric GitHub repository IDs.
    GITHUB_TOKEN                  Read-only token (Pull requests and Contents: read).
    RUNNER_TLS_CERT, RUNNER_TLS_KEY
                                  PEM files for HTTPS. Or RUNNER_ALLOW_INSECURE_HTTP=1,
                                  only behind a TLS-terminating reverse proxy.
    ANTHROPIC_API_KEY             Used by the headless Claude Code client.

  Optional
    COLNERA_ALLOWED_PROJECT_IDS   Comma-separated Colnera project IDs to accept.
    RUNNER_HOST, RUNNER_PORT      Listen address (default 127.0.0.1:8443).
    RUNNER_STATE_DIR              Run state directory (default ./.runner-state).
    RUNNER_TIMEOUT_MS             Review client timeout in ms (default 120000).
    RUNNER_CLIENT_CMD             Client binary (default "claude").
    RUNNER_GITHUB_POSTING         "comment" posts comment-only reviews; unset or "off" keeps
                                  results on the runner.
    RUNNER_POSTING_TOKEN_FILE     Posting credential file (or COLNERA_POSTING_GITHUB_TOKEN).
    RUNNER_POSTING_LOGIN          Posting login; required for a GitHub App ("<slug>[bot]").
    RUNNER_AUTO_MERGE             "1" merges accepted pull requests with the GitHub CLI.
    RUNNER_MERGE_TOKEN_FILE       Merge credential file (or COLNERA_MERGE_GITHUB_TOKEN).

Webhook path: /webhooks/colnera
`;

function packageVersion() {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * True when this file is the program's entry point, including when it starts through the
 * npm `bin` symlink or shim (process.argv[1] is then the link, not this file).
 */
function isEntryPoint() {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    const self = realpathSync(fileURLToPath(import.meta.url));
    const target = realpathSync(entry);
    return process.platform === 'win32' ? self.toLowerCase() === target.toLowerCase() : self === target;
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  const cliArgs = process.argv.slice(2);
  if (cliArgs.includes('--help') || cliArgs.includes('-h')) {
    process.stdout.write(USAGE);
    process.exit(0);
  }
  if (cliArgs.includes('--version') || cliArgs.includes('-v')) {
    console.log(packageVersion());
    process.exit(0);
  }
  if (cliArgs.length > 0) {
    console.error(`Unknown argument: ${cliArgs[0]}\n\n${USAGE}`);
    process.exit(2);
  }
  const secret = process.env.COLNERA_WEBHOOK_SECRET ?? '';
  const githubToken = process.env.GITHUB_TOKEN ?? '';
  const stateDir = resolve(process.env.RUNNER_STATE_DIR ?? './.runner-state');
  const host = process.env.RUNNER_HOST ?? '127.0.0.1';
  const tlsCertPath = process.env.RUNNER_TLS_CERT ?? '';
  const tlsKeyPath = process.env.RUNNER_TLS_KEY ?? '';
  const allowPlainHttp = process.env.RUNNER_ALLOW_INSECURE_HTTP === '1';

  let allowedRepositoryIds;
  let port;
  let timeoutMs;
  let posting;
  let mergeConfig;
  try {
    posting = loadPostingConfig(process.env);
    mergeConfig = loadMergeConfig(process.env);
    allowedRepositoryIds = parseIdList(process.env.COLNERA_ALLOWED_REPO_IDS);
    port = parseStrictPositiveInt(process.env.RUNNER_PORT ?? '8443', 'RUNNER_PORT', { min: 1, max: 65535 });
    timeoutMs = parseStrictPositiveInt(process.env.RUNNER_TIMEOUT_MS ?? '120000', 'RUNNER_TIMEOUT_MS', { min: 1000, max: 3_600_000 });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }

  // Drop posting & merge credentials from the environment so no child review agent can inherit write tokens.
  scrubPostingEnv(process.env);
  scrubMergeEnv(process.env);

  const allowedProjectIds = parseUuidList(process.env.COLNERA_ALLOWED_PROJECT_IDS);

  if (!secret) {
    console.error('Missing required COLNERA_WEBHOOK_SECRET.');
    process.exit(1);
  }
  if (allowedRepositoryIds.length === 0) {
    console.error('Missing required COLNERA_ALLOWED_REPO_IDS (comma-separated numeric GitHub repo IDs).');
    process.exit(1);
  }
  if (!githubToken) {
    console.error('Missing required GITHUB_TOKEN (read-only PR token for the runner).');
    process.exit(1);
  }
  if ((!tlsCertPath || !tlsKeyPath) && !allowPlainHttp) {
    console.error('TLS is required. Set RUNNER_TLS_CERT and RUNNER_TLS_KEY (or RUNNER_ALLOW_INSECURE_HTTP=1 only behind a TLS reverse proxy).');
    process.exit(1);
  }

  const tls = tlsCertPath && tlsKeyPath
    ? { cert: readFileSync(tlsCertPath), key: readFileSync(tlsKeyPath) }
    : null;

  const store = new DurableRunStore(stateDir);
  store.pruneDeliveries();
  const github = new ReadOnlyGitHubClient({ token: githubToken });
  const client = new HeadlessReviewClient({
    command: process.env.RUNNER_CLIENT_CMD ?? 'claude',
    timeoutMs,
  });
  const publisher = posting.enabled
    ? new CommentReviewPublisher({
      store,
      github,
      poster: new GitHubReviewPoster({ token: posting.token, login: posting.login }),
    })
    : null;
  posting = null;
  const runner = new LeadReviewRunner({ store, github, client, publisher });
  const merger = mergeConfig.enabled
    ? new PullRequestMerger({
      store,
      github,
      mergeExecutor: new GhCliMerger({ token: mergeConfig.token }),
      onMergeFailed: ({ run, reason }) => {
        console.warn(JSON.stringify({
          event: 'submission_merge.failed',
          request_id: run.request_id,
          task_id: run.task_id ?? null,
          pr_number: run.pr_number,
          head_sha: run.head_sha,
          reason,
        }));
      },
    })
    : null;
  mergeConfig = null;

  const server = createWebhookServer({
    secret,
    allowedRepositoryIds,
    allowedProjectIds,
    store,
    runner,
    merger,
    tls,
    onRunFinished: (run) => {
      console.log(JSON.stringify({
        event: run.kind === 'merge' ? 'submission_merge.finished' : 'agent_run.finished',
        request_id: run.request_id,
        head_sha: run.head_sha,
        status: run.status,
        publication: run.publication?.status ?? null,
        github_review_id: run.github_review_id ?? null,
      }));
    },
  });

  server.listen(port, host, () => {
    const scheme = tls ? 'https' : 'http';
    console.log(`Colnera lead review runner listening on ${scheme}://${host}:${port}/webhooks/colnera`);
    console.log(publisher
      ? 'GitHub posting: comment-only reviews enabled (RUNNER_GITHUB_POSTING=comment).'
      : 'GitHub posting: off. Results stay on the runner.');
    console.log(merger
      ? 'GitHub merge on acceptance: enabled (RUNNER_AUTO_MERGE=1, pinned to reviewed head_sha).'
      : 'GitHub merge on acceptance: off (set RUNNER_AUTO_MERGE=1 to merge accepted PRs).');
    // Recover any runs left in accepted/running by a previous crash.
    runner.recoverUnfinished().catch((error) => {
      console.error('Failed to recover unfinished runs on startup:', error);
    });
    merger?.recoverUnfinished().catch((error) => {
      console.error('Failed to recover unfinished merge runs on startup:', error);
    });
  });
}
