import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { ensureDir, fileExists, removeDirForce, writeJson } from '../src/core/fsUtils.js';
import type { BackupManifest } from '../src/core/types.js';
import { createZipArchive } from '../src/core/zipPackager.js';
import { createApp } from '../src/server/index.js';
import { SecondaryRateTracker } from '../src/server/secondaryRateTracker.js';
import { saveLastRestoreJob, saveRateLimit, TOKEN_FILE_NAME } from '../src/server/tokenStore.js';
import AdmZip from 'adm-zip';

describe('Express API server', () => {
  let tempDir: string;
  let server: http.Server;
  let baseUrl: string;
  const archiveId = 'acme__demo__2026-01-01_00-00-00';

  before(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitvault-server-test-'));
    const archiveDir = path.join(tempDir, archiveId);
    await ensureDir(archiveDir);

    const manifest: BackupManifest = {
      version: '1.0.0',
      backupId: archiveId,
      createdAt: '2026-01-01T00:00:00.000Z',
      completedAt: '2026-01-01T00:00:05.000Z',
      durationMs: 5000,
      repo: {
        owner: 'acme',
        name: 'demo',
        fullName: 'acme/demo',
        htmlUrl: 'https://github.com/acme/demo',
        defaultBranch: 'main',
        description: 'Fixture repo',
        isPrivate: false,
      },
      options: {
        repo: 'acme/demo',
        outputDir: tempDir,
        includeGitMirror: true,
        includeBundle: true,
        includeFilesSnapshot: true,
        includeIssues: true,
        includePullRequests: true,
        includePrDiffs: true,
        includeReleases: false,
        includeReleaseAssets: false,
        includeWiki: false,
        generateMarkdown: true,
        createZip: false,
      },
      stats: {
        branches: 1,
        tags: 0,
        labels: 1,
        milestones: 0,
        contributors: 1,
        issues: 1,
        issueComments: 1,
        pullRequests: 1,
        prComments: 0,
        prReviews: 1,
        prReviewComments: 0,
        releases: 0,
        filesCount: 5,
        totalBytes: 1024,
      },
      artifacts: {
        gitMirror: true,
        gitBundle: true,
        filesSnapshot: true,
        wikiMirror: false,
        markdown: true,
      },
      warnings: [],
    };

    await writeJson(path.join(archiveDir, 'manifest.json'), manifest);
    await writeJson(path.join(archiveDir, 'metadata', 'branches.json'), [{ name: 'main', commit: { sha: 'abc' } }]);
    await writeJson(path.join(archiveDir, 'issues', 'index.json'), [
      {
        number: 1,
        title: 'Login bug',
        state: 'open',
        author: 'alice',
        labels: [{ name: 'bug', color: 'd73a4a' }],
        commentsCount: 1,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
        closedAt: null,
        file: 'issue-0001.json',
      },
    ]);
    await writeJson(path.join(archiveDir, 'issues', 'issue-0001.json'), {
      issue: { id: 1, number: 1, title: 'Login bug', state: 'open', user: { login: 'alice' }, labels: [], comments: 1, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', closed_at: null, body: 'Cannot sign in' },
      comments: [{ id: 10, user: { login: 'bob' }, created_at: '2026-01-01T01:00:00Z', updated_at: '2026-01-01T01:00:00Z', body: 'Investigating' }],
    });
    await writeJson(path.join(archiveDir, 'pull-requests', 'index.json'), [
      {
        number: 2,
        title: 'Fix login',
        state: 'closed',
        merged: true,
        draft: false,
        author: 'bob',
        baseRef: 'main',
        headRef: 'fix-login',
        labels: [],
        commentsCount: 0,
        reviewsCount: 1,
        reviewCommentsCount: 0,
        changedFiles: 1,
        additions: 2,
        deletions: 1,
        createdAt: '2026-01-01T02:00:00Z',
        updatedAt: '2026-01-01T03:00:00Z',
        mergedAt: '2026-01-01T03:00:00Z',
        closedAt: '2026-01-01T03:00:00Z',
        file: 'pr-0002.json',
      },
    ]);
    await ensureDir(path.join(archiveDir, 'files'));
    await fs.writeFile(path.join(archiveDir, 'files', 'hello.txt'), 'Hello offline world!\n', 'utf8');

    const { app } = createApp(tempDir);
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    await removeDirForce(tempDir);
  });

  it('serves health, web UI assets, and archive inspection endpoints', async () => {
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as { ok: boolean; defaultOutputDir: string };
    assert.equal(health.ok, true);

    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(await htmlRes.text(), /GitVault/);

    const jsRes = await fetch(`${baseUrl}/app.js`);
    assert.equal(jsRes.status, 200);

    const cssRes = await fetch(`${baseUrl}/styles.css`);
    assert.equal(cssRes.status, 200);

    const archivesRes = await fetch(`${baseUrl}/api/archives`);
    assert.equal(archivesRes.status, 200);
    const archivesData = (await archivesRes.json()) as { archives: Array<{ id: string }> };
    assert.equal(archivesData.archives.length, 1);
    assert.equal(archivesData.archives[0].id, archiveId);

    const issuesRes = await fetch(`${baseUrl}/api/archives/${archiveId}/issues?state=open&q=login`);
    assert.equal(issuesRes.status, 200);
    const issuesData = (await issuesRes.json()) as { issues: Array<{ number: number }> };
    assert.equal(issuesData.issues.length, 1);

    const pullsRes = await fetch(`${baseUrl}/api/archives/${archiveId}/pulls?state=merged`);
    assert.equal(pullsRes.status, 200);
    const pullsData = (await pullsRes.json()) as { pulls: Array<{ number: number }> };
    assert.equal(pullsData.pulls.length, 1);

    const filesRes = await fetch(`${baseUrl}/api/archives/${archiveId}/files`);
    assert.equal(filesRes.status, 200);
    const filesData = (await filesRes.json()) as { entries: Array<{ name: string }> };
    assert.equal(filesData.entries[0].name, 'hello.txt');

    const fileRes = await fetch(`${baseUrl}/api/archives/${archiveId}/file?path=hello.txt`);
    assert.equal(fileRes.status, 200);
    const fileData = (await fileRes.json()) as { content: string; binary: boolean };
    assert.equal(fileData.binary, false);
    assert.match(fileData.content, /Hello offline world/);
  });

  it('rejects path traversal and supports deleting archives', async () => {
    const travRes = await fetch(`${baseUrl}/api/archives/${archiveId}/file?path=../manifest.json`);
    assert.equal(travRes.status, 400);

    const badIdRes = await fetch(`${baseUrl}/api/archives/..%2Fevil`);
    assert.equal(badIdRes.status, 400);

    const delRes = await fetch(`${baseUrl}/api/archives/${archiveId}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);

    const afterDel = await fetch(`${baseUrl}/api/archives`);
    const data = (await afterDel.json()) as { archives: unknown[] };
    assert.equal(data.archives.length, 0);
  });

  it('serves Restore UI, imports valid ZIP backups, rejects Zip Slip, and validates restore requests', async () => {
    const htmlRes = await fetch(`${baseUrl}/`);
    const html = await htmlRes.text();
    assert.match(html, /id="view-restore"/);

    // Create a valid ZIP backup in a temporary directory
    const zipSrc = await fs.mkdtemp(path.join(os.tmpdir(), 'gitvault-zip-src-'));
    try {
      await writeJson(path.join(zipSrc, 'manifest.json'), {
        version: '1.0.0',
        backupId: 'zipped__repo__2026-02-02_00-00-00',
        createdAt: '2026-02-02T00:00:00.000Z',
        completedAt: '2026-02-02T00:00:01.000Z',
        durationMs: 1000,
        repo: {
          owner: 'zipped',
          name: 'repo',
          fullName: 'zipped/repo',
          htmlUrl: 'https://github.com/zipped/repo',
          defaultBranch: 'main',
          description: null,
          isPrivate: false,
        },
        options: {
          repo: 'zipped/repo',
          outputDir: tempDir,
          includeGitMirror: false,
          includeBundle: false,
          includeFilesSnapshot: false,
          includeIssues: false,
          includePullRequests: false,
          includePrDiffs: false,
          includeReleases: false,
          includeReleaseAssets: false,
          includeWiki: false,
          generateMarkdown: false,
          createZip: false,
        },
        stats: {
          branches: 0,
          tags: 0,
          labels: 0,
          milestones: 0,
          contributors: 0,
          issues: 0,
          issueComments: 0,
          pullRequests: 0,
          prComments: 0,
          prReviews: 0,
          prReviewComments: 0,
          releases: 0,
          filesCount: 1,
          totalBytes: 100,
        },
        artifacts: {
          gitMirror: false,
          gitBundle: false,
          filesSnapshot: false,
          wikiMirror: false,
          markdown: false,
        },
        warnings: [],
      });

      const zipOutPath = path.join(zipSrc, '..', 'archive.zip');
      await createZipArchive(zipSrc, zipOutPath, 'zipped__repo__2026-02-02_00-00-00');
      const zipBuf = await fs.readFile(zipOutPath);
      await fs.rm(zipOutPath, { force: true });

      const importRes = await fetch(`${baseUrl}/api/archives/import-zip`, {
        method: 'POST',
        headers: { 'content-type': 'application/zip' },
        body: zipBuf,
      });
      assert.equal(importRes.status, 201);
      const importData = (await importRes.json()) as { backupId: string };
      assert.equal(importData.backupId, 'zipped__repo__2026-02-02_00-00-00');

      // Zip Slip rejection
      const evilZip = new AdmZip();
      evilZip.addFile('../evil.txt', Buffer.from('pwned'));
      const evilRes = await fetch(`${baseUrl}/api/archives/import-zip`, {
        method: 'POST',
        headers: { 'content-type': 'application/zip' },
        body: evilZip.toBuffer(),
      });
      assert.equal(evilRes.status, 400);

      // Restore validation (missing token)
      const missingTokenRes = await fetch(`${baseUrl}/api/restores`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          archiveId: importData.backupId,
          targetRepo: 'someone/new-repo',
          useEnvToken: false,
        }),
      });
      assert.equal(missingTokenRes.status, 400);

      const jobsRes = await fetch(`${baseUrl}/api/restores/jobs`);
      assert.equal(jobsRes.status, 200);
    } finally {
      await removeDirForce(zipSrc);
    }
  });

  it('persists GitHub token to a file across server relaunches and clears on DELETE', async () => {
    const putRes = await fetch(`${baseUrl}/api/token`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'ghp_persisted_123' }),
    });
    assert.equal(putRes.status, 200);
    const putData = (await putRes.json()) as { saved: boolean };
    assert.equal(putData.saved, true);

    assert.equal(await fileExists(path.join(tempDir, TOKEN_FILE_NAME)), true);

    await saveRateLimit(tempDir, { limit: 5000, remaining: 4321, reset: 1800000000, used: 679 });

    // Ensure archives listing ignores .gitvault-config.json
    const archivesRes = await fetch(`${baseUrl}/api/archives`);
    assert.equal(archivesRes.status, 200);

    // Simulate app relaunch by creating a fresh createApp(tempDir) instance
    const { app: relaunchedApp } = createApp(tempDir);
    const relaunchedServer = relaunchedApp.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => relaunchedServer.once('listening', resolve));
    const relaunchedAddr = relaunchedServer.address() as AddressInfo;
    const relaunchedUrl = `http://127.0.0.1:${relaunchedAddr.port}`;

    try {
      const getRes = await fetch(`${relaunchedUrl}/api/token`);
      assert.equal(getRes.status, 200);
      const getData = (await getRes.json()) as { token: string; hasSavedToken: boolean };
      assert.equal(getData.hasSavedToken, true);
      assert.equal(getData.token, 'ghp_persisted_123');

      const rateRes = await fetch(`${relaunchedUrl}/api/rate-limit`);
      assert.equal(rateRes.status, 200);
      const rateData = (await rateRes.json()) as {
        rateLimit: { limit: number; remaining: number; reset: number; used: number } | null;
      };
      assert.deepEqual(rateData.rateLimit, {
        limit: 5000,
        remaining: 4321,
        reset: 1800000000,
        used: 679,
      });

      const delRes = await fetch(`${relaunchedUrl}/api/token`, { method: 'DELETE' });
      assert.equal(delRes.status, 200);

      const afterDelRes = await fetch(`${relaunchedUrl}/api/token`);
      const afterDelData = (await afterDelRes.json()) as { token: string; hasSavedToken: boolean };
      assert.equal(afterDelData.hasSavedToken, false);
      assert.equal(afterDelData.token, '');

      // Rate limit remains preserved when clearing only the token
      const rateAfterDelRes = await fetch(`${relaunchedUrl}/api/rate-limit`);
      const rateAfterDel = (await rateAfterDelRes.json()) as {
        rateLimit: { remaining: number } | null;
        secondaryRateLimit: { postsLastMinute: number; postsLastHour: number; pointsLastMinute: number };
      };
      assert.equal(rateAfterDel.rateLimit?.remaining, 4321);
      assert.equal(typeof rateAfterDel.secondaryRateLimit.postsLastMinute, 'number');
    } finally {
      await new Promise<void>((resolve, reject) =>
        relaunchedServer.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });

  it('tracks secondary POST/mutation usage, prunes expired entries, and persists across relaunch', async () => {
    const trackerDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitvault-sec-test-'));
    try {
      const now = Date.now();
      const tracker = new SecondaryRateTracker(trackerDir);
      await tracker.init();

      // Previous hour window (> 60m before the new window started) should reset cleanly
      tracker.record('POST', now - 3_800_000);
      // 2 minutes ago (starts current fixed 1-hour window; outside 1-minute window)
      tracker.record('POST', now - 120_000);
      // 5 seconds ago: 1 POST + 1 PATCH
      tracker.record('POST', now - 5_000);
      const snap = tracker.record('PATCH', now - 4_000);

      assert.equal(snap.postsLastMinute, 1);
      assert.equal(snap.postsLastHour, 2);
      assert.equal(snap.pointsLastMinute, 10); // 1 POST + 1 PATCH = 2 * 5 = 10 pts
      // Fixed 1-hour window: 30m later postsLastHour stays 2 (never creeps down) and resets to 0 once full hour passes
      assert.equal(tracker.getSnapshot(now + 1_800_000).postsLastHour, 2);
      assert.equal(tracker.getSnapshot(now + 3_500_000).postsLastHour, 0);
      // Re-record current window after future-time probe mutated prune state
      tracker.record('POST', now - 120_000);
      tracker.record('POST', now - 5_000);
      tracker.record('PATCH', now - 4_000);
      await tracker.flush();

      // Correct hourly counter to 500/500 when GitHub confirms hourly secondary limit
      const earlierReset = now + 1_200_000;
      const blockedSnap = tracker.markHourlyExhausted(earlierReset, now, false);
      assert.equal(blockedSnap.postsLastHour, 500);
      assert.equal(blockedSnap.hourlyBlockedUntil, earlierReset);
      assert.equal(tracker.getSuggestedHourlyResetAt(now), earlierReset);

      // Re-hitting without explicit Retry-After must NOT extend an earlier active block back to 1h
      const nonExtendedSnap = tracker.markHourlyExhausted(now + 3_600_000, now, false);
      assert.equal(nonExtendedSnap.hourlyBlockedUntil, earlierReset);
      await tracker.flush();

      const reloaded = new SecondaryRateTracker(trackerDir);
      await reloaded.init();
      const reloadedSnap = reloaded.getSnapshot(now);
      assert.equal(reloadedSnap.postsLastMinute, 1);
      assert.equal(reloadedSnap.postsLastHour, 500);
      assert.equal(reloadedSnap.hourlyBlockedUntil, earlierReset);
      assert.equal(reloadedSnap.pointsLastMinute, 10);

      const { app: secApp } = createApp(trackerDir);
      const secServer = secApp.listen(0, '127.0.0.1');
      await new Promise<void>((resolve) => secServer.once('listening', resolve));
      const secAddr = secServer.address() as AddressInfo;
      try {
        const res = await fetch(`http://127.0.0.1:${secAddr.port}/api/rate-limit`);
        assert.equal(res.status, 200);
        const body = (await res.json()) as {
          secondaryRateLimit: {
            postsLastMinute: number;
            postsLastHour: number;
            pointsLastMinute: number;
            hourlyBlockedUntil: number | null;
          };
        };
        assert.equal(body.secondaryRateLimit.postsLastMinute, 1);
        assert.equal(body.secondaryRateLimit.postsLastHour, 500);
        assert.equal(body.secondaryRateLimit.hourlyBlockedUntil, earlierReset);
        assert.equal(body.secondaryRateLimit.pointsLastMinute, 10);
      } finally {
        await new Promise<void>((resolve, reject) =>
          secServer.close((err) => (err ? reject(err) : resolve()))
        );
      }

      const cleared = reloaded.clearHourlyExhausted(now);
      assert.equal(cleared.changed, true);
      assert.equal(cleared.snapshot.postsLastHour, 2);
      assert.equal(cleared.snapshot.hourlyBlockedUntil, null);
    } finally {
      await removeDirForce(trackerDir);
    }
  });

  it('persists last restore job across server relaunches and marks interrupted running jobs cancelled', async () => {
    const restorePersistDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitvault-restore-persist-'));
    try {
      await saveLastRestoreJob(restorePersistDir, {
        id: 'job-completed-1',
        backupId: archiveId,
        targetRepo: 'owner/restored',
        status: 'completed',
        stage: 'completed',
        percent: 100,
        message: 'Restore completed for owner/restored',
        logs: ['[00:00:01] Done!'],
        startedAt: '2026-12-17T00:00:00.000Z',
        finishedAt: '2026-12-17T00:05:00.000Z',
      });

      const rawConfig = await fs.readFile(path.join(restorePersistDir, TOKEN_FILE_NAME), 'utf8');
      assert.match(rawConfig, /job-completed-1/);
      assert.doesNotMatch(rawConfig, /"token"/);

      const { app: app1 } = createApp(restorePersistDir);
      const srv1 = app1.listen(0, '127.0.0.1');
      await new Promise<void>((resolve) => srv1.once('listening', resolve));
      const addr1 = srv1.address() as AddressInfo;
      try {
        const res = await fetch(`http://127.0.0.1:${addr1.port}/api/restores/jobs`);
        assert.equal(res.status, 200);
        const body = (await res.json()) as {
          jobs: Array<{ id: string; status: string; percent: number; message: string; logs: string[] }>;
        };
        assert.equal(body.jobs.length, 1);
        assert.equal(body.jobs[0].id, 'job-completed-1');
        assert.equal(body.jobs[0].status, 'completed');
        assert.equal(body.jobs[0].percent, 100);
        assert.deepEqual(body.jobs[0].logs, ['[00:00:01] Done!']);
      } finally {
        await new Promise<void>((resolve, reject) => srv1.close((err) => (err ? reject(err) : resolve())));
      }

      // Now simulate an interrupted running job when the server relaunches
      await saveLastRestoreJob(restorePersistDir, {
        id: 'job-running-2',
        backupId: archiveId,
        targetRepo: 'owner/restored',
        status: 'running',
        stage: 'issues',
        percent: 55,
        message: 'Creating issue #500...',
        logs: ['[00:01:00] Creating issue #500...'],
        startedAt: '2026-12-17T00:10:00.000Z',
      });

      const { app: app2 } = createApp(restorePersistDir);
      const srv2 = app2.listen(0, '127.0.0.1');
      await new Promise<void>((resolve) => srv2.once('listening', resolve));
      const addr2 = srv2.address() as AddressInfo;
      try {
        const res = await fetch(`http://127.0.0.1:${addr2.port}/api/restores/jobs`);
        assert.equal(res.status, 200);
        const body = (await res.json()) as {
          jobs: Array<{ id: string; status: string; message: string; logs: string[] }>;
        };
        assert.equal(body.jobs.length, 1);
        assert.equal(body.jobs[0].id, 'job-running-2');
        assert.equal(body.jobs[0].status, 'cancelled');
        assert.match(body.jobs[0].message, /Server restarted while restore was running/);
        assert.equal(body.jobs[0].logs.length, 2);
      } finally {
        await new Promise<void>((resolve, reject) => srv2.close((err) => (err ? reject(err) : resolve())));
      }
    } finally {
      await removeDirForce(restorePersistDir);
    }
  });
});
