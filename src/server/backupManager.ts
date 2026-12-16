import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { runBackup } from '../core/backupEngine.js';
import { ensureDir, fileExists, removeDirForce, resolveSafeChildPath } from '../core/fsUtils.js';
import type {
  BackupManifest,
  BackupOptions,
  BackupStage,
  GitHubBranch,
  GitHubLabel,
  GitHubMilestone,
  GitHubTag,
  IssueBackupRecord,
  IssueSummary,
  PullRequestBackupRecord,
  PullRequestSummary,
  RateLimitInfo,
} from '../core/types.js';
import { createZipArchive } from '../core/zipPackager.js';

export type JobStatus = 'running' | 'completed' | 'failed' | 'cancelled';

export interface PublicBackupJob {
  id: string;
  repo: string;
  outputDir: string;
  status: JobStatus;
  stage: BackupStage;
  percent: number;
  message: string;
  logs: string[];
  rateLimit?: RateLimitInfo;
  manifest?: BackupManifest;
  error?: string;
  startedAt: string;
  finishedAt?: string;
}

interface InternalBackupJob extends PublicBackupJob {
  abortController: AbortController;
  listeners: Set<(eventType: string, payload: unknown) => void>;
}

export interface ArchiveListItem {
  id: string;
  manifest: BackupManifest;
  hasZip: boolean;
  zipSizeBytes?: number;
}

export interface FileEntry {
  name: string;
  path: string;
  type: 'dir' | 'file';
  size: number;
}

export interface FileContentResult {
  path: string;
  size: number;
  binary: boolean;
  truncated: boolean;
  content: string | null;
}

export class BackupManager {
  private readonly defaultOutputDir: string;
  private readonly jobs = new Map<string, InternalBackupJob>();
  private readonly onRateLimitUpdate?: (info: RateLimitInfo) => void;

  constructor(defaultOutputDir: string, onRateLimitUpdate?: (info: RateLimitInfo) => void) {
    this.defaultOutputDir = path.resolve(defaultOutputDir);
    this.onRateLimitUpdate = onRateLimitUpdate;
  }

  getDefaultOutputDir(): string {
    return this.defaultOutputDir;
  }

  private toPublicJob(job: InternalBackupJob): PublicBackupJob {
    return {
      id: job.id,
      repo: job.repo,
      outputDir: job.outputDir,
      status: job.status,
      stage: job.stage,
      percent: job.percent,
      message: job.message,
      logs: [...job.logs],
      rateLimit: job.rateLimit,
      manifest: job.manifest,
      error: job.error,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
    };
  }

  private emitJobEvent(job: InternalBackupJob, eventType: string, payload: unknown): void {
    for (const listener of job.listeners) {
      listener(eventType, payload);
    }
  }

  private appendLog(job: InternalBackupJob, line: string): void {
    const timestamp = new Date().toISOString().slice(11, 19);
    const formatted = `[${timestamp}] ${line}`;
    job.logs.push(formatted);
    if (job.logs.length > 500) {
      job.logs.shift();
    }
    this.emitJobEvent(job, 'log', { line: formatted });
  }

  startJob(options: BackupOptions): PublicBackupJob {
    const id = randomUUID();
    const resolvedOut = path.resolve(options.outputDir || this.defaultOutputDir);
    const abortController = new AbortController();

    const job: InternalBackupJob = {
      id,
      repo: options.repo,
      outputDir: resolvedOut,
      status: 'running',
      stage: 'initializing',
      percent: 0,
      message: 'Starting backup job...',
      logs: [],
      startedAt: new Date().toISOString(),
      abortController,
      listeners: new Set(),
    };

    this.jobs.set(id, job);

    // Run backup asynchronously; never store token in job object or logs
    const sanitizedOptions: BackupOptions = {
      ...options,
      outputDir: resolvedOut,
    };

    let lastRateLimitFlushMs = 0;

    void runBackup(sanitizedOptions, {
      signal: abortController.signal,
      onProgress: (ev) => {
        job.stage = ev.stage;
        job.message = ev.message;
        if (typeof ev.percent === 'number') {
          job.percent = ev.percent;
        }
        if (ev.rateLimit) {
          job.rateLimit = ev.rateLimit;
        }
        this.emitJobEvent(job, 'progress', {
          stage: job.stage,
          percent: job.percent,
          message: job.message,
          rateLimit: job.rateLimit,
        });
      },
      onLog: (msg) => {
        this.appendLog(job, msg);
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
    })
      .then((manifest) => {
        if (job.rateLimit) this.onRateLimitUpdate?.(job.rateLimit);
        job.status = 'completed';
        job.stage = 'completed';
        job.percent = 100;
        job.message = `Backup completed: ${manifest.backupId}`;
        job.manifest = manifest;
        job.finishedAt = new Date().toISOString();
        this.appendLog(job, job.message);
        this.emitJobEvent(job, 'done', this.toPublicJob(job));
      })
      .catch((err: unknown) => {
        if (job.rateLimit) this.onRateLimitUpdate?.(job.rateLimit);
        const errorObj = err instanceof Error ? err : new Error(String(err));
        const aborted = errorObj.name === 'AbortError' || abortController.signal.aborted;
        job.status = aborted ? 'cancelled' : 'failed';
        job.error = aborted ? 'Backup cancelled by user.' : errorObj.message;
        job.message = job.error;
        job.finishedAt = new Date().toISOString();
        this.appendLog(job, `Error: ${job.error}`);
        this.emitJobEvent(job, 'done', this.toPublicJob(job));
      });

    return this.toPublicJob(job);
  }

  listJobs(): PublicBackupJob[] {
    return Array.from(this.jobs.values())
      .map((j) => this.toPublicJob(j))
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  getJob(jobId: string): PublicBackupJob | undefined {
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
    // Send initial snapshot immediately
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

  private validateArchiveId(id: string): string {
    if (!id || id.includes('/') || id.includes('\\') || id.includes('..') || !/^[A-Za-z0-9._-]+$/.test(id)) {
      throw new Error(`Invalid archive ID: "${id}"`);
    }
    return id;
  }

  resolveArchiveDir(id: string, outputDirOverride?: string): string {
    return this.getArchiveDir(id, outputDirOverride);
  }

  private getArchiveDir(id: string, outputDirOverride?: string): string {
    const validId = this.validateArchiveId(id);
    const root = outputDirOverride ? path.resolve(outputDirOverride) : this.defaultOutputDir;
    return resolveSafeChildPath(root, validId);
  }

  async listArchives(outputDirOverride?: string): Promise<ArchiveListItem[]> {
    const root = outputDirOverride ? path.resolve(outputDirOverride) : this.defaultOutputDir;
    await ensureDir(root);
    const entries = await fs.readdir(root, { withFileTypes: true });
    const archives: ArchiveListItem[] = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const manifestPath = path.join(root, entry.name, 'manifest.json');
      if (!(await fileExists(manifestPath))) continue;
      try {
        const raw = await fs.readFile(manifestPath, 'utf8');
        const manifest = JSON.parse(raw) as BackupManifest;
        const zipPath = path.join(root, `${entry.name}.zip`);
        let hasZip = false;
        let zipSizeBytes: number | undefined;
        if (await fileExists(zipPath)) {
          hasZip = true;
          const st = await fs.stat(zipPath);
          zipSizeBytes = st.size;
        }
        archives.push({ id: entry.name, manifest, hasZip, zipSizeBytes });
      } catch {
        // Skip unreadable/corrupt manifest
      }
    }

    archives.sort((a, b) => b.manifest.createdAt.localeCompare(a.manifest.createdAt));
    return archives;
  }

  async getArchiveDetails(id: string): Promise<{
    id: string;
    manifest: BackupManifest;
    hasZip: boolean;
    branches: GitHubBranch[];
    tags: GitHubTag[];
    labels: GitHubLabel[];
    milestones: GitHubMilestone[];
  }> {
    const dir = this.getArchiveDir(id);
    const manifestPath = path.join(dir, 'manifest.json');
    if (!(await fileExists(manifestPath))) {
      throw new Error(`Archive not found: ${id}`);
    }
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as BackupManifest;
    const zipPath = path.join(this.defaultOutputDir, `${id}.zip`);
    const hasZip = await fileExists(zipPath);

    const readOptional = async <T>(relPath: string): Promise<T[]> => {
      const target = resolveSafeChildPath(dir, relPath);
      if (!(await fileExists(target))) return [];
      try {
        return JSON.parse(await fs.readFile(target, 'utf8')) as T[];
      } catch {
        return [];
      }
    };

    const [branches, tags, labels, milestones] = await Promise.all([
      readOptional<GitHubBranch>('metadata/branches.json'),
      readOptional<GitHubTag>('metadata/tags.json'),
      readOptional<GitHubLabel>('metadata/labels.json'),
      readOptional<GitHubMilestone>('metadata/milestones.json'),
    ]);

    return { id, manifest, hasZip, branches, tags, labels, milestones };
  }

  async listArchiveIssues(
    id: string,
    filter?: { state?: string; q?: string }
  ): Promise<IssueSummary[]> {
    const dir = this.getArchiveDir(id);
    const indexPath = resolveSafeChildPath(dir, 'issues/index.json');
    if (!(await fileExists(indexPath))) return [];
    let items = JSON.parse(await fs.readFile(indexPath, 'utf8')) as IssueSummary[];

    if (filter?.state && filter.state !== 'all') {
      const targetState = filter.state.toLowerCase();
      items = items.filter((item) => item.state.toLowerCase() === targetState);
    }

    if (filter?.q?.trim()) {
      const query = filter.q.trim().toLowerCase();
      items = items.filter(
        (item) =>
          item.title.toLowerCase().includes(query) ||
          String(item.number).includes(query) ||
          item.author.toLowerCase().includes(query) ||
          item.labels.some((l) => l.name.toLowerCase().includes(query))
      );
    }

    return items;
  }

  async getArchiveIssue(id: string, issueNumber: number): Promise<IssueBackupRecord> {
    const dir = this.getArchiveDir(id);
    const padded = String(Math.trunc(issueNumber)).padStart(4, '0');
    const issuePath = resolveSafeChildPath(dir, `issues/issue-${padded}.json`);
    if (!(await fileExists(issuePath))) {
      throw new Error(`Issue #${issueNumber} not found in archive ${id}`);
    }
    return JSON.parse(await fs.readFile(issuePath, 'utf8')) as IssueBackupRecord;
  }

  async listArchivePulls(
    id: string,
    filter?: { state?: string; q?: string }
  ): Promise<PullRequestSummary[]> {
    const dir = this.getArchiveDir(id);
    const indexPath = resolveSafeChildPath(dir, 'pull-requests/index.json');
    if (!(await fileExists(indexPath))) return [];
    let items = JSON.parse(await fs.readFile(indexPath, 'utf8')) as PullRequestSummary[];

    if (filter?.state && filter.state !== 'all') {
      const s = filter.state.toLowerCase();
      if (s === 'merged') {
        items = items.filter((item) => item.merged);
      } else if (s === 'closed') {
        items = items.filter((item) => item.state.toLowerCase() === 'closed' && !item.merged);
      } else {
        items = items.filter((item) => item.state.toLowerCase() === s);
      }
    }

    if (filter?.q?.trim()) {
      const query = filter.q.trim().toLowerCase();
      items = items.filter(
        (item) =>
          item.title.toLowerCase().includes(query) ||
          String(item.number).includes(query) ||
          item.author.toLowerCase().includes(query) ||
          item.headRef.toLowerCase().includes(query) ||
          item.baseRef.toLowerCase().includes(query)
      );
    }

    return items;
  }

  async getArchivePull(
    id: string,
    prNumber: number
  ): Promise<PullRequestBackupRecord & { diffText?: string }> {
    const dir = this.getArchiveDir(id);
    const padded = String(Math.trunc(prNumber)).padStart(4, '0');
    const prPath = resolveSafeChildPath(dir, `pull-requests/pr-${padded}.json`);
    if (!(await fileExists(prPath))) {
      throw new Error(`Pull request #${prNumber} not found in archive ${id}`);
    }
    const record = JSON.parse(await fs.readFile(prPath, 'utf8')) as PullRequestBackupRecord;

    let diffText: string | undefined;
    if (record.diffFile) {
      const diffPath = resolveSafeChildPath(dir, `pull-requests/${record.diffFile}`);
      if (await fileExists(diffPath)) {
        const stat = await fs.stat(diffPath);
        if (stat.size <= 512 * 1024) {
          diffText = await fs.readFile(diffPath, 'utf8');
        } else {
          const buf = await fs.readFile(diffPath);
          diffText = buf.subarray(0, 512 * 1024).toString('utf8') + '\n... [diff truncated at 512 KB]';
        }
      }
    }

    return { ...record, diffText };
  }

  async listArchiveFiles(id: string, relDir = ''): Promise<FileEntry[]> {
    const dir = this.getArchiveDir(id);
    const filesRoot = path.join(dir, 'files');
    if (!(await fileExists(filesRoot))) {
      return [];
    }
    const targetDir = resolveSafeChildPath(filesRoot, relDir);
    const stat = await fs.stat(targetDir);
    if (!stat.isDirectory()) {
      throw new Error(`Not a directory: ${relDir}`);
    }

    const dirents = await fs.readdir(targetDir, { withFileTypes: true });
    const entries: FileEntry[] = [];

    for (const d of dirents) {
      const fullPath = path.join(targetDir, d.name);
      const itemRelPath = relDir ? path.posix.join(relDir.replace(/\\/g, '/'), d.name) : d.name;
      if (d.isDirectory()) {
        entries.push({ name: d.name, path: itemRelPath, type: 'dir', size: 0 });
      } else if (d.isFile()) {
        const st = await fs.stat(fullPath);
        entries.push({ name: d.name, path: itemRelPath, type: 'file', size: st.size });
      }
    }

    entries.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    return entries;
  }

  async readArchiveFile(id: string, relFile: string): Promise<FileContentResult> {
    if (!relFile) {
      throw new Error('File path is required.');
    }
    const dir = this.getArchiveDir(id);
    const filesRoot = path.join(dir, 'files');
    const targetFile = resolveSafeChildPath(filesRoot, relFile);
    const stat = await fs.stat(targetFile);
    if (!stat.isFile()) {
      throw new Error(`Not a file: ${relFile}`);
    }

    const maxBytes = 512 * 1024;
    const handle = await fs.open(targetFile, 'r');
    try {
      const readLen = Math.min(stat.size, maxBytes);
      const buffer = Buffer.alloc(readLen);
      await handle.read(buffer, 0, readLen, 0);

      // Detect binary files by scanning the first 8KB for null bytes
      const sampleLen = Math.min(readLen, 8192);
      let isBinary = false;
      for (let i = 0; i < sampleLen; i++) {
        if (buffer[i] === 0) {
          isBinary = true;
          break;
        }
      }

      if (isBinary) {
        return {
          path: relFile,
          size: stat.size,
          binary: true,
          truncated: false,
          content: null,
        };
      }

      return {
        path: relFile,
        size: stat.size,
        binary: false,
        truncated: stat.size > maxBytes,
        content: buffer.toString('utf8'),
      };
    } finally {
      await handle.close();
    }
  }

  getArchiveFileAbsolutePath(id: string, relFile: string): string {
    const dir = this.getArchiveDir(id);
    const filesRoot = path.join(dir, 'files');
    return resolveSafeChildPath(filesRoot, relFile);
  }

  async ensureArchiveZip(id: string): Promise<string> {
    const dir = this.getArchiveDir(id);
    if (!(await fileExists(path.join(dir, 'manifest.json')))) {
      throw new Error(`Archive not found: ${id}`);
    }
    const zipPath = path.join(this.defaultOutputDir, `${id}.zip`);
    if (!(await fileExists(zipPath))) {
      await createZipArchive(dir, zipPath, id);
    }
    return zipPath;
  }

  async deleteArchive(id: string): Promise<void> {
    const dir = this.getArchiveDir(id);
    if (!(await fileExists(dir))) {
      throw new Error(`Archive not found: ${id}`);
    }
    await removeDirForce(dir);
    const zipPath = path.join(this.defaultOutputDir, `${id}.zip`);
    await fs.rm(zipPath, { force: true }).catch(() => undefined);
  }
}
