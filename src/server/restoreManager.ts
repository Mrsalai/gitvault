import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { runRestore } from '../core/restoreEngine.js';
import type {
  RateLimitInfo,
  RestoreOptions,
  RestoreReport,
  RestoreStage,
  SecondaryRateLimitSnapshot,
} from '../core/types.js';
import type { JobStatus } from './backupManager.js';
import type { SecondaryRateTracker } from './secondaryRateTracker.js';
import { loadLastRestoreJob, saveLastRestoreJob } from './tokenStore.js';

export interface PublicRestoreJob {
  id: string;
  backupId: string;
  targetRepo: string;
  status: JobStatus;
  stage: RestoreStage;
  percent: number;
  message: string;
  waitMessage?: string | null;
  logs: string[];
  rateLimit?: RateLimitInfo;
  secondaryRateLimit?: SecondaryRateLimitSnapshot;
  report?: RestoreReport;
  error?: string;
  startedAt: string;
  finishedAt?: string;
}

interface InternalRestoreJob extends PublicRestoreJob {
  abortController: AbortController;
  listeners: Set<(eventType: string, payload: unknown) => void>;
}

export class RestoreManager {
  private readonly jobs = new Map<string, InternalRestoreJob>();
  private readonly onRateLimitUpdate?: (info: RateLimitInfo) => void;
  private readonly secondaryTracker?: SecondaryRateTracker;
  private readonly configDir?: string;
  private lastPersistMs = 0;

  constructor(
    onRateLimitUpdate?: (info: RateLimitInfo) => void,
    secondaryTracker?: SecondaryRateTracker,
    configDir?: string
  ) {
    this.onRateLimitUpdate = onRateLimitUpdate;
    this.secondaryTracker = secondaryTracker;
    this.configDir = configDir;
  }

  async init(): Promise<void> {
    if (!this.configDir) return;
    const saved = await loadLastRestoreJob(this.configDir);
    if (!saved) return;

    if (saved.status === 'running') {
      saved.status = 'cancelled';
      saved.error = 'Server restarted while restore was running — click Restore to resume.';
      saved.message = saved.error;
      saved.finishedAt = new Date().toISOString();
      saved.logs = [...(saved.logs ?? []), `[${saved.finishedAt.slice(11, 19)}] ${saved.error}`].slice(-200);
      await saveLastRestoreJob(this.configDir, saved).catch(() => undefined);
    }

    this.jobs.set(saved.id, {
      ...saved,
      abortController: new AbortController(),
      listeners: new Set(),
    });
  }

  private persistJob(job: InternalRestoreJob, immediate = false): void {
    if (!this.configDir) return;
    const now = Date.now();
    if (!immediate && now - this.lastPersistMs < 2000) return;
    this.lastPersistMs = now;
    void saveLastRestoreJob(this.configDir, this.toPublicJob(job)).catch(() => undefined);
  }

  private toPublicJob(job: InternalRestoreJob): PublicRestoreJob {
    return {
      id: job.id,
      backupId: job.backupId,
      targetRepo: job.targetRepo,
      status: job.status,
      stage: job.stage,
      percent: job.percent,
      message: job.message,
      waitMessage: job.waitMessage,
      logs: [...job.logs],
      rateLimit: job.rateLimit,
      secondaryRateLimit: job.secondaryRateLimit,
      report: job.report,
      error: job.error,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
    };
  }

  private emitJobEvent(job: InternalRestoreJob, eventType: string, payload: unknown): void {
    for (const listener of job.listeners) {
      listener(eventType, payload);
    }
  }

  private appendLog(job: InternalRestoreJob, line: string): void {
    const timestamp = new Date().toISOString().slice(11, 19);
    const formatted = `[${timestamp}] ${line}`;
    job.logs.push(formatted);
    if (job.logs.length > 500) {
      job.logs.shift();
    }
    this.emitJobEvent(job, 'log', { line: formatted });
  }

  startJob(options: RestoreOptions): PublicRestoreJob {
    const id = randomUUID();
    const abortController = new AbortController();
    const backupId = path.basename(path.resolve(options.backupDir));

    const job: InternalRestoreJob = {
      id,
      backupId,
      targetRepo: options.targetRepo,
      status: 'running',
      stage: 'validating',
      percent: 0,
      message: 'Starting restore job...',
      logs: [],
      secondaryRateLimit: this.secondaryTracker?.getSnapshot(),
      startedAt: new Date().toISOString(),
      abortController,
      listeners: new Set(),
    };

    this.jobs.set(id, job);
    this.persistJob(job, true);

    let lastRateLimitFlushMs = 0;

    // Never store or log options.token
    void runRestore(options, {
      signal: abortController.signal,
      onProgress: (ev) => {
        job.stage = ev.stage;
        job.message = ev.message;
        job.waitMessage = ev.waitMessage ?? null;
        if (typeof ev.percent === 'number') {
          job.percent = ev.percent;
        }
        if (ev.rateLimit) {
          job.rateLimit = ev.rateLimit;
        }
        this.persistJob(job, false);
        this.emitJobEvent(job, 'progress', {
          stage: job.stage,
          percent: job.percent,
          message: job.message,
          waitMessage: job.waitMessage,
          rateLimit: job.rateLimit,
        });
      },
      onLog: (msg) => {
        this.appendLog(job, msg);
        this.persistJob(job, false);
      },
      onRateLimit: (info) => {
        job.rateLimit = info;
        this.emitJobEvent(job, 'ratelimit', info);
        const now = Date.now();
        if (now - lastRateLimitFlushMs >= 2000) {
          lastRateLimitFlushMs = now;
          this.onRateLimitUpdate?.(info);
        }
      },
      onMutation: (method) => {
        if (!this.secondaryTracker) return;
        const snapshot = this.secondaryTracker.record(method);
        job.secondaryRateLimit = snapshot;
        this.emitJobEvent(job, 'secondarylimit', snapshot);
      },
      onHourlyRateLimit: (resetAtMs, explicit) => {
        if (!this.secondaryTracker) return resetAtMs;
        const snapshot = this.secondaryTracker.markHourlyExhausted(resetAtMs, Date.now(), Boolean(explicit));
        job.secondaryRateLimit = snapshot;
        this.emitJobEvent(job, 'secondarylimit', snapshot);
        return snapshot.hourlyBlockedUntil ?? resetAtMs;
      },
      getHourlyBlockedUntil: () => this.secondaryTracker?.getSuggestedHourlyResetAt() ?? null,
      onMutationSuccess: (method) => {
        const hadWaitBanner = Boolean(job.waitMessage);
        if (hadWaitBanner) {
          job.waitMessage = null;
        }
        if (this.secondaryTracker && method === 'POST') {
          const { snapshot, changed } = this.secondaryTracker.clearHourlyExhausted();
          if (changed) {
            job.secondaryRateLimit = snapshot;
            this.emitJobEvent(job, 'secondarylimit', snapshot);
          }
        }
        if (hadWaitBanner) {
          this.emitJobEvent(job, 'progress', {
            stage: job.stage,
            percent: job.percent,
            message: job.message,
            waitMessage: null,
            rateLimit: job.rateLimit,
          });
        }
      },
    })
      .then((report) => {
        if (job.rateLimit) this.onRateLimitUpdate?.(job.rateLimit);
        void this.secondaryTracker?.flush().catch(() => undefined);
        job.status = 'completed';
        job.stage = 'completed';
        job.percent = 100;
        job.message = `Restore completed for ${report.targetRepo}`;
        job.waitMessage = null;
        job.report = report;
        job.finishedAt = new Date().toISOString();
        this.appendLog(job, job.message);
        this.persistJob(job, true);
        this.emitJobEvent(job, 'done', this.toPublicJob(job));
      })
      .catch((err: unknown) => {
        if (job.rateLimit) this.onRateLimitUpdate?.(job.rateLimit);
        void this.secondaryTracker?.flush().catch(() => undefined);
        const errorObj = err instanceof Error ? err : new Error(String(err));
        const aborted = errorObj.name === 'AbortError' || abortController.signal.aborted;
        job.status = aborted ? 'cancelled' : 'failed';
        job.error = aborted ? 'Restore cancelled by user.' : errorObj.message;
        job.message = job.error;
        job.waitMessage = null;
        job.finishedAt = new Date().toISOString();
        this.appendLog(job, `Error: ${job.error}`);
        this.persistJob(job, true);
        this.emitJobEvent(job, 'done', this.toPublicJob(job));
      });

    return this.toPublicJob(job);
  }

  listJobs(): PublicRestoreJob[] {
    return Array.from(this.jobs.values())
      .map((j) => this.toPublicJob(j))
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  getJob(jobId: string): PublicRestoreJob | undefined {
    const job = this.jobs.get(jobId);
    return job ? this.toPublicJob(job) : undefined;
  }

  subscribeJob(
    jobId: string,
    listener: (eventType: string, payload: unknown) => void
  ): (() => void) | undefined {
    const job = this.jobs.get(jobId);
    if (!job) return undefined;
    job.listeners.add(listener);
    listener('snapshot', this.toPublicJob(job));
    return () => {
      job.listeners.delete(listener);
    };
  }

  cancelJob(jobId: string): boolean {
    const job = this.jobs.get(jobId);
    if (!job || job.status !== 'running') {
      return false;
    }
    job.abortController.abort();
    return true;
  }
}
