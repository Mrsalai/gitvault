import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { runBackup } from '../src/core/backupEngine.js';
import { fileExists, removeDirForce } from '../src/core/fsUtils.js';
import type { IssueBackupRecord, PullRequestBackupRecord } from '../src/core/types.js';

const execFileAsync = promisify(execFile);

describe('runBackup integration', () => {
  let tempRoot: string;
  let gitHostRoot: string;
  let outputDir: string;
  let apiServer: http.Server;
  let apiBaseUrl: string;

  before(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gitvault-engine-test-'));
    gitHostRoot = path.join(tempRoot, 'git-host');
    outputDir = path.join(tempRoot, 'backups');

    // Create a real local git repository and bare mirror to simulate github.com/acme/demo.git
    const workRepo = path.join(tempRoot, 'seed-work');
    const bareRepo = path.join(gitHostRoot, 'acme', 'demo.git');
    await fs.mkdir(workRepo, { recursive: true });
    await fs.mkdir(path.dirname(bareRepo), { recursive: true });

    await execFileAsync('git', ['init', '-b', 'main'], { cwd: workRepo });
    await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: workRepo });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: workRepo });
    await fs.mkdir(path.join(workRepo, 'src'), { recursive: true });
    await fs.writeFile(path.join(workRepo, 'README.md'), '# Demo Project\n', 'utf8');
    await fs.writeFile(path.join(workRepo, 'src', 'index.ts'), 'export const hello = () => "world";\n', 'utf8');
    await execFileAsync('git', ['add', '.'], { cwd: workRepo });
    await execFileAsync('git', ['commit', '-m', 'Initial commit'], { cwd: workRepo });
    await execFileAsync('git', ['tag', 'v1.0.0'], { cwd: workRepo });
    await execFileAsync('git', ['checkout', '-b', 'feature/login'], { cwd: workRepo });
    await fs.writeFile(path.join(workRepo, 'src', 'auth.ts'), 'export const auth = true;\n', 'utf8');
    await execFileAsync('git', ['add', '.'], { cwd: workRepo });
    await execFileAsync('git', ['commit', '-m', 'Add auth'], { cwd: workRepo });
    await execFileAsync('git', ['checkout', 'main'], { cwd: workRepo });
    await execFileAsync('git', ['clone', '--bare', workRepo, bareRepo]);

    // Mock GitHub API server
    apiServer = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const accept = req.headers.accept ?? '';

      if (url.pathname === '/repos/acme/demo') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            name: 'demo',
            full_name: 'acme/demo',
            private: false,
            owner: { login: 'acme' },
            html_url: 'https://github.com/acme/demo',
            description: 'Demo repository for integration tests',
            default_branch: 'main',
            has_wiki: false,
          })
        );
        return;
      }

      if (url.pathname === '/repos/acme/demo/branches') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify([
            { name: 'main', commit: { sha: '111111' } },
            { name: 'feature/login', commit: { sha: '222222' } },
          ])
        );
        return;
      }

      if (url.pathname === '/repos/acme/demo/tags') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify([{ name: 'v1.0.0', commit: { sha: '111111' } }]));
        return;
      }

      if (url.pathname === '/repos/acme/demo/labels') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify([{ name: 'bug', color: 'd73a4a' }]));
        return;
      }

      if (url.pathname === '/repos/acme/demo/milestones') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify([{ number: 1, title: 'v1.0', state: 'open' }]));
        return;
      }

      if (url.pathname === '/repos/acme/demo/contributors') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify([{ login: 'alice', contributions: 10 }]));
        return;
      }

      if (url.pathname === '/repos/acme/demo/issues/comments') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify([
            {
              id: 101,
              issue_url: `${apiBaseUrl}/repos/acme/demo/issues/1`,
              user: { login: 'bob' },
              created_at: '2026-01-02T00:00:00Z',
              updated_at: '2026-01-02T00:00:00Z',
              body: 'Confirmed bug on Windows.',
            },
            {
              id: 102,
              issue_url: `${apiBaseUrl}/repos/acme/demo/issues/2`,
              user: { login: 'alice' },
              created_at: '2026-01-03T00:00:00Z',
              updated_at: '2026-01-03T00:00:00Z',
              body: 'PR looks clean!',
            },
          ])
        );
        return;
      }

      if (url.pathname === '/repos/acme/demo/issues') {
        // Deliberately includes PR #2 so we verify it is filtered out of issues/
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify([
            {
              id: 1,
              number: 1,
              title: 'App crashes on empty config',
              state: 'open',
              user: { login: 'alice' },
              labels: [{ name: 'bug', color: 'd73a4a' }],
              comments: 1,
              created_at: '2026-01-01T00:00:00Z',
              updated_at: '2026-01-02T00:00:00Z',
              closed_at: null,
              body: 'Steps to reproduce...',
            },
            {
              id: 2,
              number: 2,
              title: 'Add authentication module',
              state: 'closed',
              user: { login: 'bob' },
              labels: [],
              comments: 1,
              created_at: '2026-01-02T10:00:00Z',
              updated_at: '2026-01-03T00:00:00Z',
              closed_at: '2026-01-03T00:00:00Z',
              body: 'Implements login',
              pull_request: { url: `${apiBaseUrl}/repos/acme/demo/pulls/2` },
            },
          ])
        );
        return;
      }

      if (url.pathname === '/repos/acme/demo/pulls/comments') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify([
            {
              id: 201,
              pull_request_url: `${apiBaseUrl}/repos/acme/demo/pulls/2`,
              path: 'src/auth.ts',
              line: 1,
              diff_hunk: '@@ -0,0 +1 @@\n+export const auth = true;',
              user: { login: 'alice' },
              created_at: '2026-01-02T12:00:00Z',
              updated_at: '2026-01-02T12:00:00Z',
              body: 'Nice concise export!',
            },
          ])
        );
        return;
      }

      if (url.pathname === '/repos/acme/demo/pulls') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify([
            {
              id: 2,
              number: 2,
              title: 'Add authentication module',
              state: 'closed',
              draft: false,
              user: { login: 'bob' },
              labels: [],
              created_at: '2026-01-02T10:00:00Z',
              updated_at: '2026-01-03T00:00:00Z',
              closed_at: '2026-01-03T00:00:00Z',
              merged_at: '2026-01-03T00:00:00Z',
              head: { label: 'bob:feature/login', ref: 'feature/login', sha: '222222' },
              base: { label: 'acme:main', ref: 'main', sha: '111111' },
              body: 'Implements login',
            },
          ])
        );
        return;
      }

      if (url.pathname === '/repos/acme/demo/pulls/2') {
        if (accept.includes('diff')) {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end('diff --git a/src/auth.ts b/src/auth.ts\n+export const auth = true;\n');
          return;
        }
        if (accept.includes('patch')) {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end('From 222222 Mon Sep 17 00:00:00 2001\nSubject: Add auth\n');
          return;
        }
      }

      if (url.pathname === '/repos/acme/demo/pulls/2/reviews') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify([
            {
              id: 301,
              user: { login: 'alice' },
              state: 'APPROVED',
              body: 'Ship it!',
              submitted_at: '2026-01-02T13:00:00Z',
            },
          ])
        );
        return;
      }

      if (url.pathname === '/repos/acme/demo/pulls/2/files') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify([
            {
              filename: 'src/auth.ts',
              status: 'added',
              additions: 1,
              deletions: 0,
              changes: 1,
            },
          ])
        );
        return;
      }

      if (url.pathname === '/repos/acme/demo/pulls/2/commits') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify([
            {
              sha: '222222',
              commit: { message: 'Add auth' },
            },
          ])
        );
        return;
      }

      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: `Unhandled route: ${url.pathname}` }));
    });

    await new Promise<void>((resolve) => apiServer.listen(0, '127.0.0.1', resolve));
    const addr = apiServer.address() as AddressInfo;
    apiBaseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => apiServer.close((err) => (err ? reject(err) : resolve())));
    await removeDirForce(tempRoot);
  });

  it('archives git mirror, bundle, files, issues, pull requests, markdown, and zip', async () => {
    const manifest = await runBackup({
      repo: 'acme/demo',
      outputDir,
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
      createZip: true,
      apiBaseUrl,
      gitBaseUrl: gitHostRoot,
    });

    const backupDir = path.join(outputDir, manifest.backupId);

    assert.equal(manifest.repo.fullName, 'acme/demo');
    assert.equal(manifest.stats.branches, 2);
    assert.equal(manifest.stats.tags, 1);
    assert.equal(manifest.stats.issues, 1);
    assert.equal(manifest.stats.issueComments, 1);
    assert.equal(manifest.stats.pullRequests, 1);
    assert.equal(manifest.stats.prReviews, 1);
    assert.equal(manifest.stats.prReviewComments, 1);
    assert.equal(manifest.stats.prComments, 1);

    assert.equal(await fileExists(path.join(backupDir, 'manifest.json')), true);
    assert.equal(await fileExists(path.join(backupDir, 'README.md')), true);
    assert.equal(await fileExists(path.join(backupDir, 'repo.git', 'HEAD')), true);
    assert.equal(await fileExists(path.join(backupDir, 'repo.bundle')), true);
    assert.equal(await fileExists(path.join(backupDir, 'files', 'src', 'index.ts')), true);
    assert.equal(await fileExists(path.join(backupDir, 'files', '.git')), false);

    const filesContent = await fs.readFile(path.join(backupDir, 'files', 'src', 'index.ts'), 'utf8');
    assert.match(filesContent, /hello/);

    // Issues exclude PR #2
    const issueIndex = JSON.parse(await fs.readFile(path.join(backupDir, 'issues', 'index.json'), 'utf8'));
    assert.equal(issueIndex.length, 1);
    assert.equal(issueIndex[0].number, 1);

    const issue1 = JSON.parse(
      await fs.readFile(path.join(backupDir, 'issues', 'issue-0001.json'), 'utf8')
    ) as IssueBackupRecord;
    assert.equal(issue1.comments.length, 1);
    assert.equal(issue1.comments[0].body, 'Confirmed bug on Windows.');

    // Pull request #2 includes reviews, inline comments, conversation comments, files, commits, and diff/patch
    const pr2 = JSON.parse(
      await fs.readFile(path.join(backupDir, 'pull-requests', 'pr-0002.json'), 'utf8')
    ) as PullRequestBackupRecord;
    assert.equal(pr2.reviews.length, 1);
    assert.equal(pr2.reviews[0].state, 'APPROVED');
    assert.equal(pr2.reviewComments.length, 1);
    assert.equal(pr2.comments.length, 1);
    assert.equal(pr2.files.length, 1);
    assert.equal(pr2.commits.length, 1);
    assert.equal(pr2.diffFile, 'pr-0002.diff');
    assert.equal(pr2.patchFile, 'pr-0002.patch');
    assert.equal(await fileExists(path.join(backupDir, 'pull-requests', 'pr-0002.diff')), true);

    // Markdown files exist
    const issuesMd = await fs.readFile(path.join(backupDir, 'markdown', 'ISSUES.md'), 'utf8');
    assert.match(issuesMd, /App crashes on empty config/);
    const prsMd = await fs.readFile(path.join(backupDir, 'markdown', 'PULL_REQUESTS.md'), 'utf8');
    assert.match(prsMd, /Add authentication module/);

    // ZIP file exists and is non-empty
    const zipPath = path.join(outputDir, `${manifest.backupId}.zip`);
    const zipStat = await fs.stat(zipPath);
    assert.ok(zipStat.size > 0);
  });
});
