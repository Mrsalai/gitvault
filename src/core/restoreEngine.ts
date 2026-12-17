import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileExists, removeDirForce } from './fsUtils.js';
import {
  cloneBareFromBundle,
  commitExistsInBareRepo,
  countCommitsBetween,
  deleteRemoteBranches,
  isBareRepoEmpty,
  listRefsInBareRepo,
  pushBranchesAndTags,
  pushRefSpec,
} from './gitBackup.js';
import { GitHubApiError, GitHubClient } from './githubClient.js';
import { parseRepoInput } from './repoParser.js';
import type {
  BackupManifest,
  GitHubComment,
  GitHubIssue,
  GitHubLabel,
  GitHubMilestone,
  GitHubPullRequest,
  GitHubRelease,
  GitHubRepo,
  GitHubUser,
  IssueBackupRecord,
  PullRequestBackupRecord,
  RateLimitInfo,
  RestoreOptions,
  RestoreProgressEvent,
  RestoreReport,
} from './types.js';

export interface RestoreCallbacks {
  onProgress?: (event: RestoreProgressEvent) => void;
  onLog?: (message: string) => void;
  onRateLimit?: (info: RateLimitInfo) => void;
  onMutation?: (method: string, url: string) => void;
  onHourlyRateLimit?: (resetAtMs: number, explicit?: boolean) => number | void;
  getHourlyBlockedUntil?: () => number | null;
  onMutationSuccess?: (method: string) => void;
  signal?: AbortSignal;
}

const MAX_GITHUB_BODY_CHARS = 60_000;

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('The operation was aborted.', 'AbortError');
  }
}

async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  signal: AbortSignal | undefined,
  fn: (item: T, index: number) => Promise<void>
): Promise<void> {
  if (items.length === 0) return;
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (true) {
      throwIfAborted(signal);
      const current = nextIndex;
      nextIndex += 1;
      if (current >= items.length) {
        return;
      }
      await fn(items[current], current);
    }
  }

  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
}

class AsyncWorkerPool {
  private readonly concurrency: number;
  private readonly signal?: AbortSignal;
  private readonly queue: Array<() => Promise<void>> = [];
  private active = 0;
  private firstError: unknown = null;
  private drainResolvers: Array<() => void> = [];

  constructor(concurrency: number, signal?: AbortSignal) {
    this.concurrency = Math.max(1, concurrency);
    this.signal = signal;
  }

  enqueue(task: () => Promise<void>): void {
    if (this.firstError !== null) {
      return;
    }
    this.queue.push(task);
    this.pump();
  }

  private pump(): void {
    while (this.active < this.concurrency && this.queue.length > 0 && this.firstError === null) {
      if (this.signal?.aborted) {
        this.firstError = new DOMException('The operation was aborted.', 'AbortError');
        this.queue.length = 0;
        break;
      }
      const next = this.queue.shift()!;
      this.active += 1;
      void next()
        .catch((err) => {
          if (this.firstError === null) {
            this.firstError = err;
          }
        })
        .finally(() => {
          this.active -= 1;
          this.pump();
          if (this.active === 0 && (this.queue.length === 0 || this.firstError !== null)) {
            const resolvers = this.drainResolvers.splice(0);
            for (const resolve of resolvers) {
              resolve();
            }
          }
        });
    }

    if (this.active === 0 && (this.queue.length === 0 || this.firstError !== null)) {
      const resolvers = this.drainResolvers.splice(0);
      for (const resolve of resolvers) {
        resolve();
      }
    }
  }

  async drain(): Promise<void> {
    if (this.active === 0 && (this.queue.length === 0 || this.firstError !== null)) {
      if (this.firstError !== null) {
        throw this.firstError;
      }
      return;
    }

    await new Promise<void>((resolve) => {
      this.drainResolvers.push(resolve);
    });

    if (this.firstError !== null) {
      throw this.firstError;
    }
  }
}

function buildGitRemoteUrl(gitBaseUrl: string | undefined, owner: string, repo: string, suffix: string): string {
  const base = (gitBaseUrl ?? 'https://github.com').replace(/[/\\]+$/, '');
  if (/^https?:\/\//i.test(base) || /^file:\/\//i.test(base)) {
    return `${base}/${owner}/${repo}${suffix}`;
  }
  return path.join(base, owner, `${repo}${suffix}`);
}

async function readJsonOptional<T>(filePath: string): Promise<T | null> {
  if (!(await fileExists(filePath))) return null;
  const raw = await fs.readFile(filePath, 'utf8');
  return JSON.parse(raw) as T;
}

/**
 * Wraps GitHub @mentions outside code spans/blocks in backticks so restored
 * archives do not trigger notification-spam abuse rate limits.
 */
function neutralizeMentions(text: string): string {
  if (!text) return text;
  const parts = text.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
  for (let i = 0; i < parts.length; i += 2) {
    parts[i] = parts[i].replace(
      /(^|[\s([>{])@([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))(?![A-Za-z0-9-]|@)/g,
      '$1`@$2`'
    );
  }
  return parts.join('');
}

function formatAttributionHeader(kind: string, number: number, author: string, createdAt: string, extra?: string): string {
  return `> **Restored by GitVault** — Originally ${kind} **#${number}** by \`@${author}\` on \`${createdAt}\`${extra ? ` • ${extra}` : ''}`;
}

function formatCommentBlock(comment: GitHubComment): string {
  const who = comment.user?.login ?? 'ghost';
  const body = comment.body?.trim() ? neutralizeMentions(comment.body) : '_Empty comment._';
  return `\`@${who}\` commented on \`${comment.created_at}\`:\n\n${body}`;
}

function formatPrBody(record: PullRequestBackupRecord): string {
  const pr = record.pullRequest;
  const status = pr.merged_at ? `merged on \`${pr.merged_at}\`` : pr.state;
  const header = formatAttributionHeader(
    'Pull Request',
    pr.number,
    pr.user?.login ?? 'ghost',
    pr.created_at,
    `\`${pr.base.ref}\` ← \`${pr.head.label || pr.head.ref}\` (${status})`
  );
  const bodyText = pr.body?.trim() ? neutralizeMentions(pr.body) : '_No description provided._';
  return `${header}\n\n${bodyText}`;
}

function formatReviewSummaryComment(record: PullRequestBackupRecord): string | null {
  const parts: string[] = [];

  if (record.reviews.length > 0) {
    parts.push('### Restored Reviews');
    for (const r of record.reviews) {
      const who = r.user?.login ?? 'ghost';
      const when = r.submitted_at ? ` (${r.submitted_at})` : '';
      const cleanBody = r.body?.trim() ? neutralizeMentions(r.body.trim()) : '';
      parts.push(
        `- \`@${who}\` — \`${r.state}\`${when}${cleanBody ? `\n  > ${cleanBody.replace(/\r?\n/g, '\n  > ')}` : ''}`
      );
    }
  }

  if (record.reviewComments.length > 0) {
    if (parts.length > 0) parts.push('');
    parts.push('### Restored Inline Code Review Comments');
    for (const rc of record.reviewComments) {
      const who = rc.user?.login ?? 'ghost';
      const loc = rc.line ?? rc.original_line ?? rc.position ?? '?';
      parts.push(`\`@${who}\` on \`${rc.path}\` (line ${loc}) — \`${rc.created_at}\``);
      if (rc.diff_hunk) {
        parts.push('```diff\n' + rc.diff_hunk + '\n```');
      }
      parts.push(rc.body?.trim() ? neutralizeMentions(rc.body) : '_Empty comment_');
      parts.push('');
    }
  }

  return parts.length > 0 ? parts.join('\n') : null;
}

function formatPrFallbackIssueBody(record: PullRequestBackupRecord, includeReviews: boolean): string {
  const sections: string[] = [formatPrBody(record)];

  if (record.files.length > 0) {
    sections.push('', `### Changed Files (${record.files.length})`);
    for (const f of record.files.slice(0, 100)) {
      sections.push(`- \`${f.filename}\` (${f.status}, +${f.additions}/-${f.deletions})`);
    }
    if (record.files.length > 100) {
      sections.push(`- _...and ${record.files.length - 100} more files_`);
    }
  }

  if (includeReviews) {
    const reviewSection = formatReviewSummaryComment(record);
    if (reviewSection) {
      sections.push('', reviewSection);
    }
  }

  return sections.join('\n');
}

function buildBodyWithInlinedComments(
  baseBody: string,
  sectionHeading: string,
  blocks: string[],
  maxChars = MAX_GITHUB_BODY_CHARS
): { body: string; overflowComments: string[] } {
  if (blocks.length === 0) {
    return {
      body: baseBody.length > maxChars ? baseBody.slice(0, maxChars - 20) + '\n\n_[Truncated]_' : baseBody,
      overflowComments: [],
    };
  }

  const separator = '\n\n---\n\n';
  const header = `\n\n---\n\n## ${sectionHeading}\n\n`;
  let combined = baseBody.length > maxChars ? baseBody.slice(0, maxChars - 20) + '\n\n_[Truncated]_' : baseBody;

  let splitIndex = blocks.length;
  if (combined.length + header.length + blocks[0].length <= maxChars) {
    combined += header + blocks[0];
    splitIndex = 1;
    for (let i = 1; i < blocks.length; i++) {
      const addition = separator + blocks[i];
      if (combined.length + addition.length <= maxChars) {
        combined += addition;
        splitIndex = i + 1;
      } else {
        break;
      }
    }
  } else {
    splitIndex = 0;
  }

  // Group any remaining blocks into consolidated overflow comments <= maxChars
  const overflowComments: string[] = [];
  let currentChunk = '';
  for (let i = splitIndex; i < blocks.length; i++) {
    const block = blocks[i].length > maxChars ? blocks[i].slice(0, maxChars - 20) + '\n\n_[Truncated]_' : blocks[i];
    if (!currentChunk) {
      currentChunk = block;
    } else if (currentChunk.length + separator.length + block.length <= maxChars) {
      currentChunk += separator + block;
    } else {
      overflowComments.push(currentChunk);
      currentChunk = block;
    }
  }
  if (currentChunk) {
    overflowComments.push(currentChunk);
  }

  return { body: combined, overflowComments };
}

function normalizeTitle(title: string | undefined | null, fallback: string): string {
  const trimmed = (title ?? '').trim();
  const base = trimmed || fallback;
  return base.length > 255 ? base.slice(0, 255) : base;
}

function validStateReason(reason: string | null | undefined): 'completed' | 'not_planned' | 'reopened' | undefined {
  if (reason === 'completed' || reason === 'not_planned' || reason === 'reopened') {
    return reason;
  }
  return undefined;
}

function getLabelNames(labels: Array<GitHubLabel | string> | undefined): string[] {
  return (labels ?? [])
    .map((l) => (typeof l === 'string' ? l : l.name))
    .filter(Boolean);
}

const REMOVED_TITLE_PREFIX = '[Removed from backup] ';
const REMOVED_BODY_NOTICE =
  '> **Removed in newer GitVault backup** — This item no longer exists in the latest backup.\n\n';

function normalizeBodyForCompare(body: string | null | undefined): string {
  return (body ?? '').replace(/\r\n/g, '\n').trim();
}

function sameLabelSet(a: string[], b: string[]): boolean {
  const normA = Array.from(new Set(a.map((s) => s.toLowerCase()))).sort();
  const normB = Array.from(new Set(b.map((s) => s.toLowerCase()))).sort();
  if (normA.length !== normB.length) return false;
  for (let i = 0; i < normA.length; i++) {
    if (normA[i] !== normB[i]) return false;
  }
  return true;
}

function buildIssueSyncExpected(
  record: IssueBackupRecord,
  milestoneMap: Map<number, number>,
  inlineComments: boolean
): {
  title: string;
  body: string;
  labels: string[];
  milestone: number | null;
  state: 'open' | 'closed';
  stateReason?: 'completed' | 'not_planned' | 'reopened';
} {
  const { issue, comments } = record;
  const header = formatAttributionHeader('Issue', issue.number, issue.user?.login ?? 'ghost', issue.created_at);
  const rawBody = `${header}\n\n${issue.body?.trim() ? neutralizeMentions(issue.body) : '_No description provided._'}`;
  const body = inlineComments
    ? buildBodyWithInlinedComments(
        rawBody,
        `Restored Comments (${comments.length})`,
        comments.map((c) => formatCommentBlock(c))
      ).body
    : rawBody;
  return {
    title: normalizeTitle(issue.title, `Restored Issue #${issue.number}`),
    body,
    labels: getLabelNames(issue.labels),
    milestone: issue.milestone ? (milestoneMap.get(issue.milestone.number) ?? null) : null,
    state: issue.state === 'closed' ? 'closed' : 'open',
    stateReason: validStateReason(issue.state_reason),
  };
}

function buildPrSyncExpected(
  record: PullRequestBackupRecord,
  milestoneMap: Map<number, number>,
  inlineComments: boolean,
  isNativePr: boolean
): {
  title: string;
  body: string;
  labels: string[];
  milestone: number | null;
  state: 'open' | 'closed';
} {
  const pr = record.pullRequest;
  const isOpenPr = pr.state === 'open' && !pr.merged_at;
  if (isNativePr) {
    const reviewDigest = formatReviewSummaryComment(record);
    const allPrCommentBlocks: string[] = [
      ...(reviewDigest ? [reviewDigest] : []),
      ...record.comments.map((c) => formatCommentBlock(c)),
    ];
    const basePrBody = formatPrBody(record);
    const body = inlineComments
      ? buildBodyWithInlinedComments(
          basePrBody,
          `Restored Reviews & Comments (${record.reviews.length + record.reviewComments.length + record.comments.length})`,
          allPrCommentBlocks
        ).body
      : basePrBody;
    return {
      title: normalizeTitle(pr.title, `Restored PR #${pr.number}`),
      body,
      labels: getLabelNames(pr.labels),
      milestone: pr.milestone ? (milestoneMap.get(pr.milestone.number) ?? null) : null,
      state: isOpenPr ? 'open' : 'closed',
    };
  }

  const baseFallbackBody = formatPrFallbackIssueBody(record, true);
  const body = inlineComments
    ? buildBodyWithInlinedComments(
        baseFallbackBody,
        `Restored Conversation Comments (${record.comments.length})`,
        record.comments.map((c) => formatCommentBlock(c))
      ).body
    : baseFallbackBody;
  return {
    title: normalizeTitle(`[PR #${pr.number}] ${pr.title}`, `Restored PR #${pr.number}`),
    body,
    labels: Array.from(new Set([...getLabelNames(pr.labels), 'restored-pr'])),
    milestone: pr.milestone ? (milestoneMap.get(pr.milestone.number) ?? null) : null,
    state: isOpenPr ? 'open' : 'closed',
  };
}

interface PreparedPrPlan {
  isOpenPr: boolean;
  mode: 'open-pr' | 'closed-pr' | 'fallback';
  baseRef?: string;
  headRef?: string;
  draft?: boolean;
}

export async function runRestore(
  options: RestoreOptions,
  callbacks: RestoreCallbacks = {}
): Promise<RestoreReport> {
  const startedAtDate = new Date();
  const startedAtMs = Date.now();
  const { signal } = callbacks;
  const concurrency = Math.max(1, Math.min(10, Math.trunc(options.concurrency ?? 4)));
  const inlineComments = options.inlineComments ?? true;
  const preserveNumberOrder = options.preserveNumberOrder ?? true;
  const syncExisting = Boolean(options.syncExisting);
  const writeDelayMs = Math.max(0, options.writeDelayMs ?? 750);
  const warnings: string[] = [];
  const numberMap: Record<number, number> = {};

  const log = (msg: string) => callbacks.onLog?.(msg);
  let currentStage: RestoreProgressEvent['stage'] = 'validating';
  let lastProgressMessage = '';
  const progress = (event: RestoreProgressEvent) => {
    currentStage = event.stage;
    if (event.waitMessage === undefined) {
      lastProgressMessage = event.message;
      callbacks.onProgress?.({ ...event, waitMessage: null });
    } else {
      callbacks.onProgress?.(event);
    }
  };

  const stats = {
    branchesPushed: 0,
    tagsPushed: 0,
    labelsRestored: 0,
    labelsRemoved: 0,
    milestonesRestored: 0,
    milestonesUpdated: 0,
    milestonesRemoved: 0,
    issuesRestored: 0,
    issuesUpdated: 0,
    issuesRemoved: 0,
    issueCommentsRestored: 0,
    pullRequestsRestored: 0,
    pullRequestsUpdated: 0,
    pullRequestsRemoved: 0,
    pullRequestsFallbackAsIssues: 0,
    prCommentsRestored: 0,
    releasesRestored: 0,
    releasesUpdated: 0,
    releasesRemoved: 0,
    releaseAssetsUploaded: 0,
    tempBranchesCleaned: 0,
  };

  let tempBundleBareDir: string | null = null;
  let bareDir: string | null = null;
  let gitRemoteUrl = '';
  const pushedTempBranches: string[] = [];
  let cleanupCompleted = false;

  try {
    // 1. Validate backup & target
    throwIfAborted(signal);
    progress({ stage: 'validating', message: 'Validating backup archive and GitHub credentials...', percent: 4 });

    const backupDir = path.resolve(options.backupDir);
    const manifest = await readJsonOptional<BackupManifest>(path.join(backupDir, 'manifest.json'));
    if (!manifest) {
      throw new Error(`Invalid backup directory: manifest.json not found in "${backupDir}".`);
    }

    const token = options.token?.trim();
    if (!token) {
      throw new Error('A GitHub Personal Access Token (PAT) is required to restore to GitHub.');
    }

    const parsedTarget = parseRepoInput(options.targetRepo);
    const repoMeta = await readJsonOptional<GitHubRepo>(path.join(backupDir, 'metadata', 'repository.json'));
    const backedLabels = (await readJsonOptional<GitHubLabel[]>(path.join(backupDir, 'metadata', 'labels.json'))) ?? [];
    const backedMilestones =
      (await readJsonOptional<GitHubMilestone[]>(path.join(backupDir, 'metadata', 'milestones.json'))) ?? [];

    const client = new GitHubClient({
      token,
      apiBaseUrl: options.apiBaseUrl,
      onRateLimit: callbacks.onRateLimit,
      onLog: log,
      onWait: (msg) =>
        progress({
          stage: currentStage,
          message: lastProgressMessage || msg,
          waitMessage: msg,
        }),
      onMutation: callbacks.onMutation,
      onHourlyRateLimit: callbacks.onHourlyRateLimit,
      getHourlyBlockedUntil: callbacks.getHourlyBlockedUntil,
      onMutationSuccess: callbacks.onMutationSuccess,
      waitOnRateLimit: true,
      maxRateLimitRetries: 30,
      minPostIntervalMs: writeDelayMs,
      signal,
    });

    const authUser = await client.getJson<GitHubUser>('/user');
    log(
      `Authenticated as @${authUser.login}. Target: ${parsedTarget.fullName} (workers=${concurrency}, inlineComments=${inlineComments}, preserveOrder=${preserveNumberOrder})`
    );

    // 2. Repository creation / verification & settings
    throwIfAborted(signal);
    progress({ stage: 'repository', message: `Checking target repository ${parsedTarget.fullName}...`, percent: 10 });

    let createdRepo = false;
    let targetRepoObj: GitHubRepo;

    try {
      targetRepoObj = await client.getJson<GitHubRepo>(`/repos/${parsedTarget.owner}/${parsedTarget.repo}`);
      log(`Found existing repository: ${targetRepoObj.html_url}`);
    } catch (err) {
      if (!(err instanceof GitHubApiError) || err.status !== 404) {
        throw err;
      }
      if (!options.createIfMissing) {
        throw new Error(`Target repository ${parsedTarget.fullName} does not exist and createIfMissing is disabled.`);
      }

      const isPrivate =
        options.visibility === 'private'
          ? true
          : options.visibility === 'public'
            ? false
            : Boolean(repoMeta?.private ?? manifest.repo.isPrivate);

      const createPayload = {
        name: parsedTarget.repo,
        description: repoMeta?.description ?? manifest.repo.description ?? undefined,
        homepage: repoMeta?.homepage ?? undefined,
        private: isPrivate,
        has_issues: repoMeta?.has_issues ?? true,
        has_wiki: repoMeta?.has_wiki ?? true,
        auto_init: false,
      };

      const isPersonal = parsedTarget.owner.toLowerCase() === authUser.login.toLowerCase();
      const createEndpoint = isPersonal ? '/user/repos' : `/orgs/${parsedTarget.owner}/repos`;
      log(`Creating ${isPrivate ? 'private' : 'public'} repository via ${createEndpoint}...`);
      targetRepoObj = await client.postJson<GitHubRepo>(createEndpoint, createPayload);
      createdRepo = true;
      log(`Created repository: ${targetRepoObj.html_url}`);
    }

    if (options.restoreRepoSettings) {
      if (!createdRepo) {
        try {
          await client.patchJson<GitHubRepo>(`/repos/${parsedTarget.owner}/${parsedTarget.repo}`, {
            description: repoMeta?.description ?? manifest.repo.description ?? undefined,
            homepage: repoMeta?.homepage ?? undefined,
            has_issues: repoMeta?.has_issues ?? true,
            has_wiki: repoMeta?.has_wiki ?? true,
          });
        } catch (err) {
          if ((err as Error).name === 'AbortError') throw err;
          const msg = `Could not update repository settings: ${(err as Error).message}`;
          warnings.push(msg);
          log(`Warning: ${msg}`);
        }
      }

      if (repoMeta?.topics && repoMeta.topics.length > 0) {
        try {
          await client.putJson(`/repos/${parsedTarget.owner}/${parsedTarget.repo}/topics`, {
            names: repoMeta.topics,
          });
          log(`Restored ${repoMeta.topics.length} repository topics.`);
        } catch (err) {
          if ((err as Error).name === 'AbortError') throw err;
          const msg = `Could not restore repository topics: ${(err as Error).message}`;
          warnings.push(msg);
          log(`Warning: ${msg}`);
        }
      }
    }

    // 3. Resolve bare git repo (repo.git or fallback to repo.bundle) & push branches + tags
    bareDir = path.join(backupDir, 'repo.git');
    if (!(await fileExists(path.join(bareDir, 'HEAD')))) {
      const bundlePath = path.join(backupDir, 'repo.bundle');
      if (await fileExists(bundlePath)) {
        tempBundleBareDir = path.join(os.tmpdir(), `gitvault-restore-bare-${randomUUID()}`);
        log('repo.git not found; extracting temporary bare repo from repo.bundle...');
        await cloneBareFromBundle(bundlePath, tempBundleBareDir, { onLog: log, signal });
        bareDir = tempBundleBareDir;
      } else {
        bareDir = null;
      }
    }

    gitRemoteUrl = buildGitRemoteUrl(options.gitBaseUrl, parsedTarget.owner, parsedTarget.repo, '.git');
    const pushedBranchNames = new Set<string>();
    const branchShaMap = new Map<string, string>();

    if (bareDir && !(await isBareRepoEmpty(bareDir, signal))) {
      const headRefs = await listRefsInBareRepo(bareDir, 'refs/heads', signal);
      for (const r of headRefs) {
        const shortName = r.ref.replace(/^refs\/heads\//, '');
        pushedBranchNames.add(shortName);
        branchShaMap.set(shortName, r.sha);
      }
    }

    if (options.restoreGit) {
      throwIfAborted(signal);
      progress({ stage: 'git-push', message: 'Pushing all branches, tags, and commit history...', percent: 22 });

      if (!bareDir || pushedBranchNames.size === 0 && (await isBareRepoEmpty(bareDir, signal))) {
        const msg = 'No git commits found in backup; skipped git push.';
        warnings.push(msg);
        log(msg);
      } else {
        const pushRes = await pushBranchesAndTags(bareDir, gitRemoteUrl, {
          token,
          force: options.forcePush,
          prune: syncExisting && options.forcePush,
          onLog: log,
          signal,
        });
        stats.branchesPushed = pushRes.branchesPushed;
        stats.tagsPushed = pushRes.tagsPushed;
        log(`Pushed ${pushRes.branchesPushed} branches and ${pushRes.tagsPushed} tags.`);

        const defaultBranch = repoMeta?.default_branch || manifest.repo.defaultBranch;
        if (
          defaultBranch &&
          pushedBranchNames.has(defaultBranch) &&
          (createdRepo || targetRepoObj.default_branch !== defaultBranch)
        ) {
          try {
            await client.patchJson(`/repos/${parsedTarget.owner}/${parsedTarget.repo}`, {
              default_branch: defaultBranch,
            });
            log(`Set default branch to "${defaultBranch}".`);
          } catch (err) {
            if ((err as Error).name === 'AbortError') throw err;
            const msg = `Could not set default branch to "${defaultBranch}": ${(err as Error).message}`;
            warnings.push(msg);
            log(`Warning: ${msg}`);
          }
        }
      }
    }

    // 4. Optional Wiki restore
    if (options.restoreWiki) {
      throwIfAborted(signal);
      const wikiDir = path.join(backupDir, 'wiki.git');
      if (await fileExists(path.join(wikiDir, 'HEAD'))) {
        progress({ stage: 'wiki', message: 'Pushing repository wiki...', percent: 33 });
        try {
          if (!(await isBareRepoEmpty(wikiDir, signal))) {
            const wikiUrl = buildGitRemoteUrl(options.gitBaseUrl, parsedTarget.owner, parsedTarget.repo, '.wiki.git');
            await pushBranchesAndTags(wikiDir, wikiUrl, {
              token,
              force: options.forcePush,
              prune: syncExisting && options.forcePush,
              onLog: log,
              signal,
            });
            log('Restored repository wiki.');
          }
        } catch (err) {
          if ((err as Error).name === 'AbortError') throw err;
          const msg = `Wiki push skipped (GitHub requires initializing the wiki in the web UI first): ${(err as Error).message}`;
          warnings.push(msg);
          log(`Warning: ${msg}`);
        }
      }
    }

    // 5. Labels (parallel) & Milestones
    const milestoneMap = new Map<number, number>();
    const existingLabelNames = new Set<string>();

    if (options.restoreLabels || options.restoreMilestones) {
      throwIfAborted(signal);
      progress({ stage: 'labels-milestones', message: 'Restoring labels and milestones...', percent: 38 });
    }

    if (options.restoreLabels && (backedLabels.length > 0 || (syncExisting && !createdRepo))) {
      try {
        const currentLabels = await client.getPaginated<GitHubLabel>(
          `/repos/${parsedTarget.owner}/${parsedTarget.repo}/labels`
        );
        const byLower = new Map<string, GitHubLabel>();
        for (const l of currentLabels) {
          byLower.set(l.name.toLowerCase(), l);
          existingLabelNames.add(l.name);
        }

        await runWithConcurrency(backedLabels, concurrency, signal, async (lbl) => {
          const existing = byLower.get(lbl.name.toLowerCase());
          const targetColor = (lbl.color || '6e7681').replace(/^#/, '');
          const payload = {
            name: lbl.name,
            color: targetColor,
            description: lbl.description ?? undefined,
          };
          if (existing) {
            const sameName = existing.name === lbl.name;
            const sameColor = (existing.color || '').replace(/^#/, '').toLowerCase() === targetColor.toLowerCase();
            const sameDesc = (existing.description ?? '') === (lbl.description ?? '');
            if (sameName && sameColor && sameDesc) {
              stats.labelsRestored += 1;
              return;
            }
            await client.patchJson(
              `/repos/${parsedTarget.owner}/${parsedTarget.repo}/labels/${encodeURIComponent(existing.name)}`,
              payload
            );
          } else {
            await client.postJson(`/repos/${parsedTarget.owner}/${parsedTarget.repo}/labels`, payload);
            existingLabelNames.add(lbl.name);
          }
          stats.labelsRestored += 1;
        });

        if (syncExisting && !createdRepo) {
          const backedLower = new Set(backedLabels.map((l) => l.name.toLowerCase()));
          const removedLabels = currentLabels.filter(
            (l) => !backedLower.has(l.name.toLowerCase()) && !(options.restorePullRequests && l.name.toLowerCase() === 'restored-pr')
          );
          await runWithConcurrency(removedLabels, concurrency, signal, async (lbl) => {
            await client.deleteRequest(
              `/repos/${parsedTarget.owner}/${parsedTarget.repo}/labels/${encodeURIComponent(lbl.name)}`
            );
            existingLabelNames.delete(lbl.name);
            stats.labelsRemoved += 1;
          });
        }

        log(
          `Restored ${stats.labelsRestored} labels${stats.labelsRemoved > 0 ? ` (removed ${stats.labelsRemoved} obsolete)` : ''}.`
        );
      } catch (err) {
        if ((err as Error).name === 'AbortError') throw err;
        const msg = `Label restoration warning: ${(err as Error).message}`;
        warnings.push(msg);
        log(`Warning: ${msg}`);
      }
    }

    if (options.restoreMilestones && (backedMilestones.length > 0 || (syncExisting && !createdRepo))) {
      try {
        const currentMilestones = await client.getPaginated<GitHubMilestone>(
          `/repos/${parsedTarget.owner}/${parsedTarget.repo}/milestones?state=all`
        );
        const byTitle = new Map<string, GitHubMilestone>();
        for (const m of currentMilestones) {
          byTitle.set(m.title, m);
        }

        const sortedMilestones = [...backedMilestones].sort((a, b) => a.number - b.number);
        for (const ms of sortedMilestones) {
          throwIfAborted(signal);
          const existing = byTitle.get(ms.title);
          if (existing) {
            milestoneMap.set(ms.number, existing.number);
            if (syncExisting) {
              const targetState = ms.state === 'closed' ? 'closed' : 'open';
              const sameState = existing.state === targetState;
              const sameDesc = (existing.description ?? '') === (ms.description ?? '');
              const sameDue = (existing.due_on ?? '').slice(0, 10) === (ms.due_on ?? '').slice(0, 10);
              if (!sameState || !sameDesc || !sameDue) {
                await client.patchJson(
                  `/repos/${parsedTarget.owner}/${parsedTarget.repo}/milestones/${existing.number}`,
                  {
                    title: ms.title,
                    state: targetState,
                    description: ms.description ?? '',
                    due_on: ms.due_on ?? null,
                  }
                );
                stats.milestonesUpdated += 1;
              }
            }
            continue;
          }
          const created = await client.postJson<GitHubMilestone>(
            `/repos/${parsedTarget.owner}/${parsedTarget.repo}/milestones`,
            {
              title: ms.title,
              state: ms.state === 'closed' ? 'closed' : 'open',
              description: ms.description ?? undefined,
              due_on: ms.due_on ?? undefined,
            }
          );
          milestoneMap.set(ms.number, created.number);
          stats.milestonesRestored += 1;
        }

        if (syncExisting && !createdRepo) {
          const backedTitles = new Set(backedMilestones.map((m) => m.title));
          for (const existing of currentMilestones) {
            throwIfAborted(signal);
            if (!backedTitles.has(existing.title)) {
              await client.deleteRequest(
                `/repos/${parsedTarget.owner}/${parsedTarget.repo}/milestones/${existing.number}`
              );
              stats.milestonesRemoved += 1;
            }
          }
        }

        log(
          `Restored ${stats.milestonesRestored} milestones${stats.milestonesUpdated > 0 ? `, updated ${stats.milestonesUpdated}` : ''}${stats.milestonesRemoved > 0 ? `, removed ${stats.milestonesRemoved}` : ''}.`
        );
      } catch (err) {
        if ((err as Error).name === 'AbortError') throw err;
        const msg = `Milestone restoration warning: ${(err as Error).message}`;
        warnings.push(msg);
        log(`Warning: ${msg}`);
      }
    }

    // 6. Load & auto-resume Issues and Pull Requests separately
    const allIssues: IssueBackupRecord[] = [];
    const allPrs: PullRequestBackupRecord[] = [];

    if (options.restoreIssues) {
      const issuesDir = path.join(backupDir, 'issues');
      if (await fileExists(issuesDir)) {
        const files = (await fs.readdir(issuesDir)).filter((f) => /^issue-\d+\.json$/i.test(f));
        const loaded = new Array<IssueBackupRecord>(files.length);
        await runWithConcurrency(files, 16, signal, async (f, idx) => {
          loaded[idx] = JSON.parse(await fs.readFile(path.join(issuesDir, f), 'utf8')) as IssueBackupRecord;
        });
        allIssues.push(...loaded);
        allIssues.sort((a, b) => a.issue.number - b.issue.number);
      }
    }

    if (options.restorePullRequests) {
      const prsDir = path.join(backupDir, 'pull-requests');
      if (await fileExists(prsDir)) {
        const files = (await fs.readdir(prsDir)).filter((f) => /^pr-\d+\.json$/i.test(f));
        const loaded = new Array<PullRequestBackupRecord>(files.length);
        await runWithConcurrency(files, 16, signal, async (f, idx) => {
          loaded[idx] = JSON.parse(await fs.readFile(path.join(prsDir, f), 'utf8')) as PullRequestBackupRecord;
        });
        allPrs.push(...loaded);
        allPrs.sort((a, b) => a.pullRequest.number - b.pullRequest.number);
      }
    }

    // Auto-resume & sync: skip unchanged issues/PRs already restored onto an existing target repo,
    // update edited items and mark/close removed items when syncExisting is enabled.
    let activeIssues = allIssues;
    let activePrs = allPrs;
    let skippedIssuesCount = 0;
    let skippedPrsCount = 0;
    const issuesToCloseOnResume: Array<{ targetNum: number; stateReason?: 'completed' | 'not_planned' | 'reopened' }> = [];
    const issuesToUpdateOnSync: Array<{
      targetNum: number;
      origNum: number;
      payload: Record<string, unknown>;
    }> = [];
    const issuesToRemoveOnSync: Array<{ targetNum: number; origNum: number; existing: GitHubIssue }> = [];
    const prsToUpdateOnSync: Array<{
      targetNum: number;
      origNum: number;
      payload: Record<string, unknown>;
    }> = [];
    const prsToRemoveOnSync: Array<{ targetNum: number; origNum: number; existing: GitHubIssue }> = [];

    if (
      !createdRepo &&
      (allIssues.length > 0 ||
        allPrs.length > 0 ||
        (syncExisting && (options.restoreIssues || options.restorePullRequests)))
    ) {
      try {
        const existingItems = await client.getPaginated<GitHubIssue>(
          `/repos/${parsedTarget.owner}/${parsedTarget.repo}/issues?state=all`
        );
        const alreadyRestoredMap = new Map<number, { kind: 'issue' | 'pr'; existing: GitHubIssue }>();
        for (const existing of existingItems) {
          const match = existing.body?.match(/Originally (Issue|Pull Request) \*\*#(\d+)\*\*/i);
          if (match) {
            const origNum = Number.parseInt(match[2], 10);
            const kind: 'issue' | 'pr' = match[1].toLowerCase() === 'issue' ? 'issue' : 'pr';
            if (!Number.isNaN(origNum) && !alreadyRestoredMap.has(origNum)) {
              alreadyRestoredMap.set(origNum, { kind, existing });
            }
          }
        }
        if (alreadyRestoredMap.size > 0) {
          if (options.restoreIssues) {
            const backedIssueNums = new Set(allIssues.map((r) => r.issue.number));
            activeIssues = allIssues.filter((record) => {
              const found = alreadyRestoredMap.get(record.issue.number);
              if (found !== undefined) {
                const { existing } = found;
                numberMap[record.issue.number] = existing.number;
                if (syncExisting) {
                  const exp = buildIssueSyncExpected(record, milestoneMap, inlineComments);
                  const existingLabels = getLabelNames(existing.labels);
                  const existingMilestone = existing.milestone?.number ?? null;
                  const changed =
                    existing.title !== exp.title ||
                    normalizeBodyForCompare(existing.body) !== normalizeBodyForCompare(exp.body) ||
                    !sameLabelSet(existingLabels, exp.labels) ||
                    existingMilestone !== exp.milestone ||
                    existing.state !== exp.state;
                  if (changed) {
                    issuesToUpdateOnSync.push({
                      targetNum: existing.number,
                      origNum: record.issue.number,
                      payload: {
                        title: exp.title,
                        body: exp.body,
                        labels: exp.labels,
                        milestone: exp.milestone,
                        state: exp.state,
                        ...(exp.state === 'closed' && exp.stateReason ? { state_reason: exp.stateReason } : {}),
                      },
                    });
                  }
                } else if (record.issue.state === 'closed' && existing.state === 'open') {
                  issuesToCloseOnResume.push({
                    targetNum: existing.number,
                    stateReason: validStateReason(record.issue.state_reason),
                  });
                }
                return false;
              }
              return true;
            });

            if (syncExisting) {
              for (const [origNum, entry] of alreadyRestoredMap.entries()) {
                if (entry.kind === 'issue' && !backedIssueNums.has(origNum)) {
                  const alreadyMarked =
                    entry.existing.state === 'closed' && entry.existing.title.startsWith(REMOVED_TITLE_PREFIX);
                  if (!alreadyMarked) {
                    issuesToRemoveOnSync.push({ targetNum: entry.existing.number, origNum, existing: entry.existing });
                  }
                }
              }
            }

            skippedIssuesCount = allIssues.length - activeIssues.length;
            if (skippedIssuesCount > 0 || issuesToRemoveOnSync.length > 0) {
              const details: string[] = [`${activeIssues.length.toLocaleString('en-US')} new`];
              if (issuesToUpdateOnSync.length > 0) details.push(`${issuesToUpdateOnSync.length} to update`);
              if (issuesToRemoveOnSync.length > 0) details.push(`${issuesToRemoveOnSync.length} removed`);
              if (issuesToCloseOnResume.length > 0) details.push(`closing ${issuesToCloseOnResume.length} left open`);
              log(
                `Resuming issues: matched ${skippedIssuesCount.toLocaleString('en-US')}/${allIssues.length.toLocaleString('en-US')} existing (${details.join(', ')}).`
              );
            }
          }

          if (options.restorePullRequests) {
            const backedPrNums = new Set(allPrs.map((r) => r.pullRequest.number));
            activePrs = allPrs.filter((record) => {
              const found = alreadyRestoredMap.get(record.pullRequest.number);
              if (found !== undefined) {
                const { existing } = found;
                numberMap[record.pullRequest.number] = existing.number;
                if (syncExisting) {
                  const isNativePr = Boolean(existing.pull_request);
                  const exp = buildPrSyncExpected(record, milestoneMap, inlineComments, isNativePr);
                  const existingLabels = getLabelNames(existing.labels);
                  const existingMilestone = existing.milestone?.number ?? null;
                  const canUpdateState = !isNativePr || existing.state === 'open';
                  const stateChanged = canUpdateState && existing.state !== exp.state;
                  const changed =
                    existing.title !== exp.title ||
                    normalizeBodyForCompare(existing.body) !== normalizeBodyForCompare(exp.body) ||
                    !sameLabelSet(existingLabels, exp.labels) ||
                    existingMilestone !== exp.milestone ||
                    stateChanged;
                  if (changed) {
                    prsToUpdateOnSync.push({
                      targetNum: existing.number,
                      origNum: record.pullRequest.number,
                      payload: {
                        title: exp.title,
                        body: exp.body,
                        labels: exp.labels,
                        milestone: exp.milestone,
                        ...(stateChanged ? { state: exp.state } : {}),
                      },
                    });
                  }
                }
                return false;
              }
              return true;
            });

            if (syncExisting) {
              for (const [origNum, entry] of alreadyRestoredMap.entries()) {
                if (entry.kind === 'pr' && !backedPrNums.has(origNum)) {
                  const alreadyMarked =
                    entry.existing.state === 'closed' && entry.existing.title.startsWith(REMOVED_TITLE_PREFIX);
                  if (!alreadyMarked) {
                    prsToRemoveOnSync.push({ targetNum: entry.existing.number, origNum, existing: entry.existing });
                  }
                }
              }
            }

            skippedPrsCount = allPrs.length - activePrs.length;
            if (skippedPrsCount > 0 || prsToRemoveOnSync.length > 0) {
              const details: string[] = [`${activePrs.length.toLocaleString('en-US')} new`];
              if (prsToUpdateOnSync.length > 0) details.push(`${prsToUpdateOnSync.length} to update`);
              if (prsToRemoveOnSync.length > 0) details.push(`${prsToRemoveOnSync.length} removed`);
              log(
                `Resuming pull requests: matched ${skippedPrsCount.toLocaleString('en-US')}/${allPrs.length.toLocaleString('en-US')} existing (${details.join(', ')}).`
              );
            }
          }
        }
      } catch (err) {
        if ((err as Error).name === 'AbortError') throw err;
        log(`Note: Could not check existing issues for resume (${(err as Error).message}).`);
      }
    }

    const createIssueAndScheduleFollowUp = async (
      record: IssueBackupRecord,
      scheduleFollowUp: (task: () => Promise<void>) => void
    ) => {
      const { issue, comments } = record;
      const header = formatAttributionHeader(
        'Issue',
        issue.number,
        issue.user?.login ?? 'ghost',
        issue.created_at
      );
      const rawBody = `${header}\n\n${issue.body?.trim() ? neutralizeMentions(issue.body) : '_No description provided._'}`;
      const labelNames = getLabelNames(issue.labels);
      const mappedMilestone = issue.milestone ? milestoneMap.get(issue.milestone.number) : undefined;

      let finalBody = rawBody;
      let commentsToPost: string[] = [];

      if (inlineComments) {
        const blocks = comments.map((c) => formatCommentBlock(c));
        const built = buildBodyWithInlinedComments(
          rawBody,
          `Restored Comments (${comments.length})`,
          blocks
        );
        finalBody = built.body;
        commentsToPost = built.overflowComments;
      } else {
        commentsToPost = comments.map((c) => formatCommentBlock(c));
      }

      const createdIssue = await client.postJson<GitHubIssue>(
        `/repos/${parsedTarget.owner}/${parsedTarget.repo}/issues`,
        {
          title: normalizeTitle(issue.title, `Restored Issue #${issue.number}`),
          body: finalBody,
          ...(labelNames.length > 0 ? { labels: labelNames } : {}),
          ...(mappedMilestone !== undefined ? { milestone: mappedMilestone } : {}),
        }
      );

      numberMap[issue.number] = createdIssue.number;
      stats.issuesRestored += 1;
      if (inlineComments) {
        stats.issueCommentsRestored += comments.length;
      }

      if (commentsToPost.length > 0 || issue.state === 'closed') {
        scheduleFollowUp(async () => {
          for (const commentText of commentsToPost) {
            throwIfAborted(signal);
            await client.postJson(
              `/repos/${parsedTarget.owner}/${parsedTarget.repo}/issues/${createdIssue.number}/comments`,
              { body: commentText }
            );
            if (!inlineComments) {
              stats.issueCommentsRestored += 1;
            }
          }

          if (issue.state === 'closed') {
            const safeReason = validStateReason(issue.state_reason);
            await client.patchJson(
              `/repos/${parsedTarget.owner}/${parsedTarget.repo}/issues/${createdIssue.number}`,
              {
                state: 'closed',
                ...(safeReason ? { state_reason: safeReason } : {}),
              }
            );
          }
        });
      }
    };

    // Stage 6: Issues
    if (
      (options.restoreIssues && (allIssues.length > 0 || issuesToRemoveOnSync.length > 0)) ||
      issuesToCloseOnResume.length > 0
    ) {
      throwIfAborted(signal);
      const issueFollowUpPool = new AsyncWorkerPool(concurrency, signal);
      for (const item of issuesToCloseOnResume) {
        issueFollowUpPool.enqueue(async () => {
          await client.patchJson(`/repos/${parsedTarget.owner}/${parsedTarget.repo}/issues/${item.targetNum}`, {
            state: 'closed',
            ...(item.stateReason ? { state_reason: item.stateReason } : {}),
          });
        });
      }

      if (issuesToUpdateOnSync.length > 0 || issuesToRemoveOnSync.length > 0) {
        progress({
          stage: 'issues',
          message: `Syncing ${issuesToUpdateOnSync.length} updated & ${issuesToRemoveOnSync.length} removed issues...`,
          percent: 45,
        });
        await runWithConcurrency(issuesToUpdateOnSync, concurrency, signal, async (upd) => {
          await client.patchJson(
            `/repos/${parsedTarget.owner}/${parsedTarget.repo}/issues/${upd.targetNum}`,
            upd.payload
          );
          stats.issuesUpdated += 1;
        });
        await runWithConcurrency(issuesToRemoveOnSync, concurrency, signal, async (rem) => {
          const newTitle = normalizeTitle(
            rem.existing.title.startsWith(REMOVED_TITLE_PREFIX)
              ? rem.existing.title
              : `${REMOVED_TITLE_PREFIX}${rem.existing.title}`,
            `${REMOVED_TITLE_PREFIX}Issue #${rem.origNum}`
          );
          const oldBody = rem.existing.body ?? '';
          const newBody = oldBody.startsWith(REMOVED_BODY_NOTICE) ? oldBody : `${REMOVED_BODY_NOTICE}${oldBody}`;
          await client.patchJson(`/repos/${parsedTarget.owner}/${parsedTarget.repo}/issues/${rem.targetNum}`, {
            title: newTitle,
            body: newBody,
            state: 'closed',
            state_reason: 'not_planned',
          });
          stats.issuesRemoved += 1;
        });
        log(`Synced issues: updated ${stats.issuesUpdated}, marked removed ${stats.issuesRemoved}.`);
      }

      if (
        activeIssues.length === 0 &&
        issuesToCloseOnResume.length === 0 &&
        issuesToUpdateOnSync.length === 0 &&
        issuesToRemoveOnSync.length === 0
      ) {
        progress({
          stage: 'issues',
          message: `All ${allIssues.length.toLocaleString('en-US')} issues already restored — skipping...`,
          current: allIssues.length,
          total: allIssues.length,
          percent: 66,
        });
      } else if (activeIssues.length === 0) {
        if (issuesToCloseOnResume.length > 0) {
          await issueFollowUpPool.drain();
        }
      } else if (preserveNumberOrder) {
        for (let idx = 0; idx < activeIssues.length; idx++) {
          throwIfAborted(signal);
          const record = activeIssues[idx];
          const overallCurrent = skippedIssuesCount + idx + 1;
          const pct = 44 + Math.round((overallCurrent / Math.max(allIssues.length, 1)) * 20);
          const counts =
            skippedIssuesCount > 0
              ? `${overallCurrent.toLocaleString('en-US')}/${allIssues.length.toLocaleString('en-US')} total • ${(idx + 1).toLocaleString('en-US')}/${activeIssues.length.toLocaleString('en-US')} this run`
              : `${(idx + 1).toLocaleString('en-US')}/${allIssues.length.toLocaleString('en-US')}`;
          progress({
            stage: 'issues',
            message: `Creating issue #${record.issue.number} (${counts})...`,
            current: overallCurrent,
            total: allIssues.length,
            percent: pct,
          });
          await createIssueAndScheduleFollowUp(record, (task) => issueFollowUpPool.enqueue(task));
        }

        progress({
          stage: 'issues',
          message: 'Finalizing open issue tasks (closing, commenting)...',
          percent: 66,
        });
        await issueFollowUpPool.drain();
      } else {
        let processedIssues = 0;
        await runWithConcurrency(activeIssues, concurrency, signal, async (record) => {
          const inlineFollowUps: Array<() => Promise<void>> = [];
          await createIssueAndScheduleFollowUp(record, (task) => inlineFollowUps.push(task));
          for (const task of inlineFollowUps) {
            await task();
          }

          processedIssues += 1;
          const overallCurrent = skippedIssuesCount + processedIssues;
          const pct = 44 + Math.round((overallCurrent / Math.max(allIssues.length, 1)) * 22);
          const message =
            skippedIssuesCount > 0
              ? `Restored ${overallCurrent.toLocaleString('en-US')}/${allIssues.length.toLocaleString('en-US')} issues total (${processedIssues.toLocaleString('en-US')}/${activeIssues.length.toLocaleString('en-US')} this run, parallel)...`
              : `Restored ${processedIssues.toLocaleString('en-US')}/${allIssues.length.toLocaleString('en-US')} issues (parallel)...`;
          progress({
            stage: 'issues',
            message,
            current: overallCurrent,
            total: allIssues.length,
            percent: pct,
          });
        });

        if (issuesToCloseOnResume.length > 0) {
          await issueFollowUpPool.drain();
        }
      }
    }

    // Stage 7: Pull Requests setup
    const prPlans = new Map<number, PreparedPrPlan>();
    let restoredPrLabelPromise: Promise<void> | null = existingLabelNames.has('restored-pr')
      ? Promise.resolve()
      : null;

    const ensureRestoredPrLabel = () => {
      if (!restoredPrLabelPromise) {
        restoredPrLabelPromise = client
          .postJson(`/repos/${parsedTarget.owner}/${parsedTarget.repo}/labels`, {
            name: 'restored-pr',
            color: '8957e5',
            description: 'Pull request restored as an archive issue',
          })
          .then(() => {
            existingLabelNames.add('restored-pr');
          })
          .catch(() => undefined);
      }
      return restoredPrLabelPromise;
    };

    const createPrAndScheduleFollowUp = async (
      record: PullRequestBackupRecord,
      scheduleFollowUp: (task: () => Promise<void>) => void
    ) => {
      const pr = record.pullRequest;
      const plan = prPlans.get(pr.number) ?? { isOpenPr: pr.state === 'open' && !pr.merged_at, mode: 'fallback' };
      const isOpenPr = plan.isOpenPr;

      const reviewDigest = formatReviewSummaryComment(record);
      const allPrCommentBlocks: string[] = [
        ...(reviewDigest ? [reviewDigest] : []),
        ...record.comments.map((c) => formatCommentBlock(c)),
      ];

      let createdPr: GitHubPullRequest | null = null;
      let commentsToPost: string[] = [];

      if (plan.mode === 'open-pr' || plan.mode === 'closed-pr') {
        const basePrBody = formatPrBody(record);
        let finalPrBody = basePrBody;
        if (inlineComments) {
          const built = buildBodyWithInlinedComments(
            basePrBody,
            `Restored Reviews & Comments (${record.reviews.length + record.reviewComments.length + record.comments.length})`,
            allPrCommentBlocks
          );
          finalPrBody = built.body;
          commentsToPost = built.overflowComments;
        } else {
          commentsToPost = allPrCommentBlocks;
        }

        try {
          createdPr = await client.postJson<GitHubPullRequest>(
            `/repos/${parsedTarget.owner}/${parsedTarget.repo}/pulls`,
            {
              title: normalizeTitle(pr.title, `Restored PR #${pr.number}`),
              body: finalPrBody,
              base: plan.baseRef,
              head: plan.headRef,
              ...(plan.mode === 'open-pr' ? { draft: Boolean(plan.draft) } : {}),
            }
          );
        } catch (err) {
          if ((err as Error).name === 'AbortError') throw err;
          log(
            `Warning: Could not create PR #${pr.number} natively (${(err as Error).message}); falling back to archive issue.`
          );
        }
      }

      if (createdPr) {
        const prTargetNum = createdPr.number;
        numberMap[pr.number] = prTargetNum;
        stats.pullRequestsRestored += 1;
        if (inlineComments) {
          stats.prCommentsRestored += allPrCommentBlocks.length;
        }

        const labelNames = getLabelNames(pr.labels);
        const mappedMilestone = pr.milestone ? milestoneMap.get(pr.milestone.number) : undefined;
        const needsFollowUp =
          labelNames.length > 0 || mappedMilestone !== undefined || commentsToPost.length > 0 || !isOpenPr;

        if (needsFollowUp) {
          scheduleFollowUp(async () => {
            if (labelNames.length > 0 || mappedMilestone !== undefined) {
              await client.patchJson(`/repos/${parsedTarget.owner}/${parsedTarget.repo}/issues/${prTargetNum}`, {
                ...(labelNames.length > 0 ? { labels: labelNames } : {}),
                ...(mappedMilestone !== undefined ? { milestone: mappedMilestone } : {}),
              });
            }

            for (const commentText of commentsToPost) {
              throwIfAborted(signal);
              await client.postJson(
                `/repos/${parsedTarget.owner}/${parsedTarget.repo}/issues/${prTargetNum}/comments`,
                { body: commentText }
              );
              if (!inlineComments) {
                stats.prCommentsRestored += 1;
              }
            }

            if (!isOpenPr) {
              if (pr.merged_at) {
                try {
                  await client.putJson(`/repos/${parsedTarget.owner}/${parsedTarget.repo}/pulls/${prTargetNum}/merge`, {
                    commit_title: `Restored PR #${pr.number}: ${pr.title}`,
                  });
                } catch (err) {
                  if ((err as Error).name === 'AbortError') throw err;
                  warnings.push(
                    `PR #${pr.number} (restored as #${prTargetNum}) could not be auto-merged and was closed instead: ${(err as Error).message}`
                  );
                  await client.patchJson(`/repos/${parsedTarget.owner}/${parsedTarget.repo}/pulls/${prTargetNum}`, {
                    state: 'closed',
                  });
                }
              } else {
                await client.patchJson(`/repos/${parsedTarget.owner}/${parsedTarget.repo}/pulls/${prTargetNum}`, {
                  state: 'closed',
                });
              }
            }
          });
        }
        return;
      }

      // Fallback: Archive as Issue
      await ensureRestoredPrLabel();
      const labelNames = Array.from(new Set([...getLabelNames(pr.labels), 'restored-pr']));
      const mappedMilestone = pr.milestone ? milestoneMap.get(pr.milestone.number) : undefined;
      const baseFallbackBody = formatPrFallbackIssueBody(record, true);
      const commentBlocks = record.comments.map((c) => formatCommentBlock(c));

      let finalFallbackBody = baseFallbackBody;
      let fallbackCommentsToPost: string[] = [];
      if (inlineComments) {
        const built = buildBodyWithInlinedComments(
          baseFallbackBody,
          `Restored Conversation Comments (${record.comments.length})`,
          commentBlocks
        );
        finalFallbackBody = built.body;
        fallbackCommentsToPost = built.overflowComments;
      } else {
        fallbackCommentsToPost = commentBlocks;
      }

      const createdFallback = await client.postJson<GitHubIssue>(
        `/repos/${parsedTarget.owner}/${parsedTarget.repo}/issues`,
        {
          title: normalizeTitle(`[PR #${pr.number}] ${pr.title}`, `Restored PR #${pr.number}`),
          body: finalFallbackBody,
          labels: labelNames,
          ...(mappedMilestone !== undefined ? { milestone: mappedMilestone } : {}),
        }
      );

      numberMap[pr.number] = createdFallback.number;
      stats.pullRequestsFallbackAsIssues += 1;
      if (inlineComments) {
        stats.prCommentsRestored += record.comments.length;
      }
      warnings.push(
        `PR #${pr.number} could not be recreated as a native PR and was archived as Issue #${createdFallback.number}.`
      );

      if (fallbackCommentsToPost.length > 0 || !isOpenPr) {
        scheduleFollowUp(async () => {
          for (const commentText of fallbackCommentsToPost) {
            throwIfAborted(signal);
            await client.postJson(
              `/repos/${parsedTarget.owner}/${parsedTarget.repo}/issues/${createdFallback.number}/comments`,
              { body: commentText }
            );
            if (!inlineComments) {
              stats.prCommentsRestored += 1;
            }
          }

          if (!isOpenPr) {
            await client.patchJson(
              `/repos/${parsedTarget.owner}/${parsedTarget.repo}/issues/${createdFallback.number}`,
              { state: 'closed' }
            );
          }
        });
      }
    };

    if (options.restorePullRequests && (allPrs.length > 0 || prsToRemoveOnSync.length > 0)) {
      throwIfAborted(signal);
      if (prsToUpdateOnSync.length > 0 || prsToRemoveOnSync.length > 0) {
        progress({
          stage: 'pull-requests',
          message: `Syncing ${prsToUpdateOnSync.length} updated & ${prsToRemoveOnSync.length} removed PRs...`,
          percent: 67,
        });
        await runWithConcurrency(prsToUpdateOnSync, concurrency, signal, async (upd) => {
          await client.patchJson(
            `/repos/${parsedTarget.owner}/${parsedTarget.repo}/issues/${upd.targetNum}`,
            upd.payload
          );
          stats.pullRequestsUpdated += 1;
        });
        await runWithConcurrency(prsToRemoveOnSync, concurrency, signal, async (rem) => {
          const newTitle = normalizeTitle(
            rem.existing.title.startsWith(REMOVED_TITLE_PREFIX)
              ? rem.existing.title
              : `${REMOVED_TITLE_PREFIX}${rem.existing.title}`,
            `${REMOVED_TITLE_PREFIX}PR #${rem.origNum}`
          );
          const oldBody = rem.existing.body ?? '';
          const newBody = oldBody.startsWith(REMOVED_BODY_NOTICE) ? oldBody : `${REMOVED_BODY_NOTICE}${oldBody}`;
          await client.patchJson(`/repos/${parsedTarget.owner}/${parsedTarget.repo}/issues/${rem.targetNum}`, {
            title: newTitle,
            body: newBody,
            state: 'closed',
          });
          stats.pullRequestsRemoved += 1;
        });
        log(`Synced pull requests: updated ${stats.pullRequestsUpdated}, marked removed ${stats.pullRequestsRemoved}.`);
      }

      if (activePrs.length === 0 && prsToUpdateOnSync.length === 0 && prsToRemoveOnSync.length === 0) {
        progress({
          stage: 'pull-requests',
          message: `All ${allPrs.length.toLocaleString('en-US')} pull requests already restored — skipping...`,
          current: allPrs.length,
          total: allPrs.length,
          percent: 88,
        });
      } else if (activePrs.length > 0) {
        const refSpecToTempBranch = new Map<string, string>();
        const allPrRefSpecs: string[] = [];

        const pullHeadShaMap = new Map<number, string>();
        if (bareDir) {
          progress({ stage: 'pull-requests', message: 'Preparing PR commit refs...', percent: 67 });
          const pullRefs = await listRefsInBareRepo(bareDir, 'refs/pull', signal);
          for (const r of pullRefs) {
            const m = r.ref.match(/^refs\/pull\/(\d+)\/head$/);
            if (m) {
              pullHeadShaMap.set(Number.parseInt(m[1], 10), r.sha);
            }
          }
        }

        const resolvePrHeadSha = async (pr: GitHubPullRequest): Promise<string | null> => {
          if (!bareDir) return null;
          if (pr.head?.sha && (await commitExistsInBareRepo(bareDir, pr.head.sha, signal))) {
            return pr.head.sha;
          }
          const pullSha = pullHeadShaMap.get(pr.number);
          if (pullSha && (await commitExistsInBareRepo(bareDir, pullSha, signal))) {
            return pullSha;
          }
          return null;
        };

        await runWithConcurrency(activePrs, 8, signal, async (record) => {
          const pr = record.pullRequest;
          const isOpenPr = pr.state === 'open' && !pr.merged_at;
          const headSha = await resolvePrHeadSha(pr);

          if (isOpenPr && bareDir && headSha && pushedBranchNames.has(pr.base.ref)) {
            const diffCommits = await countCommitsBetween(bareDir, `refs/heads/${pr.base.ref}`, headSha, signal);
            if (diffCommits > 0) {
              let headBranch = pr.head.ref;
              if (!headBranch || branchShaMap.get(headBranch) !== headSha) {
                headBranch = `restore/pr-${pr.number}-head`;
                allPrRefSpecs.push(`${headSha}:refs/heads/${headBranch}`);
                // Never delete open PR head branch
              }
              prPlans.set(pr.number, {
                isOpenPr: true,
                mode: 'open-pr',
                baseRef: pr.base.ref,
                headRef: headBranch,
                draft: Boolean(pr.draft),
              });
              return;
            }
          }

          if (!isOpenPr && options.restoreClosedPrsAsRealPrs && bareDir && headSha && pr.base?.sha) {
            const baseExists = await commitExistsInBareRepo(bareDir, pr.base.sha, signal);
            if (baseExists) {
              const diffCommits = await countCommitsBetween(bareDir, pr.base.sha, headSha, signal);
              if (diffCommits > 0) {
                const tempBase = `restore/pr-${pr.number}-base`;
                const tempHead = `restore/pr-${pr.number}-head`;
                const baseSpec = `${pr.base.sha}:refs/heads/${tempBase}`;
                const headSpec = `${headSha}:refs/heads/${tempHead}`;
                allPrRefSpecs.push(baseSpec, headSpec);
                refSpecToTempBranch.set(baseSpec, tempBase);
                refSpecToTempBranch.set(headSpec, tempHead);
                prPlans.set(pr.number, {
                  isOpenPr: false,
                  mode: 'closed-pr',
                  baseRef: tempBase,
                  headRef: tempHead,
                });
                return;
              }
            }
          }

          prPlans.set(pr.number, { isOpenPr, mode: 'fallback' });
        });

        if (bareDir && allPrRefSpecs.length > 0) {
          progress({
            stage: 'pull-requests',
            message: `Pushing ${allPrRefSpecs.length} PR branch refs in batch...`,
            percent: 69,
          });
          const batchSize = 50;
          for (let i = 0; i < allPrRefSpecs.length; i += batchSize) {
            const batch = allPrRefSpecs.slice(i, i + batchSize);
            await pushRefSpec(bareDir, gitRemoteUrl, batch, {
              token,
              force: true,
              onLog: log,
              signal,
            });
            for (const spec of batch) {
              const tempName = refSpecToTempBranch.get(spec);
              if (tempName) {
                pushedTempBranches.push(tempName);
              }
            }
          }
          log(`Batch-pushed ${allPrRefSpecs.length} PR branch refs.`);
        }

        const prFollowUpPool = new AsyncWorkerPool(concurrency, signal);

        if (preserveNumberOrder) {
          for (let idx = 0; idx < activePrs.length; idx++) {
            throwIfAborted(signal);
            const record = activePrs[idx];
            const overallCurrent = skippedPrsCount + idx + 1;
            const pct = 70 + Math.round((overallCurrent / Math.max(allPrs.length, 1)) * 16);
            const counts =
              skippedPrsCount > 0
                ? `${overallCurrent.toLocaleString('en-US')}/${allPrs.length.toLocaleString('en-US')} total • ${(idx + 1).toLocaleString('en-US')}/${activePrs.length.toLocaleString('en-US')} this run`
                : `${(idx + 1).toLocaleString('en-US')}/${allPrs.length.toLocaleString('en-US')}`;
            progress({
              stage: 'pull-requests',
              message: `Creating PR #${record.pullRequest.number} (${counts})...`,
              current: overallCurrent,
              total: allPrs.length,
              percent: pct,
            });
            await createPrAndScheduleFollowUp(record, (task) => prFollowUpPool.enqueue(task));
          }

          progress({
            stage: 'pull-requests',
            message: 'Finalizing open PR tasks (commenting, merging, closing)...',
            percent: 88,
          });
          await prFollowUpPool.drain();
        } else {
          let processedPrs = 0;
          await runWithConcurrency(activePrs, concurrency, signal, async (record) => {
            const inlineFollowUps: Array<() => Promise<void>> = [];
            await createPrAndScheduleFollowUp(record, (task) => inlineFollowUps.push(task));
            for (const task of inlineFollowUps) {
              await task();
            }

            processedPrs += 1;
            const overallCurrent = skippedPrsCount + processedPrs;
            const pct = 70 + Math.round((overallCurrent / Math.max(allPrs.length, 1)) * 18);
            const message =
              skippedPrsCount > 0
                ? `Restored ${overallCurrent.toLocaleString('en-US')}/${allPrs.length.toLocaleString('en-US')} PRs total (${processedPrs.toLocaleString('en-US')}/${activePrs.length.toLocaleString('en-US')} this run, parallel)...`
                : `Restored ${processedPrs.toLocaleString('en-US')}/${allPrs.length.toLocaleString('en-US')} PRs (parallel)...`;
            progress({
              stage: 'pull-requests',
              message,
              current: overallCurrent,
              total: allPrs.length,
              percent: pct,
            });
          });
        }
      }
    }

    // 7. Cleanup temporary restore branches for closed/merged PRs (runs strictly after followUpPool.drain())
    if (pushedTempBranches.length > 0 && bareDir) {
      throwIfAborted(signal);
      progress({
        stage: 'cleanup',
        message: `Cleaning up ${pushedTempBranches.length} temporary PR branches...`,
        percent: 90,
      });
      stats.tempBranchesCleaned = await deleteRemoteBranches(bareDir, gitRemoteUrl, pushedTempBranches, {
        token,
        onLog: log,
        signal,
      });
      cleanupCompleted = true;
      log(`Cleaned up ${stats.tempBranchesCleaned} temporary branches.`);
    }

    // 8. Releases & binary assets
    if (options.restoreReleases) {
      const releasesPath = path.join(backupDir, 'releases', 'releases.json');
      const releases = (await readJsonOptional<GitHubRelease[]>(releasesPath)) ?? [];
      if (releases.length > 0 || (syncExisting && !createdRepo)) {
        throwIfAborted(signal);
        progress({ stage: 'releases', message: `Restoring ${releases.length} releases...`, percent: 94 });
        const ordered = [...releases].sort((a, b) => a.created_at.localeCompare(b.created_at));

        const existingReleasesByTag = new Map<string, GitHubRelease & { upload_url?: string }>();
        if (!createdRepo) {
          try {
            const existingReleases = await client.getPaginated<GitHubRelease & { upload_url?: string }>(
              `/repos/${parsedTarget.owner}/${parsedTarget.repo}/releases`
            );
            for (const er of existingReleases) {
              if (er.tag_name) existingReleasesByTag.set(er.tag_name, er);
            }
          } catch (err) {
            if ((err as Error).name === 'AbortError') throw err;
          }
        }

        for (const rel of ordered) {
          throwIfAborted(signal);
          const existingRel = existingReleasesByTag.get(rel.tag_name);
          if (existingRel) {
            if (!syncExisting) {
              log(`Skipping existing release "${rel.tag_name}".`);
              continue;
            }
            try {
              const targetName = rel.name ?? rel.tag_name;
              const sameMeta =
                (existingRel.name ?? existingRel.tag_name) === targetName &&
                normalizeBodyForCompare(existingRel.body) === normalizeBodyForCompare(rel.body) &&
                Boolean(existingRel.draft) === Boolean(rel.draft) &&
                Boolean(existingRel.prerelease) === Boolean(rel.prerelease);
              if (!sameMeta) {
                await client.patchJson(`/repos/${parsedTarget.owner}/${parsedTarget.repo}/releases/${existingRel.id}`, {
                  tag_name: rel.tag_name,
                  target_commitish: rel.target_commitish,
                  name: targetName,
                  body: rel.body ?? '',
                  draft: Boolean(rel.draft),
                  prerelease: Boolean(rel.prerelease),
                });
                stats.releasesUpdated += 1;
              }

              const existingAssets = existingRel.assets ?? [];
              const existingAssetByName = new Map(existingAssets.map((a) => [a.name, a]));
              const backedAssetNames = new Set((rel.assets ?? []).map((a) => a.name));

              for (const oldAsset of existingAssets) {
                if (!backedAssetNames.has(oldAsset.name)) {
                  await client.deleteRequest(
                    `/repos/${parsedTarget.owner}/${parsedTarget.repo}/releases/assets/${oldAsset.id}`
                  );
                }
              }

              if (existingRel.upload_url) {
                for (const asset of rel.assets ?? []) {
                  if (!asset.localPath || existingAssetByName.has(asset.name)) continue;
                  const assetFile = path.join(backupDir, 'releases', asset.localPath);
                  if (!(await fileExists(assetFile))) continue;
                  await client.uploadBinary(existingRel.upload_url, assetFile, asset.name, asset.content_type);
                  stats.releaseAssetsUploaded += 1;
                }
              }
            } catch (err) {
              if ((err as Error).name === 'AbortError') throw err;
              const msg = `Release "${rel.tag_name}" sync warning: ${(err as Error).message}`;
              warnings.push(msg);
              log(`Warning: ${msg}`);
            }
            continue;
          }
          try {
            const createdRel = await client.postJson<GitHubRelease & { upload_url?: string }>(
              `/repos/${parsedTarget.owner}/${parsedTarget.repo}/releases`,
              {
                tag_name: rel.tag_name,
                target_commitish: rel.target_commitish,
                name: rel.name ?? rel.tag_name,
                body: rel.body ?? undefined,
                draft: Boolean(rel.draft),
                prerelease: Boolean(rel.prerelease),
              }
            );
            stats.releasesRestored += 1;

            if (createdRel.upload_url) {
              for (const asset of rel.assets ?? []) {
                if (!asset.localPath) continue;
                const assetFile = path.join(backupDir, 'releases', asset.localPath);
                if (!(await fileExists(assetFile))) continue;
                try {
                  await client.uploadBinary(createdRel.upload_url, assetFile, asset.name, asset.content_type);
                  stats.releaseAssetsUploaded += 1;
                } catch (err) {
                  if ((err as Error).name === 'AbortError') throw err;
                  const msg = `Failed to upload asset ${asset.name} for ${rel.tag_name}: ${(err as Error).message}`;
                  warnings.push(msg);
                  log(`Warning: ${msg}`);
                }
              }
            }
          } catch (err) {
            if ((err as Error).name === 'AbortError') throw err;
            const msg = `Release "${rel.tag_name}" skipped: ${(err as Error).message}`;
            warnings.push(msg);
            log(`Warning: ${msg}`);
          }
        }

        if (syncExisting && !createdRepo) {
          const backedTags = new Set(releases.map((r) => r.tag_name));
          for (const [tag, existingRel] of existingReleasesByTag.entries()) {
            throwIfAborted(signal);
            if (!backedTags.has(tag)) {
              try {
                await client.deleteRequest(
                  `/repos/${parsedTarget.owner}/${parsedTarget.repo}/releases/${existingRel.id}`
                );
                stats.releasesRemoved += 1;
              } catch (err) {
                if ((err as Error).name === 'AbortError') throw err;
                const msg = `Could not delete obsolete release "${tag}": ${(err as Error).message}`;
                warnings.push(msg);
                log(`Warning: ${msg}`);
              }
            }
          }
        }
      }
    }

    const report: RestoreReport = {
      backupId: manifest.backupId,
      sourceRepo: manifest.repo.fullName,
      targetRepo: targetRepoObj.full_name || parsedTarget.fullName,
      targetHtmlUrl: targetRepoObj.html_url || `https://github.com/${parsedTarget.fullName}`,
      createdRepo,
      startedAt: startedAtDate.toISOString(),
      completedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAtMs,
      stats,
      numberMap,
      warnings,
    };

    progress({
      stage: 'completed',
      message: `Restore complete! Target repo: ${report.targetHtmlUrl}`,
      percent: 100,
    });

    return report;
  } finally {
    if (!cleanupCompleted && pushedTempBranches.length > 0 && bareDir) {
      await deleteRemoteBranches(bareDir, gitRemoteUrl, pushedTempBranches, {
        token: options.token?.trim(),
        onLog: log,
      }).catch(() => undefined);
    }
    if (tempBundleBareDir) {
      await removeDirForce(tempBundleBareDir).catch(() => undefined);
    }
  }
}
