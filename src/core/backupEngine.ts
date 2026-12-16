import path from 'node:path';
import {
  ensureDir,
  getDirectoryStats,
  padNumber,
  sanitizeFilename,
  writeJson,
} from './fsUtils.js';
import {
  cloneMirror,
  cloneWikiMirror,
  createBundle,
  createFilesSnapshot,
} from './gitBackup.js';
import { GitHubClient } from './githubClient.js';
import { generateMarkdownArchive } from './markdownExporter.js';
import { parseRepoInput } from './repoParser.js';
import type {
  BackupManifest,
  BackupOptions,
  BackupProgressEvent,
  GitHubBranch,
  GitHubComment,
  GitHubContributor,
  GitHubIssue,
  GitHubLabel,
  GitHubMilestone,
  GitHubPrCommit,
  GitHubPrFile,
  GitHubPullRequest,
  GitHubRelease,
  GitHubRepo,
  GitHubReview,
  GitHubReviewComment,
  GitHubTag,
  IssueBackupRecord,
  IssueSummary,
  PullRequestBackupRecord,
  PullRequestSummary,
  RateLimitInfo,
} from './types.js';
import { createZipArchive } from './zipPackager.js';

export interface BackupCallbacks {
  onProgress?: (event: BackupProgressEvent) => void;
  onLog?: (message: string) => void;
  onRateLimit?: (info: RateLimitInfo) => void;
  signal?: AbortSignal;
}

function formatTimestampForId(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}_${pad(date.getUTCHours())}-${pad(date.getUTCMinutes())}-${pad(date.getUTCSeconds())}`;
}

function extractNumberFromUrl(url: string | undefined): number | null {
  if (!url) return null;
  const match = url.match(/\/(\d+)(?:[/?#]|$)/);
  return match ? Number.parseInt(match[1], 10) : null;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('The operation was aborted.', 'AbortError');
  }
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  signal: AbortSignal | undefined,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (true) {
      throwIfAborted(signal);
      const current = nextIndex;
      nextIndex += 1;
      if (current >= items.length) {
        return;
      }
      results[current] = await fn(items[current], current);
    }
  }

  const workerCount = Math.min(concurrency, Math.max(items.length, 1));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

function buildGitRemoteUrl(gitBaseUrl: string | undefined, owner: string, repo: string, suffix: string): string {
  const base = (gitBaseUrl ?? 'https://github.com').replace(/[/\\]+$/, '');
  if (/^https?:\/\//i.test(base) || /^file:\/\//i.test(base)) {
    return `${base}/${owner}/${repo}${suffix}`;
  }
  return path.join(base, `${owner}`, `${repo}${suffix}`);
}

export async function runBackup(
  options: BackupOptions,
  callbacks: BackupCallbacks = {}
): Promise<BackupManifest> {
  const startedAtDate = new Date();
  const startedAtMs = Date.now();
  const { signal } = callbacks;
  const warnings: string[] = [];

  const log = (msg: string) => {
    callbacks.onLog?.(msg);
  };

  const progress = (event: BackupProgressEvent) => {
    callbacks.onProgress?.(event);
  };

  throwIfAborted(signal);

  const parsed = parseRepoInput(options.repo);
  const backupId = `${sanitizeFilename(parsed.owner, 40)}__${sanitizeFilename(parsed.repo, 60)}__${formatTimestampForId(startedAtDate)}`;
  const outputRoot = path.resolve(options.outputDir);
  const backupDir = path.join(outputRoot, backupId);

  progress({ stage: 'initializing', message: `Preparing backup directory for ${parsed.fullName}`, percent: 2 });
  await ensureDir(backupDir);
  log(`Backup directory: ${backupDir}`);

  const client = new GitHubClient({
    token: options.token,
    apiBaseUrl: options.apiBaseUrl,
    onRateLimit: callbacks.onRateLimit,
    onLog: log,
    signal,
  });

  // 1. Metadata
  progress({ stage: 'metadata', message: `Fetching metadata for ${parsed.fullName}...`, percent: 6 });
  const repoMeta = await client.getJson<GitHubRepo>(`/repos/${parsed.owner}/${parsed.repo}`);
  await writeJson(path.join(backupDir, 'metadata', 'repository.json'), repoMeta);

  async function fetchOptionalMetadata<T>(label: string, endpoint: string, fileName: string): Promise<T[]> {
    try {
      const data = await client.getPaginated<T>(endpoint);
      await writeJson(path.join(backupDir, 'metadata', fileName), data);
      return data;
    } catch (err) {
      if ((err as Error).name === 'AbortError') throw err;
      const msg = `Could not fetch ${label}: ${(err as Error).message}`;
      warnings.push(msg);
      log(`Warning: ${msg}`);
      await writeJson(path.join(backupDir, 'metadata', fileName), []);
      return [];
    }
  }

  const [branches, tags, labels, milestones, contributors] = await Promise.all([
    fetchOptionalMetadata<GitHubBranch>('branches', `/repos/${parsed.owner}/${parsed.repo}/branches`, 'branches.json'),
    fetchOptionalMetadata<GitHubTag>('tags', `/repos/${parsed.owner}/${parsed.repo}/tags`, 'tags.json'),
    fetchOptionalMetadata<GitHubLabel>('labels', `/repos/${parsed.owner}/${parsed.repo}/labels`, 'labels.json'),
    fetchOptionalMetadata<GitHubMilestone>(
      'milestones',
      `/repos/${parsed.owner}/${parsed.repo}/milestones?state=all`,
      'milestones.json'
    ),
    fetchOptionalMetadata<GitHubContributor>(
      'contributors',
      `/repos/${parsed.owner}/${parsed.repo}/contributors`,
      'contributors.json'
    ),
  ]);

  log(
    `Metadata loaded: ${branches.length} branches, ${tags.length} tags, ${labels.length} labels, ${milestones.length} milestones.`
  );

  // 2. Git Mirror, Bundle, Files Snapshot
  const bareDir = path.join(backupDir, 'repo.git');
  let gitMirrorCreated = false;
  let gitBundleCreated = false;
  let filesSnapshotCreated = false;
  let wikiMirrorCreated = false;

  if (options.includeGitMirror || options.includeBundle || options.includeFilesSnapshot) {
    throwIfAborted(signal);
    const remoteUrl = buildGitRemoteUrl(options.gitBaseUrl, parsed.owner, parsed.repo, '.git');
    progress({ stage: 'git-mirror', message: 'Cloning full git mirror (branches, tags, history)...', percent: 15 });
    await cloneMirror(remoteUrl, bareDir, {
      token: options.token,
      onLog: log,
      signal,
    });
    gitMirrorCreated = true;

    if (options.includeBundle) {
      progress({ stage: 'git-bundle', message: 'Creating portable repo.bundle...', percent: 26 });
      const bundleRes = await createBundle(bareDir, path.join(backupDir, 'repo.bundle'), { signal });
      gitBundleCreated = bundleRes.created;
      if (!bundleRes.created && bundleRes.reason) {
        warnings.push(bundleRes.reason);
        log(bundleRes.reason);
      }
    }

    if (options.includeFilesSnapshot) {
      progress({ stage: 'files-snapshot', message: 'Extracting browsable working-tree files...', percent: 32 });
      const filesRes = await createFilesSnapshot(
        bareDir,
        path.join(backupDir, 'files'),
        repoMeta.default_branch,
        { onLog: log, signal }
      );
      filesSnapshotCreated = filesRes.created;
      if (!filesRes.created && filesRes.reason) {
        warnings.push(filesRes.reason);
        log(filesRes.reason);
      }
    }
  }

  // 3. Optional Wiki
  if (options.includeWiki) {
    throwIfAborted(signal);
    progress({ stage: 'wiki', message: 'Checking and mirroring repository wiki...', percent: 37 });
    if (repoMeta.has_wiki === false) {
      const reason = 'Wiki is disabled on this repository.';
      warnings.push(reason);
      log(reason);
    } else {
      const wikiUrl = buildGitRemoteUrl(options.gitBaseUrl, parsed.owner, parsed.repo, '.wiki.git');
      const wikiRes = await cloneWikiMirror(wikiUrl, path.join(backupDir, 'wiki.git'), {
        token: options.token,
        onLog: log,
        signal,
      });
      wikiMirrorCreated = wikiRes.backedUp;
      if (!wikiRes.backedUp && wikiRes.reason) {
        warnings.push(wikiRes.reason);
        log(wikiRes.reason);
      }
    }
  }

  // 4. Bulk Issue/PR conversation comments (if issues or PRs requested)
  const commentsByNumber = new Map<number, GitHubComment[]>();
  if (options.includeIssues || options.includePullRequests) {
    throwIfAborted(signal);
    progress({ stage: 'issues', message: 'Fetching issue & PR conversation comments...', percent: 42 });
    try {
      const allComments = await client.getPaginated<GitHubComment>(
        `/repos/${parsed.owner}/${parsed.repo}/issues/comments`,
        (count) => {
          progress({
            stage: 'issues',
            message: `Fetched ${count} conversation comments...`,
            percent: 45,
          });
        }
      );
      for (const comment of allComments) {
        const num = extractNumberFromUrl(comment.issue_url) ?? extractNumberFromUrl(comment.html_url);
        if (num !== null) {
          const list = commentsByNumber.get(num) ?? [];
          list.push(comment);
          commentsByNumber.set(num, list);
        }
      }
      log(`Grouped ${allComments.length} conversation comments across issues & PRs.`);
    } catch (err) {
      if ((err as Error).name === 'AbortError') throw err;
      const msg = `Could not fetch bulk conversation comments: ${(err as Error).message}`;
      warnings.push(msg);
      log(`Warning: ${msg}`);
    }
  }

  // 5. Issues (Bug Reports)
  const issueRecords: IssueBackupRecord[] = [];
  const issueSummaries: IssueSummary[] = [];
  let totalIssueComments = 0;

  if (options.includeIssues) {
    throwIfAborted(signal);
    progress({ stage: 'issues', message: 'Fetching all issues / bug reports...', percent: 50 });
    const rawIssues = await client.getPaginated<GitHubIssue>(
      `/repos/${parsed.owner}/${parsed.repo}/issues?state=all`,
      (count) => {
        progress({
          stage: 'issues',
          message: `Fetched ${count} issue entries...`,
          percent: 54,
        });
      }
    );

    // GitHub's /issues endpoint includes PRs; filter them out so bug reports stay distinct.
    const trueIssues = rawIssues.filter((item) => !item.pull_request);
    log(`Found ${trueIssues.length} true issues (filtered out ${rawIssues.length - trueIssues.length} PR items).`);

    for (let i = 0; i < trueIssues.length; i++) {
      throwIfAborted(signal);
      const issue = trueIssues[i];
      const comments = (commentsByNumber.get(issue.number) ?? []).sort((a, b) =>
        a.created_at.localeCompare(b.created_at)
      );
      totalIssueComments += comments.length;

      const fileName = `issue-${padNumber(issue.number)}.json`;
      const record: IssueBackupRecord = { issue, comments };
      issueRecords.push(record);
      await writeJson(path.join(backupDir, 'issues', fileName), record);

      issueSummaries.push({
        number: issue.number,
        title: issue.title,
        state: issue.state,
        author: issue.user?.login ?? 'ghost',
        labels: (issue.labels ?? []).map((l) =>
          typeof l === 'string' ? { name: l, color: '6e7681' } : { name: l.name, color: l.color || '6e7681' }
        ),
        commentsCount: comments.length,
        createdAt: issue.created_at,
        updatedAt: issue.updated_at,
        closedAt: issue.closed_at,
        file: fileName,
      });
    }

    issueSummaries.sort((a, b) => b.number - a.number);
    await writeJson(path.join(backupDir, 'issues', 'index.json'), issueSummaries);
  }

  // 6. Pull Requests (Merge Requests)
  const prRecords: PullRequestBackupRecord[] = [];
  const prSummaries: PullRequestSummary[] = [];
  let totalPrComments = 0;
  let totalPrReviews = 0;
  let totalPrReviewComments = 0;

  if (options.includePullRequests) {
    throwIfAborted(signal);
    progress({ stage: 'pull-requests', message: 'Fetching inline PR review comments...', percent: 60 });

    const reviewCommentsByPr = new Map<number, GitHubReviewComment[]>();
    try {
      const allReviewComments = await client.getPaginated<GitHubReviewComment>(
        `/repos/${parsed.owner}/${parsed.repo}/pulls/comments`
      );
      for (const rc of allReviewComments) {
        const prNum = extractNumberFromUrl(rc.pull_request_url) ?? extractNumberFromUrl(rc.html_url);
        if (prNum !== null) {
          const list = reviewCommentsByPr.get(prNum) ?? [];
          list.push(rc);
          reviewCommentsByPr.set(prNum, list);
        }
      }
      log(`Grouped ${allReviewComments.length} inline PR review comments.`);
    } catch (err) {
      if ((err as Error).name === 'AbortError') throw err;
      const msg = `Could not fetch bulk PR review comments: ${(err as Error).message}`;
      warnings.push(msg);
      log(`Warning: ${msg}`);
    }

    progress({ stage: 'pull-requests', message: 'Fetching all pull requests / merge requests...', percent: 64 });
    const pulls = await client.getPaginated<GitHubPullRequest>(
      `/repos/${parsed.owner}/${parsed.repo}/pulls?state=all`,
      (count) => {
        progress({
          stage: 'pull-requests',
          message: `Fetched ${count} pull requests...`,
          percent: 66,
        });
      }
    );

    log(`Archiving details for ${pulls.length} pull requests...`);

    let completedPrs = 0;
    const records = await mapWithConcurrency(pulls, 4, signal, async (pr) => {
      const basePath = `/repos/${parsed.owner}/${parsed.repo}/pulls/${pr.number}`;
      const [reviews, files, commits] = await Promise.all([
        client.getPaginated<GitHubReview>(`${basePath}/reviews`).catch((err) => {
          if ((err as Error).name === 'AbortError') throw err;
          warnings.push(`PR #${pr.number} reviews error: ${(err as Error).message}`);
          return [] as GitHubReview[];
        }),
        client.getPaginated<GitHubPrFile>(`${basePath}/files`).catch((err) => {
          if ((err as Error).name === 'AbortError') throw err;
          warnings.push(`PR #${pr.number} files error: ${(err as Error).message}`);
          return [] as GitHubPrFile[];
        }),
        client.getPaginated<GitHubPrCommit>(`${basePath}/commits`).catch((err) => {
          if ((err as Error).name === 'AbortError') throw err;
          warnings.push(`PR #${pr.number} commits error: ${(err as Error).message}`);
          return [] as GitHubPrCommit[];
        }),
      ]);

      let diffFile: string | undefined;
      let patchFile: string | undefined;
      let diffNote: string | undefined;

      if (options.includePrDiffs) {
        const diffRes = await client.getText(basePath, 'application/vnd.github.v3.diff');
        if (diffRes.ok) {
          diffFile = `pr-${padNumber(pr.number)}.diff`;
          const fsPromises = await import('node:fs/promises');
          await ensureDir(path.join(backupDir, 'pull-requests'));
          await fsPromises.writeFile(path.join(backupDir, 'pull-requests', diffFile), diffRes.text, 'utf8');
        } else {
          diffNote = diffRes.reason;
        }

        const patchRes = await client.getText(basePath, 'application/vnd.github.v3.patch');
        if (patchRes.ok) {
          patchFile = `pr-${padNumber(pr.number)}.patch`;
          const fsPromises = await import('node:fs/promises');
          await ensureDir(path.join(backupDir, 'pull-requests'));
          await fsPromises.writeFile(path.join(backupDir, 'pull-requests', patchFile), patchRes.text, 'utf8');
        }
      }

      const comments = (commentsByNumber.get(pr.number) ?? []).sort((a, b) =>
        a.created_at.localeCompare(b.created_at)
      );
      const reviewComments = (reviewCommentsByPr.get(pr.number) ?? []).sort((a, b) =>
        a.created_at.localeCompare(b.created_at)
      );

      const additions = pr.additions ?? files.reduce((sum, f) => sum + (f.additions ?? 0), 0);
      const deletions = pr.deletions ?? files.reduce((sum, f) => sum + (f.deletions ?? 0), 0);
      const changedFiles = pr.changed_files ?? files.length;

      const enrichedPr: GitHubPullRequest = {
        ...pr,
        additions,
        deletions,
        changed_files: changedFiles,
      };

      const record: PullRequestBackupRecord = {
        pullRequest: enrichedPr,
        comments,
        reviews,
        reviewComments,
        files,
        commits,
        diffFile,
        patchFile,
        diffNote,
      };

      const fileName = `pr-${padNumber(pr.number)}.json`;
      await writeJson(path.join(backupDir, 'pull-requests', fileName), record);

      completedPrs += 1;
      const pct = 66 + Math.round((completedPrs / Math.max(pulls.length, 1)) * 18);
      progress({
        stage: 'pull-requests',
        message: `Archived PR #${pr.number} (${completedPrs}/${pulls.length})`,
        current: completedPrs,
        total: pulls.length,
        percent: pct,
      });

      return { record, fileName };
    });

    for (const { record, fileName } of records) {
      prRecords.push(record);
      const pr = record.pullRequest;
      totalPrComments += record.comments.length;
      totalPrReviews += record.reviews.length;
      totalPrReviewComments += record.reviewComments.length;

      prSummaries.push({
        number: pr.number,
        title: pr.title,
        state: pr.state,
        merged: Boolean(pr.merged_at),
        draft: Boolean(pr.draft),
        author: pr.user?.login ?? 'ghost',
        baseRef: pr.base.ref,
        headRef: pr.head.ref,
        labels: (pr.labels ?? []).map((l) => ({ name: l.name, color: l.color || '6e7681' })),
        commentsCount: record.comments.length,
        reviewsCount: record.reviews.length,
        reviewCommentsCount: record.reviewComments.length,
        changedFiles: pr.changed_files ?? record.files.length,
        additions: pr.additions ?? 0,
        deletions: pr.deletions ?? 0,
        createdAt: pr.created_at,
        updatedAt: pr.updated_at,
        mergedAt: pr.merged_at,
        closedAt: pr.closed_at,
        file: fileName,
        diffFile: record.diffFile,
        patchFile: record.patchFile,
      });
    }

    prSummaries.sort((a, b) => b.number - a.number);
    await writeJson(path.join(backupDir, 'pull-requests', 'index.json'), prSummaries);
  }

  // 7. Optional Releases
  let releasesCount = 0;
  if (options.includeReleases) {
    throwIfAborted(signal);
    progress({ stage: 'releases', message: 'Fetching GitHub releases...', percent: 86 });
    const releases = await client.getPaginated<GitHubRelease>(`/repos/${parsed.owner}/${parsed.repo}/releases`);
    releasesCount = releases.length;

    if (options.includeReleaseAssets && releases.length > 0) {
      for (const release of releases) {
        const tagFolder = sanitizeFilename(release.tag_name || `release-${release.id}`, 50);
        for (const asset of release.assets ?? []) {
          throwIfAborted(signal);
          const safeName = sanitizeFilename(asset.name, 100);
          const destPath = path.join(backupDir, 'releases', 'assets', tagFolder, safeName);
          try {
            log(`Downloading release asset ${release.tag_name}/${asset.name}...`);
            await client.downloadFile(asset.browser_download_url, destPath);
            asset.localPath = path.posix.join('assets', tagFolder, safeName);
          } catch (err) {
            if ((err as Error).name === 'AbortError') throw err;
            const msg = `Failed downloading asset ${asset.name}: ${(err as Error).message}`;
            warnings.push(msg);
            log(`Warning: ${msg}`);
          }
        }
      }
    }

    await writeJson(path.join(backupDir, 'releases', 'releases.json'), releases);
  }

  // Build manifest skeleton prior to markdown & zip
  const expectedZipName = options.createZip ? `${backupId}.zip` : undefined;
  const manifest: BackupManifest = {
    version: '1.0.0',
    backupId,
    createdAt: startedAtDate.toISOString(),
    completedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAtMs,
    repo: {
      owner: parsed.owner,
      name: parsed.repo,
      fullName: repoMeta.full_name || parsed.fullName,
      htmlUrl: repoMeta.html_url || `https://github.com/${parsed.fullName}`,
      defaultBranch: repoMeta.default_branch || 'main',
      description: repoMeta.description ?? null,
      isPrivate: Boolean(repoMeta.private),
    },
    options: {
      repo: parsed.fullName,
      outputDir: outputRoot,
      includeGitMirror: options.includeGitMirror,
      includeBundle: options.includeBundle,
      includeFilesSnapshot: options.includeFilesSnapshot,
      includeIssues: options.includeIssues,
      includePullRequests: options.includePullRequests,
      includePrDiffs: options.includePrDiffs,
      includeReleases: options.includeReleases,
      includeReleaseAssets: options.includeReleaseAssets,
      includeWiki: options.includeWiki,
      generateMarkdown: options.generateMarkdown,
      createZip: options.createZip,
    },
    stats: {
      branches: branches.length,
      tags: tags.length,
      labels: labels.length,
      milestones: milestones.length,
      contributors: contributors.length,
      issues: issueRecords.length,
      issueComments: totalIssueComments,
      pullRequests: prRecords.length,
      prComments: totalPrComments,
      prReviews: totalPrReviews,
      prReviewComments: totalPrReviewComments,
      releases: releasesCount,
      filesCount: 0,
      totalBytes: 0,
    },
    artifacts: {
      gitMirror: gitMirrorCreated,
      gitBundle: gitBundleCreated,
      filesSnapshot: filesSnapshotCreated,
      wikiMirror: wikiMirrorCreated,
      markdown: options.generateMarkdown,
      ...(expectedZipName ? { zipFile: expectedZipName } : {}),
    },
    warnings,
  };

  // 8. Markdown export
  if (options.generateMarkdown) {
    throwIfAborted(signal);
    progress({ stage: 'markdown', message: 'Generating human-readable Markdown archive...', percent: 90 });
    await generateMarkdownArchive(backupDir, manifest, issueRecords, prRecords);
  }

  // 9. Compute directory stats & write manifest.json
  const dirStats = await getDirectoryStats(backupDir);
  manifest.stats.filesCount = dirStats.files + 1; // +1 for manifest.json itself
  manifest.stats.totalBytes = dirStats.bytes;
  manifest.completedAt = new Date().toISOString();
  manifest.durationMs = Date.now() - startedAtMs;

  await writeJson(path.join(backupDir, 'manifest.json'), manifest);
  const updatedStats = await getDirectoryStats(backupDir);
  manifest.stats.filesCount = updatedStats.files;
  manifest.stats.totalBytes = updatedStats.bytes;
  await writeJson(path.join(backupDir, 'manifest.json'), manifest);

  // 10. ZIP packaging
  if (options.createZip && expectedZipName) {
    throwIfAborted(signal);
    progress({ stage: 'zip', message: `Packaging portable ZIP archive (${expectedZipName})...`, percent: 94 });
    const zipPath = path.join(outputRoot, expectedZipName);
    const zipResult = await createZipArchive(
      backupDir,
      zipPath,
      backupId,
      (zp) => {
        progress({
          stage: 'zip',
          message: `Compressing archive (${zp.entriesProcessed} entries)...`,
          percent: 96,
        });
      },
      signal
    );
    log(`Created ZIP archive: ${zipPath} (${zipResult.bytes} bytes)`);
  }

  manifest.completedAt = new Date().toISOString();
  manifest.durationMs = Date.now() - startedAtMs;
  await writeJson(path.join(backupDir, 'manifest.json'), manifest);

  progress({ stage: 'completed', message: `Backup complete for ${manifest.repo.fullName}`, percent: 100 });
  return manifest;
}
