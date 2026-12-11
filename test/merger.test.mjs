import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { signWebhook, MERGE_EVENT } from '../src/signature.mjs';
import { DurableRunStore } from '../src/store.mjs';
import { GhCliMerger, PullRequestMerger, loadMergeConfig, scrubMergeEnv } from '../src/merger.mjs';
import { createWebhookServer } from '../src/server.mjs';

const SECRET = 'whsec_test_merge_secret_0123456789abcdef';
const REPO_ID = 987654;
const PROJECT_ID = '01950000-0000-7000-8000-000000000010';
const HEAD_SHA = '1111111111111111111111111111111111111111';

function makeMergePayload(overrides = {}) {
  return {
    event: MERGE_EVENT,
    delivery_id: '01950000-0000-7000-8000-000000000101',
    occurred_at: '2026-12-07T05:00:00Z',
    merge_request_id: '01950000-0000-7000-8000-000000000201',
    project_id: PROJECT_ID,
    task_id: '01950000-0000-7000-8000-000000000301',
    task_number: 42,
    submission_id: '01950000-0000-7000-8000-000000000401',
    review_id: '01950000-0000-7000-8000-000000000501',
    repository: { github_repository_id: REPO_ID, full_name: 'acme/app' },
    pull_request: { number: 77, head_sha: HEAD_SHA, merge_method: 'squash' },
    ...overrides,
  };
}

async function postSigned(server, payload, timestamp = Math.floor(Date.now() / 1000)) {
  const rawBody = JSON.stringify(payload);
  const address = server.address();
  const res = await fetch(`http://127.0.0.1:${address.port}/webhooks/colnera`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Colnera-Event': payload.event,
      'X-Colnera-Delivery': payload.delivery_id,
      'X-Colnera-Timestamp': String(timestamp),
      'X-Colnera-Signature-256': signWebhook(SECRET, timestamp, rawBody),
    },
    body: rawBody,
  });
  return { status: res.status, body: await res.json() };
}

test('GhCliMerger pins merge to exact reviewed head_sha with explicit merge method and strips GITHUB_TOKEN', async () => {
  let captured = null;
  const origGithubToken = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'ghp_readonly_should_never_leak';
  try {
    const merger = new GhCliMerger({
      token: 'ghp_merge_secret',
      execFileImpl: async (cmd, args, opts) => {
        captured = { cmd, args, envGhToken: opts.env.GH_TOKEN, envGithubToken: opts.env.GITHUB_TOKEN };
        return { stdout: 'Merged PR #77', stderr: '' };
      },
    });

    const result = await merger.merge({
      repoFullName: 'acme/app',
      prNumber: 77,
      headSha: HEAD_SHA,
      mergeMethod: 'squash',
    });

    assert.equal(result.merged, true);
    assert.equal(captured.cmd, 'gh');
    assert.deepEqual(captured.args, [
      'pr', 'merge', '77', '--repo', 'acme/app', '--match-head-commit', HEAD_SHA, '--squash',
    ]);
    assert.equal(captured.envGhToken, 'ghp_merge_secret');
    assert.equal(captured.envGithubToken, undefined);
  } finally {
    if (origGithubToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = origGithubToken;
  }
});

test('GhCliMerger resolves null (repository default) merge method via gh repo view in order merge -> squash -> rebase', async () => {
  const calls = [];
  const merger = new GhCliMerger({
    token: 'ghp_merge_secret',
    execFileImpl: async (cmd, args, opts) => {
      calls.push({ cmd, args, ghToken: opts.env.GH_TOKEN, githubToken: opts.env.GITHUB_TOKEN });
      if (args[0] === 'repo' && args[1] === 'view') {
        return {
          stdout: JSON.stringify({ mergeCommitAllowed: false, squashMergeAllowed: true, rebaseMergeAllowed: true }),
          stderr: '',
        };
      }
      return { stdout: 'Merged PR #77', stderr: '' };
    },
  });

  const result = await merger.merge({
    repoFullName: 'acme/app',
    prNumber: 77,
    headSha: HEAD_SHA,
    mergeMethod: null,
  });

  assert.equal(result.merged, true);
  assert.equal(result.method, 'squash');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].args, ['repo', 'view', 'acme/app', '--json', 'mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed']);
  assert.deepEqual(calls[1].args, [
    'pr', 'merge', '77', '--repo', 'acme/app', '--match-head-commit', HEAD_SHA, '--squash',
  ]);
  assert.equal(calls[0].ghToken, 'ghp_merge_secret');
  assert.equal(calls[0].githubToken, undefined);
});

test('GhCliMerger distinguishes missing merge settings visibility from all-false settings', async () => {
  const missingFieldsMerger = new GhCliMerger({
    token: 'ghp_merge_secret',
    execFileImpl: async () => ({ stdout: JSON.stringify({}), stderr: '' }),
  });
  const missingRes = await missingFieldsMerger.merge({
    repoFullName: 'acme/app',
    prNumber: 77,
    headSha: HEAD_SHA,
    mergeMethod: null,
  });
  assert.equal(missingRes.merged, false);
  assert.match(missingRes.reason, /merge settings were not returned/i);

  const allFalseMerger = new GhCliMerger({
    token: 'ghp_merge_secret',
    execFileImpl: async () => ({
      stdout: JSON.stringify({ mergeCommitAllowed: false, squashMergeAllowed: false, rebaseMergeAllowed: false }),
      stderr: '',
    }),
  });
  const falseRes = await allFalseMerger.merge({
    repoFullName: 'acme/app',
    prNumber: 77,
    headSha: HEAD_SHA,
    mergeMethod: null,
  });
  assert.equal(falseRes.merged, false);
  assert.match(falseRes.reason, /does not allow merge commits, squash merges, or rebase merges/i);
});

test('PullRequestMerger records the actual resolved merge method used when run.merge_method is null', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'colnera-merger-method-'));
  try {
    const store = new DurableRunStore(dir);
    const requestId = '11111111-2222-4333-8444-555555555555';
    const deliveryId = '66666666-7777-4888-8999-aaaaaaaaaaaa';
    store.recordAccepted({
      kind: 'merge',
      request_id: requestId,
      delivery_id: deliveryId,
      project_id: PROJECT_ID,
      task_id: 'task-1',
      task_number: 42,
      submission_id: 'sub-1',
      review_id: 'rev-1',
      github_repository_id: REPO_ID,
      repository_full_name: 'acme/app',
      pr_number: 77,
      head_sha: HEAD_SHA,
      merge_method: null,
      occurred_at: new Date().toISOString(),
    }, Math.floor(Date.now() / 1000));

    const merger = new PullRequestMerger({
      store,
      github: {
        inspectPullRequest: async () => ({
          eligible: true,
          pr: { base_repo_full_name: 'acme/app' },
        }),
      },
      mergeExecutor: {
        merge: async () => ({ merged: true, method: 'rebase', output: 'Merged via rebase' }),
      },
    });

    const completed = await merger.execute(requestId);
    assert.equal(completed.status, 'merged');
    assert.equal(completed.result.merge_method, 'rebase');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadMergeConfig requires a dedicated merge token distinct from GITHUB_TOKEN', () => {
  assert.deepEqual(loadMergeConfig({}), { enabled: false, token: null });
  assert.throws(
    () => loadMergeConfig({ RUNNER_AUTO_MERGE: '1', GITHUB_TOKEN: 'ghp_readonly' }),
    /dedicated merge credential/i,
  );
  assert.throws(
    () => loadMergeConfig({ RUNNER_AUTO_MERGE: '1', GITHUB_TOKEN: 'ghp_same', COLNERA_MERGE_GITHUB_TOKEN: 'ghp_same' }),
    /must differ from GITHUB_TOKEN/i,
  );
  assert.throws(
    () => loadMergeConfig({
      RUNNER_AUTO_MERGE: '1',
      COLNERA_MERGE_GITHUB_TOKEN: 'ghp_a',
      RUNNER_MERGE_TOKEN_FILE: '/tmp/token',
    }),
    /only one/i,
  );
  assert.deepEqual(
    loadMergeConfig({ RUNNER_AUTO_MERGE: '1', GITHUB_TOKEN: 'ghp_readonly', COLNERA_MERGE_GITHUB_TOKEN: 'ghp_merge' }),
    { enabled: true, token: 'ghp_merge' },
  );
});

test('server accepts signed submission.accepted, merges pinned SHA once, and deduplicates retries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'colnera-merge-test-'));
  const mergeCalls = [];
  const store = new DurableRunStore(dir);
  const github = {
    async inspectPullRequest({ githubRepositoryId, prNumber, expectedHeadSha }) {
      return {
        eligible: true,
        pr: {
          number: prNumber,
          head_sha: expectedHeadSha,
          base_repo_id: githubRepositoryId,
          base_repo_full_name: 'acme/app',
        },
      };
    },
  };
  const merger = new PullRequestMerger({
    store,
    github,
    mergeExecutor: {
      async merge(params) {
        mergeCalls.push(params);
        return { merged: true, output: 'Merged #77' };
      },
    },
  });
  const server = createWebhookServer({
    secret: SECRET,
    allowedRepositoryIds: [REPO_ID],
    allowedProjectIds: [PROJECT_ID],
    store,
    runner: null,
    merger,
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const payload = makeMergePayload();
    const first = await postSigned(server, payload);
    assert.equal(first.status, 202);
    assert.equal(first.body.duplicate, false);
    await server.waitForIdle();

    const second = await postSigned(server, payload);
    assert.equal(second.status, 200);
    assert.equal(second.body.duplicate, true);
    assert.equal(second.body.status, 'merged');
    assert.equal(mergeCalls.length, 1);
    assert.equal(mergeCalls[0].headSha, HEAD_SHA);
    assert.equal(mergeCalls[0].mergeMethod, 'squash');
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PullRequestMerger refuses stale head_sha pushed after review and notifies failure hook', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'colnera-merge-stale-'));
  const failures = [];
  let mergeAttempted = false;
  const store = new DurableRunStore(dir);
  const github = {
    async inspectPullRequest() {
      return {
        eligible: false,
        status: 'skipped_stale_head',
        reason: 'Pull request head moved to unreviewed commit.',
      };
    },
  };
  const merger = new PullRequestMerger({
    store,
    github,
    mergeExecutor: {
      async merge() {
        mergeAttempted = true;
        return { merged: true };
      },
    },
    onMergeFailed: (info) => failures.push(info),
  });
  const server = createWebhookServer({
    secret: SECRET,
    allowedRepositoryIds: [REPO_ID],
    store,
    runner: null,
    merger,
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const payload = makeMergePayload();
    const res = await postSigned(server, payload);
    assert.equal(res.status, 202);
    await server.waitForIdle();

    assert.equal(mergeAttempted, false);
    const saved = store.getRun(payload.merge_request_id);
    assert.equal(saved.status, 'skipped_stale_head');
    assert.equal(failures.length, 1);
    assert.match(failures[0].reason, /unreviewed commit/);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PullRequestMerger records merge_failed and invokes briefing hook when GitHub refuses merge', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'colnera-merge-fail-'));
  const failures = [];
  const store = new DurableRunStore(dir);
  const github = {
    async inspectPullRequest({ githubRepositoryId, prNumber, expectedHeadSha }) {
      return {
        eligible: true,
        pr: { number: prNumber, head_sha: expectedHeadSha, base_repo_id: githubRepositoryId, base_repo_full_name: 'acme/app' },
      };
    },
  };
  const merger = new PullRequestMerger({
    store,
    github,
    mergeExecutor: {
      async merge() {
        return { merged: false, reason: 'Pull request is not mergeable: merge conflict.' };
      },
    },
    onMergeFailed: (info) => failures.push(info),
  });
  const server = createWebhookServer({
    secret: SECRET,
    allowedRepositoryIds: [REPO_ID],
    store,
    runner: null,
    merger,
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const payload = makeMergePayload({ merge_request_id: '01950000-0000-7000-8000-000000000299' });
    const res = await postSigned(server, payload);
    assert.equal(res.status, 202);
    await server.waitForIdle();

    const saved = store.getRun(payload.merge_request_id);
    assert.equal(saved.status, 'merge_failed');
    assert.equal(failures.length, 1);
    assert.match(failures[0].reason, /merge conflict/);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('scrubMergeEnv removes merge token variables from environment', () => {
  const env = {
    COLNERA_MERGE_GITHUB_TOKEN: 'secret',
    RUNNER_MERGE_TOKEN_FILE: '/tmp/token',
    PATH: '/usr/bin',
  };
  scrubMergeEnv(env);
  assert.equal('COLNERA_MERGE_GITHUB_TOKEN' in env, false);
  assert.equal('RUNNER_MERGE_TOKEN_FILE' in env, false);
  assert.equal(env.PATH, '/usr/bin');
});
