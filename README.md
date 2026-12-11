# Colnera lead-review runner

A small Node.js server you run yourself to review pull requests for Colnera projects with your own AI agent.

When a contributor opens or updates a pull request in a repository linked to a Colnera project, Colnera sends a signed webhook to your runner. The runner checks the signature, stores the request, reads the pull request at the exact requested commit and has a headless [Claude Code](https://github.com/anthropics/claude-code) client review it. It keeps the result locally and, if you turn it on, posts it as a comment-only review on GitHub. It can also merge a pull request once its Colnera task is accepted, pinned to the accepted commit.

- No dependencies. Node.js 20 or later.
- Colnera stays read-only on GitHub. The runner uses credentials you give it, on a machine you control.
- Everything that writes to GitHub is off by default.

## Install

Run it without installing:

```bash
npx @colnera/lead-review-runner --help
```

Or install it globally:

```bash
npm install -g @colnera/lead-review-runner
lead-review-runner --help
```

You also need the Claude Code CLI (`claude`) for reviews, and the GitHub CLI (`gh`) if you turn on merging.

## Connect it to Colnera

1. Start the runner at a public HTTPS address (see [Configuration](#configuration)). Colnera only delivers to public HTTPS addresses and follows no redirects.
2. In your Colnera project's settings, under **Integrations**, add an outgoing webhook with the runner's URL, for example `https://runner.example.com/webhooks/colnera`. Colnera shows its signing secret once: put it in `COLNERA_WEBHOOK_SECRET`.
3. An organization owner or admin opens **Lead-agent PR review requests** on the same page and chooses that webhook as the repository's runner. From there they can also turn on merging pull requests when their task is accepted.
4. Open a pull request that isn't a draft, or push to one. The delivery history in Colnera shows **Receipt confirmed** once the runner has stored the request.

## Configuration

The runner is configured with environment variables. `lead-review-runner --help` lists them too.

| Variable | Required | Meaning |
| --- | --- | --- |
| `COLNERA_WEBHOOK_SECRET` | yes | The signing secret of the runner's webhook in Colnera. |
| `COLNERA_ALLOWED_REPO_IDS` | yes | Comma-separated numeric GitHub repository IDs the runner acts on (`gh api repos/OWNER/REPO --jq .id`). Requests for any other repository get 403. |
| `COLNERA_ALLOWED_PROJECT_IDS` | recommended | Comma-separated Colnera project IDs (the ID in the project's URL). Requests from any other project get 403. |
| `GITHUB_TOKEN` | yes | A read-only token for those repositories (fine-grained token or GitHub App installation token with Pull requests and Contents: read). The runner only sends `GET` requests with it. |
| `ANTHROPIC_API_KEY` | yes, for `claude` | The review client's API key. The client runs with an empty home directory, so a signed-in Claude session isn't used. |
| `RUNNER_TLS_CERT`, `RUNNER_TLS_KEY` | yes, unless behind a proxy | PEM certificate and key for HTTPS. Behind a reverse proxy that terminates TLS, set `RUNNER_ALLOW_INSECURE_HTTP=1` instead. |
| `RUNNER_HOST`, `RUNNER_PORT` | no | Listening address, `127.0.0.1` and `8443` by default. The webhook path is `/webhooks/colnera`, and `GET /health` answers `{"ok":true}`. |
| `RUNNER_STATE_DIR` | no | Where runs are stored, `./.runner-state` by default. |
| `RUNNER_TIMEOUT_MS` | no | The review client's time limit in milliseconds, 120000 by default, from 1000 to 3600000. |
| `RUNNER_CLIENT_CMD` | no | The client binary, `claude` by default. On Windows, give the full path to `claude.exe`: the runner starts the client without a shell, so an npm `claude.cmd` wrapper can't be found. |
| `RUNNER_GITHUB_POSTING` | no | `comment` turns on comment-only reviews. Unset or `off` keeps results on the runner. Any other value stops the runner at startup. |
| `RUNNER_POSTING_TOKEN_FILE` | with posting | Path to a file (mode `600`) holding the posting credential. Or set `COLNERA_POSTING_GITHUB_TOKEN`, not both. |
| `RUNNER_POSTING_LOGIN` | for an App | The login that posts. Required for a GitHub App installation token (`<app-slug>[bot]`), because `GET /user` isn't available to apps. |
| `RUNNER_AUTO_MERGE` | no | `1` (or `true`, `yes`) merges pull requests when their Colnera task is accepted. Off by default. |
| `RUNNER_MERGE_TOKEN_FILE` | with merging | Path to a file (mode `600`) holding the merge credential. Or set `COLNERA_MERGE_GITHUB_TOKEN`, not both. |

Example:

```bash
COLNERA_WEBHOOK_SECRET="whsec_..." \
COLNERA_ALLOWED_REPO_IDS="123456" \
COLNERA_ALLOWED_PROJECT_IDS="<project-uuid>" \
GITHUB_TOKEN="<read-only token>" \
ANTHROPIC_API_KEY="<api key>" \
RUNNER_TLS_CERT="/path/to/cert.pem" \
RUNNER_TLS_KEY="/path/to/key.pem" \
RUNNER_STATE_DIR="/var/lib/lead-review-runner" \
npx @colnera/lead-review-runner
```

## Events

Colnera signs every request with the webhook's secret:

```
X-Colnera-Event: pull_request.review_requested | submission.accepted
X-Colnera-Delivery: <uuid>
X-Colnera-Timestamp: <unix seconds>
X-Colnera-Signature-256: sha256=<hex HMAC-SHA256(secret, "{timestamp}.{raw body}")>
```

`pull_request.review_requested` asks for a review of one pull request head:

```json
{
  "event": "pull_request.review_requested",
  "delivery_id": "<uuid>",
  "occurred_at": "<ISO-8601 UTC>",
  "review_request_id": "<uuid>",
  "project_id": "<uuid>",
  "repository": { "github_repository_id": 123456, "full_name": "example/review-demo" },
  "pull_request": { "number": 42, "head_sha": "<40-character commit SHA>" }
}
```

`submission.accepted` says a pull request's Colnera task was accepted at a given commit:

```json
{
  "event": "submission.accepted",
  "delivery_id": "<uuid>",
  "occurred_at": "<ISO-8601 UTC>",
  "merge_request_id": "<uuid>",
  "project_id": "<uuid>",
  "task_id": "<uuid>",
  "task_number": 42,
  "submission_id": "<uuid>",
  "review_id": "<uuid>",
  "repository": { "github_repository_id": 123456, "full_name": "example/review-demo" },
  "pull_request": { "number": 42, "head_sha": "<40-character commit SHA>", "merge_method": null }
}
```

Requests never carry code, a diff or a credential. The runner reads the pull request itself.

## Security model

- **Signed, fresh and bound requests.** The runner checks the event, delivery ID and timestamp headers, refuses timestamps more than five minutes off, and compares the signature in constant time over the raw UTF-8 body. The event and delivery ID must match the signed body, and the repository (and project, if set) must be on the allowlists.
- **Stored before it answers.** Each run is written atomically (temporary file, `fsync`, link) before the runner replies `202 Accepted`. A retry with the same request ID and identity gets `200 OK` and starts nothing. Reusing an ID for another pull request or commit, or replaying a delivery ID, gets `409 Conflict`. Runs left in `accepted` or `running` after a crash are resumed at startup.
- **The exact commit, read-only.** The runner reads the pull request by numeric repository ID (`/repositories/{id}/pulls/{number}`) with `GET` only and no redirects. It skips the run, without starting the client, when the pull request is closed, a draft, under another base repository or at a different head, and checks again after reading the diff. The diff is capped in size.
- **Untrusted input stays data.** The pull request's text and diff go to the client in randomized, escaped data blocks, fork pull requests included. The client starts without a shell, in a fresh empty temporary directory that is also its home, with an allowlisted environment that never includes the runner's secrets, and with every tool, setting and MCP server off:

  ```
  claude --print --bare --permission-mode plan --tools "" --strict-mcp-config --setting-sources "" --max-turns 1 --no-session-persistence
  ```

  A hard timeout stops the client and its process group.
- **The model's output is untrusted.** A review never authorizes anything. Before it's posted it is neutralized (see below).
- **Limits.** The client runs as the same OS user as the runner. Removing a variable from `process.env` doesn't clear the copy the OS kept at startup (`/proc/<pid>/environ` on Linux), and a token file stays readable by that user. The default client has no tools, so it can read neither. If you give the model file, shell or network tools through `RUNNER_CLIENT_CMD` or a custom client, run posting and merging as a separate OS user or in a separate container so the model can't reach those credentials.

## Comment-only reviews

Posting is off until you set `RUNNER_GITHUB_POSTING=comment` and give a posting credential. Without it, completed runs record `publication.status = "disabled"` and nothing is sent to GitHub.

- **A separate credential.** The posting credential must differ from `GITHUB_TOKEN` and `GH_TOKEN`. Give it **Pull requests: read and write** on the allowed repositories and nothing else. The runner reads it at startup, removes both variables from its own environment and keeps the value in a private field. It is never written to the state directory or logs, and never handed to the client.
- **Comment only.** The only write is `POST /repositories/{id}/pulls/{number}/reviews` with `event: "COMMENT"` and `commit_id` set to the requested head. No approvals, change requests, merges or pushes. The repository, pull request, commit and event come from the signed request, never from model output.
- **Checked again before posting.** Right before each attempt the runner reads the pull request again. If it was closed, made a draft, moved to another base repository or got a new head, nothing is posted and the run records the matching `skipped_*` status.
- **At most one review per request.** Each review ends with a hidden marker `<!-- colnera-lead-review:v1 request_id=… head_sha=… -->`. If GitHub's answer is lost (network error, timeout, 5xx, or a 2xx without an ID), the runner waits at least 60 seconds, then lists the pull request's reviews and accepts one only if the posting identity wrote it on that commit with that exact marker. Only if none is found does it post again, once. A 4xx refusal is recorded as `failed` without retrying.
- **The identity is checked.** A posted review's author must be the posting identity (`RUNNER_POSTING_LOGIN`, or the login `GET /user` returns). Otherwise posting stops for every run until you fix the configuration and restart.
- **Neutralized text.** The model's text is stripped of control, bidi, zero-width and other invisible characters. Invisible zero-width spaces break `@` mentions, issue and pull request references (`#123`, `owner/repo#123`, `GH-123`, issue and PR URLs), slash commands at the start of a line, raw HTML and comments (so the marker can't be forged), character references, images and every link or link definition. The text is capped at 60,000 characters, and an unclosed code fence is closed before the runner's footer.

## Merging accepted pull requests

With `RUNNER_AUTO_MERGE=1`, the runner merges a pull request when Colnera sends `submission.accepted` for it. The runner won't start without a dedicated merge credential (`RUNNER_MERGE_TOKEN_FILE` or `COLNERA_MERGE_GITHUB_TOKEN`), which must differ from `GITHUB_TOKEN`. Give it **Pull requests and Contents: read and write** on the allowed repositories.

- There is no AI judgement in a merge. The runner checks the numeric base repository ID, that the pull request is open and not a draft, and that its head is still the accepted commit, then runs `gh pr merge <number> --repo <owner/repo> --match-head-commit <sha>` with an explicit `--merge`, `--squash` or `--rebase`.
- When Colnera sends no merge method, the runner asks GitHub which methods the repository allows (`gh repo view --json mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed`) and uses the first of `merge`, `squash`, `rebase`.
- The merge credential is removed from the environment before any review client starts, and `GITHUB_TOKEN` is removed when `gh` runs, so `gh` never falls back to the read token.
- If the head moved, or GitHub refuses (new commits, conflicts, failing checks, branch protection), nothing is merged and the runner logs a `submission_merge.failed` line.

Acceptance in Colnera stays with a person: a review from the runner, a GitHub approval or a merge never accepts a Colnera submission or completes a task.

## Where to look

The runner keeps one file per request in `RUNNER_STATE_DIR/runs/<request id>.json` and logs one JSON line per finished run (`agent_run.finished` or `submission_merge.finished`).

| `status` | Meaning |
| --- | --- |
| `accepted`, `running` | Stored, or in progress. Resumed at startup after a crash. |
| `completed` | The client finished. `result.summary` holds its review of `result.head_sha`. |
| `skipped_closed`, `skipped_draft`, `skipped_stale_head`, `skipped_repo_mismatch` | The pull request was closed, a draft, at another head or under another base repository when checked. The client didn't run. |
| `timed_out` | The client ran past `RUNNER_TIMEOUT_MS` and was stopped. |
| `failed` | GitHub couldn't be read or the client failed. `result.error` says why. |

`publication.status` is `disabled` when posting is off. Otherwise it goes from `pending` to `posting` and ends at `posted` or `reconciled`, with the review's ID in `github_review_id`, or at `skipped_*`, `skipped_no_result` or `failed`.

## Development

```bash
git clone https://github.com/colnera/lead-review-runner.git
cd lead-review-runner
npm test
```

To try the whole path without GitHub or a model, run the synthetic walkthrough. It signs two requests, sends them through the runner with posting on, against a fake GitHub API on `127.0.0.1` and a fake client, and checks each step:

```bash
npm run walkthrough
```

To check requests signed elsewhere (for example by Colnera's own signer), save them in the format `walkthrough/sign-requests.mjs` prints and run `node walkthrough/run.mjs signed.json` within five minutes.

## Security

Please report vulnerabilities privately, as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
