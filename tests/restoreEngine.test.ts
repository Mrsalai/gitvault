import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { ensureDir, removeDirForce, writeJson } from '../src/core/fsUtils.js';
import { listRefsInBareRepo } from '../src/core/gitBackup.js';
import { runRestore } from '../src/core/restoreEngine.js';
import type { BackupManifest, RestoreProgressEvent } from '../src/core/types.js';

const execFileAsync = promisify(execFile);

describe('runRestore integration', () => {
  let tempRoot: string;
  let backupDir: string;
  let targetGitHost: string;
  let targetBareRepo: string;
  let apiServer: http.Server;
  let apiBaseUrl: string;
  let mainSha: string;
  let featureSha: string;

  const createdTimeline: string[] = [];
  const createdIssues: Array<{ number: number; title: string; state: string; body: string; comments: string[] }> = [];
  const createdPrs: Array<{ number: number; title: string; base: string; head: string; body: string; merged: boolean; comments: string[] }> = [];
  const uploadedAssets: string[] = [];
  const releasesStore: Array<{ id: number; tag_name: string }> = [];
  let repoTopics: string[] = [];
  let defaultBranchSet = '';
  let triggerRateLimitOnce = false;
  let labelPatchCount = 0;
  let releasePostCount = 0;

  before(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gitvault-restore-test-'));
    backupDir = path.join(tempRoot, 'acme__demo__2026-01-01_00-00-00');
    targetGitHost = path.join(tempRoot, 'target-git-host');
    targetBareRepo = path.join(targetGitHost, 'restored-org', 'demo-restored.git');

    await ensureDir(backupDir);
    await ensureDir(targetBareRepo);
    await execFileAsync('git', ['init', '--bare'], { cwd: targetBareRepo });

    // Seed backup bare git repo with main, feature/login, and tag v1.0.0
    const seedWork = path.join(tempRoot, 'seed-work');
    await ensureDir(seedWork);
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: seedWork });
    await execFileAsync('git', ['config', 'user.name', 'Seed User'], { cwd: seedWork });
    await execFileAsync('git', ['config', 'user.email', 'seed@example.com'], { cwd: seedWork });
    await fs.writeFile(path.join(seedWork, 'README.md'), '# Original Repo\n', 'utf8');
    await execFileAsync('git', ['add', '.'], { cwd: seedWork });
    await execFileAsync('git', ['commit', '-m', 'Initial commit'], { cwd: seedWork });
    mainSha = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: seedWork })).stdout.trim();
    await execFileAsync('git', ['tag', 'v1.0.0'], { cwd: seedWork });

    await execFileAsync('git', ['checkout', '-b', 'feature/login'], { cwd: seedWork });
    await fs.writeFile(path.join(seedWork, 'login.ts'), 'export const login = true;\n', 'utf8');
    await execFileAsync('git', ['add', '.'], { cwd: seedWork });
    await execFileAsync('git', ['commit', '-m', 'Add login'], { cwd: seedWork });
    featureSha = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: seedWork })).stdout.trim();
    await execFileAsync('git', ['checkout', 'main'], { cwd: seedWork });
    await execFileAsync('git', ['clone', '--mirror', seedWork, path.join(backupDir, 'repo.git')]);

    const manifest: BackupManifest = {
      version: '1.0.0',
      backupId: 'acme__demo__2026-01-01_00-00-00',
      createdAt: '2026-01-01T00:00:00.000Z',
      completedAt: '2026-01-01T00:00:05.000Z',
      durationMs: 5000,
      repo: {
        owner: 'acme',
        name: 'demo',
        fullName: 'acme/demo',
        htmlUrl: 'https://github.com/acme/demo',
        defaultBranch: 'main',
        description: 'Original project',
        isPrivate: true,
      },
      options: {
        repo: 'acme/demo',
        outputDir: tempRoot,
        includeGitMirror: true,
        includeBundle: true,
        includeFilesSnapshot: true,
        includeIssues: true,
        includePullRequests: true,
        includePrDiffs: true,
        includeReleases: true,
        includeReleaseAssets: true,
        includeWiki: false,
        generateMarkdown: true,
        createZip: false,
      },
      stats: {
        branches: 2,
        tags: 1,
        labels: 1,
        milestones: 1,
        contributors: 1,
        issues: 1,
        issueComments: 1,
        pullRequests: 1,
        prComments: 1,
        prReviews: 1,
        prReviewComments: 1,
        releases: 1,
        filesCount: 10,
        totalBytes: 2048,
      },
      artifacts: {
        gitMirror: true,
        gitBundle: false,
        filesSnapshot: false,
        wikiMirror: false,
        markdown: false,
      },
      warnings: [],
    };

    await writeJson(path.join(backupDir, 'manifest.json'), manifest);
    await writeJson(path.join(backupDir, 'metadata', 'repository.json'), {
      name: 'demo',
      full_name: 'acme/demo',
      private: true,
      description: 'Original project',
      topics: ['typescript', 'backup'],
      default_branch: 'main',
      has_issues: true,
      has_wiki: true,
      owner: { login: 'acme' },
      html_url: 'https://github.com/acme/demo',
    });
    await writeJson(path.join(backupDir, 'metadata', 'labels.json'), [
      { name: 'bug', color: 'd73a4a', description: 'Bug report' },
    ]);
    await writeJson(path.join(backupDir, 'metadata', 'milestones.json'), [
      { number: 7, title: 'v1.0', state: 'closed', description: 'First release' },
    ]);

    await writeJson(path.join(backupDir, 'issues', 'issue-0001.json'), {
      issue: {
        id: 1,
        number: 1,
        title: 'Crash on start',
        state: 'closed',
        state_reason: 'completed',
        user: { login: 'alice' },
        labels: [{ name: 'bug', color: 'd73a4a' }],
        milestone: { number: 7, title: 'v1.0', state: 'closed' },
        comments: 1,
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T01:00:00Z',
        closed_at: '2026-01-01T01:00:00Z',
        body: 'Stack trace here. cc @someone or mail seed@example.com',
      },
      comments: [
        {
          id: 11,
          user: { login: 'bob' },
          created_at: '2026-01-01T00:30:00Z',
          updated_at: '2026-01-01T00:30:00Z',
          body: 'Fixed in next PR.',
        },
      ],
    });

    await writeJson(path.join(backupDir, 'pull-requests', 'pr-0002.json'), {
      pullRequest: {
        id: 2,
        number: 2,
        title: 'Add login feature',
        state: 'closed',
        user: { login: 'bob' },
        labels: [{ name: 'bug', color: 'd73a4a' }],
        created_at: '2026-01-02T00:00:00Z',
        updated_at: '2026-01-02T02:00:00Z',
        closed_at: '2026-01-02T02:00:00Z',
        merged_at: '2026-01-02T02:00:00Z',
        head: { label: 'bob:feature/login', ref: 'feature/login', sha: featureSha },
        base: { label: 'acme:main', ref: 'main', sha: mainSha },
        body: 'Implements login.',
      },
      comments: [
        {
          id: 21,
          user: { login: 'alice' },
          created_at: '2026-01-02T01:00:00Z',
          updated_at: '2026-01-02T01:00:00Z',
          body: 'LGTM!',
        },
      ],
      reviews: [
        {
          id: 31,
          user: { login: 'alice' },
          state: 'APPROVED',
          body: 'Clean code.',
          submitted_at: '2026-01-02T01:30:00Z',
        },
      ],
      reviewComments: [
        {
          id: 41,
          path: 'login.ts',
          line: 1,
          diff_hunk: '@@ -0,0 +1 @@\n+export const login = true;',
          user: { login: 'alice' },
          body: 'Nice!',
          created_at: '2026-01-02T01:15:00Z',
          updated_at: '2026-01-02T01:15:00Z',
        },
      ],
      files: [{ filename: 'login.ts', status: 'added', additions: 1, deletions: 0, changes: 1 }],
      commits: [{ sha: featureSha, commit: { message: 'Add login' } }],
    });

    const assetPath = path.join(backupDir, 'releases', 'assets', 'v1.0.0', 'demo.bin');
    await ensureDir(path.dirname(assetPath));
    await fs.writeFile(assetPath, Buffer.from('BINARY_PAYLOAD'));
    await writeJson(path.join(backupDir, 'releases', 'releases.json'), [
      {
        id: 1,
        tag_name: 'v1.0.0',
        name: 'Release 1.0',
        body: 'Initial release',
        draft: false,
        prerelease: false,
        created_at: '2026-01-01T00:00:00Z',
        published_at: '2026-01-01T00:00:00Z',
        assets: [
          {
            id: 99,
            name: 'demo.bin',
            content_type: 'application/octet-stream',
            size: 14,
            browser_download_url: 'https://example.com/demo.bin',
            localPath: 'assets/v1.0.0/demo.bin',
          },
        ],
      },
    ]);

    // Stateful Mock GitHub API server
    let repoExists = false;
    let nextNumber = 1;
    const labelsStore: Array<{ name: string; color: string; description?: string }> = [];
    const milestonesStore: Array<{ number: number; title: string }> = [];

    apiServer = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks);
        const jsonBody =
          req.headers['content-type']?.includes('json') && rawBody.length > 0
            ? (JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>)
            : {};

        if (req.method === 'GET' && url.pathname === '/user') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ login: 'restorer' }));
          return;
        }

        if (req.method === 'GET' && url.pathname === '/repos/restored-org/demo-restored') {
          if (!repoExists) {
            res.writeHead(404, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ message: 'Not Found' }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              name: 'demo-restored',
              full_name: 'restored-org/demo-restored',
              html_url: 'https://github.com/restored-org/demo-restored',
              default_branch: defaultBranchSet || 'main',
            })
          );
          return;
        }

        if (req.method === 'POST' && url.pathname === '/orgs/restored-org/repos') {
          repoExists = true;
          res.writeHead(201, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              name: 'demo-restored',
              full_name: 'restored-org/demo-restored',
              private: Boolean(jsonBody.private),
              html_url: 'https://github.com/restored-org/demo-restored',
              default_branch: 'main',
            })
          );
          return;
        }

        if (req.method === 'PATCH' && url.pathname === '/repos/restored-org/demo-restored') {
          if (typeof jsonBody.default_branch === 'string') {
            defaultBranchSet = jsonBody.default_branch;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              name: 'demo-restored',
              full_name: 'restored-org/demo-restored',
              html_url: 'https://github.com/restored-org/demo-restored',
              default_branch: defaultBranchSet || 'main',
            })
          );
          return;
        }

        if (req.method === 'PUT' && url.pathname === '/repos/restored-org/demo-restored/topics') {
          repoTopics = (jsonBody.names as string[]) ?? [];
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ names: repoTopics }));
          return;
        }

        if (url.pathname === '/repos/restored-org/demo-restored/labels') {
          if (req.method === 'GET') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(labelsStore));
            return;
          }
          if (req.method === 'POST') {
            labelsStore.push({
              name: String(jsonBody.name),
              color: String(jsonBody.color),
              description: typeof jsonBody.description === 'string' ? jsonBody.description : undefined,
            });
            res.writeHead(201, { 'content-type': 'application/json' });
            res.end(JSON.stringify(jsonBody));
            return;
          }
        }

        if (req.method === 'PATCH' && url.pathname.startsWith('/repos/restored-org/demo-restored/labels/')) {
          labelPatchCount += 1;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(jsonBody));
          return;
        }

        if (url.pathname === '/repos/restored-org/demo-restored/milestones') {
          if (req.method === 'GET') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(milestonesStore));
            return;
          }
          if (req.method === 'POST') {
            const num = milestonesStore.length + 1;
            const ms = { number: num, title: String(jsonBody.title) };
            milestonesStore.push(ms);
            res.writeHead(201, { 'content-type': 'application/json' });
            res.end(JSON.stringify(ms));
            return;
          }
        }

        if (req.method === 'GET' && url.pathname === '/repos/restored-org/demo-restored/issues') {
          const allItems = [
            ...createdIssues.map((i) => ({ number: i.number, title: i.title, state: i.state, body: i.body })),
            ...createdPrs.map((p) => ({
              number: p.number,
              title: p.title,
              state: 'closed',
              body: p.body,
              pull_request: {},
            })),
          ];
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(allItems));
          return;
        }

        if (req.method === 'POST' && url.pathname === '/repos/restored-org/demo-restored/issues') {
          if (triggerRateLimitOnce) {
            triggerRateLimitOnce = false;
            res.setHeader('retry-after', '1');
            res.writeHead(429, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ message: 'You have exceeded a secondary rate limit.' }));
            return;
          }
          const num = nextNumber++;
          createdTimeline.push(`issue:${num}`);
          createdIssues.push({
            number: num,
            title: String(jsonBody.title),
            state: 'open',
            body: String(jsonBody.body),
            comments: [],
          });
          res.writeHead(201, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ number: num, title: jsonBody.title, state: 'open' }));
          return;
        }

        const issuePatchMatch = url.pathname.match(/^\/repos\/restored-org\/demo-restored\/issues\/(\d+)$/);
        if (req.method === 'PATCH' && issuePatchMatch) {
          const num = Number(issuePatchMatch[1]);
          const found = createdIssues.find((i) => i.number === num);
          if (found && typeof jsonBody.state === 'string') {
            found.state = jsonBody.state;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ number: num, state: jsonBody.state ?? 'open' }));
          return;
        }

        const commentsMatch = url.pathname.match(/^\/repos\/restored-org\/demo-restored\/issues\/(\d+)\/comments$/);
        if (req.method === 'POST' && commentsMatch) {
          const num = Number(commentsMatch[1]);
          const issueTarget = createdIssues.find((i) => i.number === num);
          if (issueTarget) issueTarget.comments.push(String(jsonBody.body));
          const prTarget = createdPrs.find((p) => p.number === num);
          if (prTarget) prTarget.comments.push(String(jsonBody.body));
          res.writeHead(201, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ id: Date.now(), body: jsonBody.body }));
          return;
        }

        if (req.method === 'POST' && url.pathname === '/repos/restored-org/demo-restored/pulls') {
          const num = nextNumber++;
          createdTimeline.push(`pr:${num}`);
          createdPrs.push({
            number: num,
            title: String(jsonBody.title),
            base: String(jsonBody.base),
            head: String(jsonBody.head),
            body: String(jsonBody.body ?? ''),
            merged: false,
            comments: [],
          });
          res.writeHead(201, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              number: num,
              title: jsonBody.title,
              state: 'open',
              base: { ref: jsonBody.base },
              head: { ref: jsonBody.head },
            })
          );
          return;
        }

        const prMergeMatch = url.pathname.match(/^\/repos\/restored-org\/demo-restored\/pulls\/(\d+)\/merge$/);
        if (req.method === 'PUT' && prMergeMatch) {
          const num = Number(prMergeMatch[1]);
          const prTarget = createdPrs.find((p) => p.number === num);
          if (prTarget) prTarget.merged = true;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ merged: true }));
          return;
        }

        if (req.method === 'GET' && url.pathname === '/repos/restored-org/demo-restored/releases') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(releasesStore));
          return;
        }

        if (req.method === 'POST' && url.pathname === '/repos/restored-org/demo-restored/releases') {
          releasePostCount += 1;
          const relObj = {
            id: 500 + releasePostCount,
            tag_name: String(jsonBody.tag_name),
            upload_url: `${apiBaseUrl}/upload-release/500{?name,label}`,
          };
          releasesStore.push({ id: relObj.id, tag_name: relObj.tag_name });
          res.writeHead(201, { 'content-type': 'application/json' });
          res.end(JSON.stringify(relObj));
          return;
        }

        if (req.method === 'POST' && url.pathname === '/upload-release/500') {
          const assetName = url.searchParams.get('name') ?? '';
          uploadedAssets.push(`${assetName}:${rawBody.toString('utf8')}`);
          res.writeHead(201, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ id: 900, name: assetName }));
          return;
        }

        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: `Unhandled ${req.method} ${url.pathname}` }));
      });
    });

    await new Promise<void>((resolve) => apiServer.listen(0, '127.0.0.1', resolve));
    const addr = apiServer.address() as AddressInfo;
    apiBaseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => apiServer.close((err) => (err ? reject(err) : resolve())));
    await removeDirForce(tempRoot);
  });

  it('restores repository, git branches/tags, labels, milestones, issues, PRs, releases, and cleans temp branches', async () => {
    const progressEvents: RestoreProgressEvent[] = [];
    const report = await runRestore({
      backupDir,
      targetRepo: 'restored-org/demo-restored',
      token: 'test-pat',
      createIfMissing: true,
      visibility: 'same',
      restoreGit: true,
      forcePush: true,
      restoreRepoSettings: true,
      restoreLabels: true,
      restoreMilestones: true,
      restoreIssues: true,
      restorePullRequests: true,
      restoreClosedPrsAsRealPrs: true,
      restoreReleases: true,
      restoreWiki: false,
      concurrency: 4,
      inlineComments: false,
      preserveNumberOrder: true,
      writeDelayMs: 0,
      apiBaseUrl,
      gitBaseUrl: targetGitHost,
    }, {
      onProgress: (ev) => progressEvents.push(ev),
    });

    const firstIssueStageIdx = progressEvents.findIndex((ev) => ev.stage === 'issues');
    const firstPrStageIdx = progressEvents.findIndex((ev) => ev.stage === 'pull-requests');
    assert.ok(firstIssueStageIdx >= 0);
    assert.ok(firstPrStageIdx > firstIssueStageIdx);

    assert.equal(report.createdRepo, true);
    assert.equal(report.stats.branchesPushed, 2);
    assert.equal(report.stats.tagsPushed, 1);
    assert.equal(report.stats.labelsRestored, 1);
    assert.equal(report.stats.milestonesRestored, 1);
    assert.equal(report.stats.issuesRestored, 1);
    assert.equal(report.stats.issueCommentsRestored, 1);
    assert.equal(report.stats.pullRequestsRestored, 1);
    assert.equal(report.stats.pullRequestsFallbackAsIssues, 0);
    assert.equal(report.stats.releasesRestored, 1);
    assert.equal(report.stats.releaseAssetsUploaded, 1);
    assert.equal(report.stats.tempBranchesCleaned, 2);

    assert.deepEqual(repoTopics, ['typescript', 'backup']);
    assert.equal(defaultBranchSet, 'main');

    // Verify exact git refs in target bare repo and confirm no restore/pr-* temp branches remain
    const headRefs = await listRefsInBareRepo(targetBareRepo, 'refs/heads');
    const tagRefs = await listRefsInBareRepo(targetBareRepo, 'refs/tags');
    assert.deepEqual(
      headRefs.map((r) => ({ ref: r.ref, sha: r.sha })).sort((a, b) => a.ref.localeCompare(b.ref)),
      [
        { ref: 'refs/heads/feature/login', sha: featureSha },
        { ref: 'refs/heads/main', sha: mainSha },
      ]
    );
    assert.equal(tagRefs.length, 1);
    assert.equal(tagRefs[0].ref, 'refs/tags/v1.0.0');

    // Chronological order: issue #1 before PR #2
    assert.deepEqual(createdTimeline, ['issue:1', 'pr:2']);
    assert.equal(createdIssues[0].state, 'closed');
    assert.match(createdIssues[0].body, /Originally Issue \*\*#1\*\* by `@alice`/);
    assert.match(createdIssues[0].body, /cc `@someone` or mail seed@example\.com/);
    assert.equal(createdIssues[0].comments.length, 1);

    // PR #2 recreated as real PR and merged onto temp branch
    assert.equal(createdPrs[0].merged, true);
    assert.equal(createdPrs[0].base, 'restore/pr-2-base');
    assert.equal(createdPrs[0].head, 'restore/pr-2-head');
    assert.equal(createdPrs[0].comments.length, 2); // 1 review/inline digest + 1 conversation comment
    assert.match(createdPrs[0].comments[0], /Restored Reviews/);
    assert.match(createdPrs[0].comments[0], /Restored Inline Code Review Comments/);

    // Release asset uploaded
    assert.deepEqual(uploadedAssets, ['demo.bin:BINARY_PAYLOAD']);
  });

  it('auto-resumes by skipping already-restored items, recovers from 429, and inlines comments in parallel mode', async () => {
    const startIssueCount = createdIssues.length;
    const startPrCount = createdPrs.length;

    // Add two new issues (#3 and #4) while #1 and #2 already exist on target repo
    await writeJson(path.join(backupDir, 'issues', 'issue-0003.json'), {
      issue: {
        id: 3,
        number: 3,
        title: 'Third bug',
        state: 'closed',
        user: { login: 'carol' },
        labels: [],
        comments: 1,
        created_at: '2026-01-03T00:00:00Z',
        updated_at: '2026-01-03T01:00:00Z',
        closed_at: '2026-01-03T01:00:00Z',
        body: 'Details 3',
      },
      comments: [
        {
          id: 301,
          user: { login: 'dave' },
          created_at: '2026-01-03T00:15:00Z',
          updated_at: '2026-01-03T00:15:00Z',
          body: 'Inlined reply 3',
        },
      ],
    });
    await writeJson(path.join(backupDir, 'issues', 'issue-0004.json'), {
      issue: {
        id: 4,
        number: 4,
        title: 'Fourth bug',
        state: 'closed',
        user: { login: 'eve' },
        labels: [],
        comments: 1,
        created_at: '2026-01-04T00:00:00Z',
        updated_at: '2026-01-04T01:00:00Z',
        closed_at: '2026-01-04T01:00:00Z',
        body: 'Details 4',
      },
      comments: [
        {
          id: 401,
          user: { login: 'frank' },
          created_at: '2026-01-04T00:15:00Z',
          updated_at: '2026-01-04T00:15:00Z',
          body: 'Inlined reply 4',
        },
      ],
    });

    triggerRateLimitOnce = true;
    // Simulate Issue #1 left open by an interrupted previous run
    createdIssues[0].state = 'open';
    const releasePostsBefore = releasePostCount;

    const progressEvents: RestoreProgressEvent[] = [];
    const report = await runRestore({
      backupDir,
      targetRepo: 'restored-org/demo-restored',
      token: 'test-pat',
      createIfMissing: false,
      visibility: 'same',
      restoreGit: false,
      forcePush: true,
      restoreRepoSettings: false,
      restoreLabels: true,
      restoreMilestones: false,
      restoreIssues: true,
      restorePullRequests: true,
      restoreClosedPrsAsRealPrs: true,
      restoreReleases: true,
      restoreWiki: false,
      concurrency: 4,
      inlineComments: true,
      preserveNumberOrder: false,
      writeDelayMs: 0,
      apiBaseUrl,
      gitBaseUrl: targetGitHost,
    }, {
      onProgress: (ev) => progressEvents.push(ev),
    });

    // Unchanged label skipped PATCH, already-restored release skipped POST, and open #1 closed on resume
    assert.equal(labelPatchCount, 0);
    assert.equal(releasePostCount, releasePostsBefore);
    assert.equal(createdIssues[0].state, 'closed');

    // Already-restored #1 and #2 were skipped (zero duplicates!), while #3 and #4 were restored
    assert.equal(report.numberMap[1], 1);
    assert.equal(report.numberMap[2], 2);
    assert.equal(report.stats.issuesRestored, 2);
    assert.equal(report.stats.issueCommentsRestored, 2);
    assert.equal(report.stats.pullRequestsRestored, 0);

    const newlyCreatedIssues = createdIssues.slice(startIssueCount);
    assert.equal(newlyCreatedIssues.length, 2);
    for (const iss of newlyCreatedIssues) {
      assert.equal(iss.state, 'closed');
      assert.equal(iss.comments.length, 0); // zero separate POST /comments!
      assert.match(iss.body, /Restored Comments \(1\)/);
    }

    const newlyCreatedPrs = createdPrs.slice(startPrCount);
    assert.equal(newlyCreatedPrs.length, 0); // PR #2 skipped on resume

    const issueProgress = progressEvents.filter((ev) => ev.stage === 'issues');
    const lastIssueProgress = issueProgress[issueProgress.length - 1];
    assert.ok(lastIssueProgress);
    assert.equal(lastIssueProgress.current, 3);
    assert.equal(lastIssueProgress.total, 3);
    assert.match(lastIssueProgress.message, /3\/3 issues total \(2\/2 this run, parallel\)/);

    const prProgress = progressEvents.filter((ev) => ev.stage === 'pull-requests');
    const lastPrProgress = prProgress[prProgress.length - 1];
    assert.ok(lastPrProgress);
    assert.equal(lastPrProgress.current, 1);
    assert.equal(lastPrProgress.total, 1);
    assert.match(lastPrProgress.message, /All 1 pull requests already restored/);

    const waitEvents = progressEvents.filter((ev) => Boolean(ev.waitMessage));
    assert.ok(waitEvents.length >= 1, 'Expected at least one waitMessage progress event from 429 retry');
    for (const we of waitEvents) {
      assert.doesNotMatch(we.message, /rate limit/i, 'Progress message must remain visible while waiting');
    }
    assert.equal(lastPrProgress.waitMessage, null);
  });
});
