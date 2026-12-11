import {
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  closeSync,
  writeSync,
  fsyncSync,
  readFileSync,
  renameSync,
  readdirSync,
  linkSync,
  unlinkSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';

const DEFAULT_DELIVERY_RETENTION_SECONDS = 86_400;

/**
 * Durable file-backed AgentRun and delivery replay store.
 *
 * Initial creation writes to a unique temp file, fsyncs, and atomically links into place
 * with linkSync (which fails with EEXIST if another delivery raced), so a mid-write crash
 * never leaves a partial target file. Updates use atomic temp-write + fsync + rename.
 */
export class DurableRunStore {
  constructor(stateDir, { deliveryRetentionSeconds = DEFAULT_DELIVERY_RETENTION_SECONDS } = {}) {
    this.stateDir = stateDir;
    this.runsDir = join(stateDir, 'runs');
    this.deliveriesDir = join(stateDir, 'deliveries');
    this.deliveryRetentionSeconds = deliveryRetentionSeconds;
    mkdirSync(this.runsDir, { recursive: true });
    mkdirSync(this.deliveriesDir, { recursive: true });
  }

  /**
   * Durably records a new AgentRun or reconciles a duplicate delivery/request_id.
   */
  recordAccepted(request, deliveryTimestamp) {
    const deliveryPath = this.#deliveryPath(request.delivery_id);
    if (existsSync(deliveryPath)) {
      const seenDelivery = JSON.parse(readFileSync(deliveryPath, 'utf8'));
      if (seenDelivery.request_id !== request.request_id) {
        return {
          outcome: 'replay',
          message: 'Delivery ID was already used for a different review request.',
        };
      }
    }

    const nowIso = new Date().toISOString();
    const initialRun = {
      kind: request.kind ?? 'review',
      request_id: request.request_id,
      head_sha: request.head_sha,
      status: 'accepted',
      github_review_id: null,
      project_id: request.project_id,
      github_repository_id: request.github_repository_id,
      repository_full_name: request.repository_full_name,
      pr_number: request.pr_number,
      delivery_id: request.delivery_id,
      occurred_at: request.occurred_at,
      ...(request.task_id ? { task_id: request.task_id } : {}),
      ...(request.task_number ? { task_number: request.task_number } : {}),
      ...(request.submission_id ? { submission_id: request.submission_id } : {}),
      ...(request.review_id ? { review_id: request.review_id } : {}),
      ...(request.merge_method !== undefined ? { merge_method: request.merge_method } : {}),
      result: null,
      created_at: nowIso,
      updated_at: nowIso,
      completed_at: null,
    };

    const runPath = this.#runPath(request.request_id);
    try {
      writeExclusiveAtomicJson(runPath, initialRun);
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        throw error;
      }
      const existing = this.getRun(request.request_id);
      if (!existing || !sameIdentity(existing, request)) {
        return {
          outcome: 'conflict',
          message: 'review_request_id already exists with a different repository, pull request, or head SHA.',
        };
      }
      this.#recordDeliveryIdempotent(request.delivery_id, request.request_id, deliveryTimestamp);
      return { outcome: 'duplicate', run: existing };
    }

    this.#recordDeliveryIdempotent(request.delivery_id, request.request_id, deliveryTimestamp);
    return { outcome: 'created', run: initialRun };
  }

  getRun(requestId) {
    const path = this.#runPath(requestId);
    if (!existsSync(path)) {
      return null;
    }
    return JSON.parse(readFileSync(path, 'utf8'));
  }

  listRuns() {
    if (!existsSync(this.runsDir)) {
      return [];
    }
    const runs = [];
    for (const name of readdirSync(this.runsDir)) {
      if (!name.endsWith('.json')) {
        continue;
      }
      const filePath = join(this.runsDir, name);
      try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
        if (parsed && typeof parsed === 'object' && typeof parsed.request_id === 'string') {
          runs.push(parsed);
        } else {
          console.error(`[lead-review-runner] Skipping malformed run file: ${name}`);
        }
      } catch (err) {
        console.error(`[lead-review-runner] Skipping corrupt run file ${name}:`, err instanceof Error ? err.message : String(err));
      }
    }
    return runs;
  }

  updateRun(requestId, patch) {
    const current = this.getRun(requestId);
    if (!current) {
      throw new Error(`AgentRun not found: ${requestId}`);
    }
    const updated = {
      ...current,
      ...patch,
      request_id: current.request_id,
      head_sha: current.head_sha,
      updated_at: new Date().toISOString(),
    };
    writeAtomicJson(this.#runPath(requestId), updated);
    return updated;
  }

  /** Prunes delivery replay markers older than retention window. */
  pruneDeliveries(nowSeconds = Math.floor(Date.now() / 1000)) {
    if (!existsSync(this.deliveriesDir)) {
      return 0;
    }
    const cutoff = nowSeconds - this.deliveryRetentionSeconds;
    let removed = 0;
    for (const name of readdirSync(this.deliveriesDir)) {
      if (!name.endsWith('.json')) continue;
      const fullPath = join(this.deliveriesDir, name);
      try {
        const entry = JSON.parse(readFileSync(fullPath, 'utf8'));
        if (typeof entry.timestamp === 'number' && entry.timestamp < cutoff) {
          unlinkSync(fullPath);
          removed += 1;
        }
      } catch {
        // Leave unreadable files untouched for operator inspection.
      }
    }
    return removed;
  }

  #recordDeliveryIdempotent(deliveryId, requestId, timestamp) {
    const path = this.#deliveryPath(deliveryId);
    try {
      writeExclusiveAtomicJson(path, {
        delivery_id: deliveryId,
        request_id: requestId,
        timestamp,
        recorded_at: new Date().toISOString(),
      });
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        throw error;
      }
    }
  }

  #runPath(requestId) {
    return join(this.runsDir, `${sanitizeId(requestId)}.json`);
  }

  #deliveryPath(deliveryId) {
    return join(this.deliveriesDir, `${sanitizeId(deliveryId)}.json`);
  }
}

function sameIdentity(run, request) {
  return (run.kind ?? 'review') === (request.kind ?? 'review')
    && run.project_id === request.project_id
    && run.github_repository_id === request.github_repository_id
    && run.pr_number === request.pr_number
    && run.head_sha === request.head_sha;
}

function sanitizeId(id) {
  if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) {
    throw new Error('Invalid UUID identifier.');
  }
  return id.toLowerCase();
}

function writeExclusiveAtomicJson(targetPath, data) {
  const payload = JSON.stringify(data, null, 2);
  const tempPath = `${targetPath}.${randomBytes(6).toString('hex')}.tmp`;
  const fd = openSync(tempPath, 'wx', 0o600);
  try {
    writeSync(fd, payload, 0, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    try {
      linkSync(tempPath, targetPath);
    } catch (error) {
      if (error?.code === 'EPERM' || error?.code === 'EXDEV' || error?.code === 'ENOSYS') {
        copyFileSync(tempPath, targetPath, constants.COPYFILE_EXCL);
      } else {
        throw error;
      }
    }
    fsyncDirBestEffort(dirname(targetPath));
  } finally {
    try {
      unlinkSync(tempPath);
    } catch {
      // Temp file already cleaned up.
    }
  }
}

function writeAtomicJson(targetPath, data) {
  const payload = JSON.stringify(data, null, 2);
  const tempPath = `${targetPath}.${randomBytes(6).toString('hex')}.tmp`;
  const fd = openSync(tempPath, 'wx', 0o600);
  try {
    writeSync(fd, payload, 0, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tempPath, targetPath);
  fsyncDirBestEffort(dirname(targetPath));
}

function fsyncDirBestEffort(dirPath) {
  if (process.platform === 'win32') return;
  try {
    const fd = openSync(dirPath, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Some filesystems do not support fsync on directories.
  }
}
