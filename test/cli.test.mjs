import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

// A clean environment, so no runner secret from the caller's shell can start a real server.
const run = (entry, args) => spawnSync(process.execPath, [entry, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } });

describe('Command line', () => {
  it('prints usage for --help and exits 0', () => {
    const result = run(CLI, ['--help']);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /^Usage: lead-review-runner/);
    assert.match(result.stdout, /COLNERA_WEBHOOK_SECRET/);
  });

  it('prints the package version for --version', () => {
    const result = run(CLI, ['--version']);
    assert.equal(result.status, 0);
    assert.equal(result.stdout.trim(), VERSION);
  });

  it('refuses unknown arguments with exit code 2', () => {
    const result = run(CLI, ['--port=1']);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /Unknown argument: --port=1/);
  });

  it('refuses to start without the webhook secret', () => {
    const result = run(CLI, []);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /COLNERA_WEBHOOK_SECRET/);
  });

  it('runs when started through a symlink, as an npm bin link does', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'lead-review-runner-bin-'));
    try {
      const link = join(dir, 'lead-review-runner');
      try {
        symlinkSync(CLI, link);
      } catch {
        t.skip('symlinks are not available here');
        return;
      }
      const result = run(link, ['--version']);
      assert.equal(result.status, 0);
      assert.equal(result.stdout.trim(), VERSION);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
