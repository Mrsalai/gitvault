import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Express, type Request, type Response } from 'express';
import { GitHubClient } from '../core/githubClient.js';
import { parseRepoInput } from '../core/repoParser.js';
import type { BackupOptions, RateLimitInfo, RestoreOptions, RestoreVisibility } from '../core/types.js';
import { importZipArchive } from '../core/zipExtractor.js';
import { BackupManager } from './backupManager.js';
import { RestoreManager } from './restoreManager.js';
import { SecondaryRateTracker } from './secondaryRateTracker.js';
import {
  clearSavedToken,
  getTokenFilePath,
  loadSavedRateLimit,
  loadSavedToken,
  saveRateLimit,
  saveToken,
} from './tokenStore.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '../../public');

function sendError(res: Response, err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  if (message.includes('Path traversal rejected') || message.includes('Invalid archive ID')) {
    res.status(400).json({ error: message });
    return;
  }
  if (message.includes('not found') || message.includes('ENOENT')) {
    res.status(404).json({ error: message });
    return;
  }
  res.status(400).json({ error: message });
}

export function createApp(defaultOutputDir: string): {
  app: Express;
  manager: BackupManager;
  restoreManager: RestoreManager;
  secondaryTracker: SecondaryRateTracker;
} {
  const app = express();
  const persistRateLimit = (info: RateLimitInfo) => {
    void saveRateLimit(defaultOutputDir, info).catch(() => undefined);
  };
  const secondaryTracker = new SecondaryRateTracker(defaultOutputDir);
  const trackerReady = secondaryTracker.init().catch(() => undefined);
  const manager = new BackupManager(defaultOutputDir, persistRateLimit);
  const restoreManager = new RestoreManager(persistRateLimit, secondaryTracker, defaultOutputDir);
  const restoreReady = restoreManager.init().catch(() => undefined);

  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      defaultOutputDir: manager.getDefaultOutputDir(),
      hasEnvToken: Boolean(process.env.GITHUB_TOKEN || process.env.GH_TOKEN),
    });
  });

  app.get('/api/token', async (_req: Request, res: Response) => {
    try {
      const configDir = manager.getDefaultOutputDir();
      const savedToken = await loadSavedToken(configDir);
      res.json({
        token: savedToken ?? '',
        hasSavedToken: Boolean(savedToken),
        hasEnvToken: Boolean(process.env.GITHUB_TOKEN || process.env.GH_TOKEN),
        tokenFile: getTokenFilePath(configDir),
      });
    } catch (err) {
      sendError(res, err);
    }
  });

  app.put('/api/token', async (req: Request, res: Response) => {
    try {
      const configDir = manager.getDefaultOutputDir();
      const raw = (req.body as { token?: unknown } | undefined)?.token;
      const trimmed = typeof raw === 'string' ? raw.trim() : '';
      if (!trimmed) {
        await clearSavedToken(configDir);
        res.json({ saved: false, tokenFile: getTokenFilePath(configDir) });
        return;
      }
      const tokenFile = await saveToken(configDir, trimmed);
      res.json({ saved: true, tokenFile });
    } catch (err) {
      sendError(res, err);
    }
  });

  app.delete('/api/token', async (_req: Request, res: Response) => {
    try {
      await clearSavedToken(manager.getDefaultOutputDir());
      res.json({ cleared: true });
    } catch (err) {
      sendError(res, err);
    }
  });

  app.get('/api/rate-limit', async (req: Request, res: Response) => {
    try {
      await trackerReady;
      const configDir = manager.getDefaultOutputDir();
      const saved = await loadSavedRateLimit(configDir);
      const secondaryRateLimit = secondaryTracker.getSnapshot();
      if (req.query.live === '1') {
        const token =
          (await loadSavedToken(configDir)) || process.env.GITHUB_TOKEN || process.env.GH_TOKEN || undefined;
        try {
          const client = new GitHubClient({ token });
          const data = await client.getJson<{ resources?: { core?: RateLimitInfo } }>('/rate_limit');
          const core = data.resources?.core;
          if (core && typeof core.limit === 'number' && typeof core.remaining === 'number' && typeof core.reset === 'number') {
            const info: RateLimitInfo = {
              limit: core.limit,
              remaining: core.remaining,
              reset: core.reset,
              used: typeof core.used === 'number' ? core.used : Math.max(0, core.limit - core.remaining),
            };
            await saveRateLimit(configDir, info);
            res.json({ rateLimit: info, secondaryRateLimit, source: 'live' });
            return;
          }
        } catch {
          // Fall back cleanly to saved rate limit
        }
      }
      res.json({ rateLimit: saved, secondaryRateLimit, source: 'saved' });
    } catch (err) {
      sendError(res, err);
    }
  });

  app.post('/api/backups', async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as Partial<BackupOptions> & { useEnvToken?: boolean };
      if (!body.repo || typeof body.repo !== 'string') {
        res.status(400).json({ error: 'Repository ("owner/repo" or GitHub URL) is required.' });
        return;
      }

      const parsed = parseRepoInput(body.repo);
      const configDir = manager.getDefaultOutputDir();
      const envToken = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
      const providedToken = typeof body.token === 'string' && body.token.trim() ? body.token.trim() : undefined;
      if (providedToken) {
        await saveToken(configDir, providedToken);
      }
      const token =
        providedToken ?? (await loadSavedToken(configDir)) ?? (body.useEnvToken === false ? undefined : envToken);

      const options: BackupOptions = {
        repo: parsed.fullName,
        token,
        outputDir:
          typeof body.outputDir === 'string' && body.outputDir.trim()
            ? body.outputDir.trim()
            : manager.getDefaultOutputDir(),
        includeGitMirror: body.includeGitMirror ?? true,
        includeBundle: body.includeBundle ?? true,
        includeFilesSnapshot: body.includeFilesSnapshot ?? true,
        includeIssues: body.includeIssues ?? true,
        includePullRequests: body.includePullRequests ?? true,
        includePrDiffs: body.includePrDiffs ?? true,
        includeReleases: body.includeReleases ?? false,
        includeReleaseAssets: body.includeReleaseAssets ?? false,
        includeWiki: body.includeWiki ?? false,
        generateMarkdown: body.generateMarkdown ?? true,
        createZip: body.createZip ?? true,
      };

      const job = manager.startJob(options);
      res.status(202).json({ job });
    } catch (err) {
      sendError(res, err);
    }
  });

  app.get('/api/backups/jobs', (_req: Request, res: Response) => {
    res.json({ jobs: manager.listJobs() });
  });

  app.get('/api/backups/jobs/:jobId/events', (req: Request, res: Response) => {
    const jobId = String(req.params.jobId);
    const job = manager.getJob(jobId);
    if (!job) {
      res.status(404).json({ error: `Job not found: ${jobId}` });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const unsubscribe = manager.subscribeJob(jobId, (eventType, payload) => {
      res.write(`event: ${eventType}\n`);
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    });

    const keepAlive = setInterval(() => {
      res.write(': ping\n\n');
    }, 15000);

    req.on('close', () => {
      clearInterval(keepAlive);
      unsubscribe?.();
    });
  });

  app.post('/api/backups/jobs/:jobId/cancel', (req: Request, res: Response) => {
    const jobId = String(req.params.jobId);
    const ok = manager.cancelJob(jobId);
    if (!ok) {
      res.status(404).json({ error: 'Running job not found.' });
      return;
    }
    res.json({ cancelled: true });
  });

  app.get('/api/archives', async (_req: Request, res: Response) => {
    try {
      const archives = await manager.listArchives();
      res.json({ archives });
    } catch (err) {
      sendError(res, err);
    }
  });

  app.get('/api/archives/:id', async (req: Request, res: Response) => {
    try {
      const details = await manager.getArchiveDetails(String(req.params.id));
      res.json(details);
    } catch (err) {
      sendError(res, err);
    }
  });

  app.get('/api/archives/:id/issues', async (req: Request, res: Response) => {
    try {
      const issues = await manager.listArchiveIssues(String(req.params.id), {
        state: typeof req.query.state === 'string' ? req.query.state : undefined,
        q: typeof req.query.q === 'string' ? req.query.q : undefined,
      });
      res.json({ issues });
    } catch (err) {
      sendError(res, err);
    }
  });

  app.get('/api/archives/:id/issues/:number', async (req: Request, res: Response) => {
    try {
      const num = Number.parseInt(String(req.params.number), 10);
      if (Number.isNaN(num)) {
        res.status(400).json({ error: 'Invalid issue number.' });
        return;
      }
      const record = await manager.getArchiveIssue(String(req.params.id), num);
      res.json(record);
    } catch (err) {
      sendError(res, err);
    }
  });

  app.get('/api/archives/:id/pulls', async (req: Request, res: Response) => {
    try {
      const pulls = await manager.listArchivePulls(String(req.params.id), {
        state: typeof req.query.state === 'string' ? req.query.state : undefined,
        q: typeof req.query.q === 'string' ? req.query.q : undefined,
      });
      res.json({ pulls });
    } catch (err) {
      sendError(res, err);
    }
  });

  app.get('/api/archives/:id/pulls/:number', async (req: Request, res: Response) => {
    try {
      const num = Number.parseInt(String(req.params.number), 10);
      if (Number.isNaN(num)) {
        res.status(400).json({ error: 'Invalid pull request number.' });
        return;
      }
      const record = await manager.getArchivePull(String(req.params.id), num);
      res.json(record);
    } catch (err) {
      sendError(res, err);
    }
  });

  app.get('/api/archives/:id/files', async (req: Request, res: Response) => {
    try {
      const relPath = typeof req.query.path === 'string' ? req.query.path : '';
      const entries = await manager.listArchiveFiles(String(req.params.id), relPath);
      res.json({ path: relPath, entries });
    } catch (err) {
      sendError(res, err);
    }
  });

  app.get('/api/archives/:id/file', async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id);
      const relPath = typeof req.query.path === 'string' ? req.query.path : '';
      if (req.query.download === '1') {
        const absPath = manager.getArchiveFileAbsolutePath(id, relPath);
        if (!fs.existsSync(absPath)) {
          res.status(404).json({ error: 'File not found.' });
          return;
        }
        res.download(absPath, path.basename(absPath));
        return;
      }
      const result = await manager.readArchiveFile(id, relPath);
      res.json(result);
    } catch (err) {
      sendError(res, err);
    }
  });

  app.get('/api/archives/:id/download-zip', async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id);
      const zipPath = await manager.ensureArchiveZip(id);
      res.download(zipPath, `${id}.zip`);
    } catch (err) {
      sendError(res, err);
    }
  });

  app.delete('/api/archives/:id', async (req: Request, res: Response) => {
    try {
      await manager.deleteArchive(String(req.params.id));
      res.json({ deleted: true });
    } catch (err) {
      sendError(res, err);
    }
  });

  app.post(
    '/api/archives/import-zip',
    express.raw({
      type: ['application/zip', 'application/x-zip-compressed', 'application/octet-stream'],
      limit: '500mb',
    }),
    async (req: Request, res: Response) => {
      try {
        if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
          res.status(400).json({ error: 'ZIP file body is required.' });
          return;
        }
        const imported = await importZipArchive(req.body, manager.getDefaultOutputDir());
        const archive = await manager.getArchiveDetails(imported.backupId);
        res.status(201).json({ backupId: imported.backupId, archive });
      } catch (err) {
        sendError(res, err);
      }
    }
  );

  app.post('/api/restores', async (req: Request, res: Response) => {
    try {
      await trackerReady;
      const body = (req.body ?? {}) as Partial<RestoreOptions> & {
        archiveId?: string;
        useEnvToken?: boolean;
      };

      if (!body.targetRepo || typeof body.targetRepo !== 'string') {
        res.status(400).json({ error: 'Target repository ("owner/repo" or GitHub URL) is required.' });
        return;
      }

      const parsedTarget = parseRepoInput(body.targetRepo);
      const configDir = manager.getDefaultOutputDir();
      const envToken = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
      const providedToken = typeof body.token === 'string' && body.token.trim() ? body.token.trim() : undefined;
      if (providedToken) {
        await saveToken(configDir, providedToken);
      }
      const token =
        providedToken ?? (await loadSavedToken(configDir)) ?? (body.useEnvToken === false ? undefined : envToken);

      if (!token) {
        res.status(400).json({ error: 'A GitHub Personal Access Token (PAT) is required to restore to GitHub.' });
        return;
      }

      let backupDir: string;
      if (typeof body.archiveId === 'string' && body.archiveId.trim()) {
        backupDir = manager.resolveArchiveDir(body.archiveId.trim());
      } else if (typeof body.backupDir === 'string' && body.backupDir.trim()) {
        backupDir = path.resolve(body.backupDir.trim());
      } else {
        res.status(400).json({ error: 'An archiveId or backupDir must be provided.' });
        return;
      }

      if (!fs.existsSync(path.join(backupDir, 'manifest.json'))) {
        res.status(404).json({ error: `Backup manifest not found for "${body.archiveId ?? backupDir}".` });
        return;
      }

      const visibility: RestoreVisibility =
        body.visibility === 'private' || body.visibility === 'public' ? body.visibility : 'same';

      const rawConcurrency =
        typeof body.concurrency === 'number' && !Number.isNaN(body.concurrency)
          ? Math.max(1, Math.min(10, Math.trunc(body.concurrency)))
          : undefined;
      const rawDelay =
        typeof body.writeDelayMs === 'number' && !Number.isNaN(body.writeDelayMs)
          ? Math.max(0, Math.min(10000, Math.trunc(body.writeDelayMs)))
          : undefined;

      const options: RestoreOptions = {
        backupDir,
        targetRepo: parsedTarget.fullName,
        token,
        createIfMissing: body.createIfMissing ?? true,
        visibility,
        restoreGit: body.restoreGit ?? true,
        forcePush: body.forcePush ?? true,
        restoreRepoSettings: body.restoreRepoSettings ?? true,
        restoreLabels: body.restoreLabels ?? true,
        restoreMilestones: body.restoreMilestones ?? true,
        restoreIssues: body.restoreIssues ?? true,
        restorePullRequests: body.restorePullRequests ?? true,
        restoreClosedPrsAsRealPrs: body.restoreClosedPrsAsRealPrs ?? true,
        restoreReleases: body.restoreReleases ?? true,
        restoreWiki: body.restoreWiki ?? true,
        concurrency: rawConcurrency,
        inlineComments: body.inlineComments ?? true,
        preserveNumberOrder: body.preserveNumberOrder ?? true,
        syncExisting: body.syncExisting ?? false,
        writeDelayMs: rawDelay,
      };

      const job = restoreManager.startJob(options);
      res.status(202).json({ job });
    } catch (err) {
      sendError(res, err);
    }
  });

  app.get('/api/restores/jobs', async (_req: Request, res: Response) => {
    await restoreReady;
    res.json({ jobs: restoreManager.listJobs() });
  });

  app.get('/api/restores/jobs/:jobId/events', async (req: Request, res: Response) => {
    await restoreReady;
    const jobId = String(req.params.jobId);
    const job = restoreManager.getJob(jobId);
    if (!job) {
      res.status(404).json({ error: `Restore job not found: ${jobId}` });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const unsubscribe = restoreManager.subscribeJob(jobId, (eventType, payload) => {
      res.write(`event: ${eventType}\n`);
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    });

    const keepAlive = setInterval(() => {
      res.write(': ping\n\n');
    }, 15000);

    req.on('close', () => {
      clearInterval(keepAlive);
      unsubscribe?.();
    });
  });

  app.post('/api/restores/jobs/:jobId/cancel', (req: Request, res: Response) => {
    const jobId = String(req.params.jobId);
    const ok = restoreManager.cancelJob(jobId);
    if (!ok) {
      res.status(404).json({ error: 'Running restore job not found.' });
      return;
    }
    res.json({ cancelled: true });
  });

  // Serve static web UI from package public/ directory
  app.use(express.static(PUBLIC_DIR));

  return { app, manager, restoreManager, secondaryTracker };
}

export async function startServer(options: { port: number; outputDir: string }): Promise<void> {
  const { app } = createApp(options.outputDir);

  return new Promise((resolve, reject) => {
    const server = app.listen(options.port, '127.0.0.1', () => {
      console.log(`GitVault web UI running at http://localhost:${options.port}`);
      console.log(`Backups directory: ${path.resolve(options.outputDir)}`);
      resolve();
    });
    server.on('error', reject);
  });
}
