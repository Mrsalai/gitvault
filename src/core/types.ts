export interface BackupOptions {
  repo: string;
  token?: string;
  outputDir: string;
  includeGitMirror: boolean;
  includeBundle: boolean;
  includeFilesSnapshot: boolean;
  includeIssues: boolean;
  includePullRequests: boolean;
  includePrDiffs: boolean;
  includeReleases: boolean;
  includeReleaseAssets: boolean;
  includeWiki: boolean;
  generateMarkdown: boolean;
  createZip: boolean;
  apiBaseUrl?: string;
  gitBaseUrl?: string;
}

export type BackupStage =
  | 'initializing'
  | 'metadata'
  | 'git-mirror'
  | 'git-bundle'
  | 'files-snapshot'
  | 'wiki'
  | 'issues'
  | 'pull-requests'
  | 'releases'
  | 'markdown'
  | 'zip'
  | 'completed';

export interface RateLimitInfo {
  limit: number;
  remaining: number;
  reset: number;
  used: number;
}

export interface BackupProgressEvent {
  stage: BackupStage;
  message: string;
  current?: number;
  total?: number;
  percent?: number;
  rateLimit?: RateLimitInfo;
}

export interface GitHubUser {
  login: string;
  id?: number;
  avatar_url?: string;
  html_url?: string;
  type?: string;
}

export interface GitHubLabel {
  id?: number;
  name: string;
  color: string;
  description?: string | null;
}

export interface GitHubMilestone {
  id?: number;
  number: number;
  title: string;
  description?: string | null;
  state: 'open' | 'closed' | string;
  open_issues?: number;
  closed_issues?: number;
  created_at?: string;
  updated_at?: string;
  due_on?: string | null;
  closed_at?: string | null;
}

export interface GitHubBranch {
  name: string;
  protected?: boolean;
  commit: {
    sha: string;
    url?: string;
  };
}

export interface GitHubTag {
  name: string;
  commit: {
    sha: string;
    url?: string;
  };
  zipball_url?: string;
  tarball_url?: string;
}

export interface GitHubContributor {
  login: string;
  id?: number;
  contributions: number;
  avatar_url?: string;
  html_url?: string;
  type?: string;
}

export interface GitHubRepo {
  id?: number;
  name: string;
  full_name: string;
  private: boolean;
  owner: GitHubUser;
  html_url: string;
  description: string | null;
  fork?: boolean;
  created_at?: string;
  updated_at?: string;
  pushed_at?: string;
  homepage?: string | null;
  size?: number;
  stargazers_count?: number;
  watchers_count?: number;
  forks_count?: number;
  open_issues_count?: number;
  language?: string | null;
  topics?: string[];
  has_issues?: boolean;
  has_wiki?: boolean;
  default_branch: string;
  license?: {
    key?: string;
    name?: string;
    spdx_id?: string | null;
  } | null;
}

export interface GitHubComment {
  id: number;
  html_url?: string;
  issue_url?: string;
  user: GitHubUser | null;
  created_at: string;
  updated_at: string;
  author_association?: string;
  body: string | null;
}

export interface GitHubIssue {
  id: number;
  number: number;
  title: string;
  state: 'open' | 'closed' | string;
  state_reason?: string | null;
  html_url?: string;
  user: GitHubUser | null;
  labels: Array<GitHubLabel | string>;
  assignees?: GitHubUser[];
  milestone?: GitHubMilestone | null;
  comments: number;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  closed_by?: GitHubUser | null;
  body: string | null;
  pull_request?: unknown;
}

export interface GitHubPrBranchRef {
  label: string;
  ref: string;
  sha: string;
  user?: GitHubUser | null;
  repo?: {
    full_name?: string;
    html_url?: string;
  } | null;
}

export interface GitHubPullRequest {
  id: number;
  number: number;
  title: string;
  state: 'open' | 'closed' | string;
  draft?: boolean;
  html_url?: string;
  user: GitHubUser | null;
  labels: GitHubLabel[];
  assignees?: GitHubUser[];
  requested_reviewers?: GitHubUser[];
  milestone?: GitHubMilestone | null;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  merged_at: string | null;
  merged?: boolean;
  merge_commit_sha?: string | null;
  merged_by?: GitHubUser | null;
  head: GitHubPrBranchRef;
  base: GitHubPrBranchRef;
  body: string | null;
  comments?: number;
  review_comments?: number;
  commits?: number;
  additions?: number;
  deletions?: number;
  changed_files?: number;
}

export interface GitHubReview {
  id: number;
  user: GitHubUser | null;
  body: string | null;
  state: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED' | 'PENDING' | string;
  submitted_at?: string;
  commit_id?: string;
  html_url?: string;
}

export interface GitHubReviewComment {
  id: number;
  pull_request_url?: string;
  pull_request_review_id?: number | null;
  diff_hunk?: string;
  path: string;
  position?: number | null;
  original_position?: number | null;
  line?: number | null;
  original_line?: number | null;
  side?: string;
  commit_id?: string;
  user: GitHubUser | null;
  body: string | null;
  created_at: string;
  updated_at: string;
  html_url?: string;
  in_reply_to_id?: number;
}

export interface GitHubPrFile {
  sha?: string;
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
  previous_filename?: string;
}

export interface GitHubPrCommit {
  sha: string;
  html_url?: string;
  commit: {
    message: string;
    author?: {
      name?: string;
      email?: string;
      date?: string;
    };
    committer?: {
      name?: string;
      email?: string;
      date?: string;
    };
  };
  author?: GitHubUser | null;
}

export interface GitHubReleaseAsset {
  id: number;
  name: string;
  label?: string | null;
  content_type?: string;
  size: number;
  download_count?: number;
  browser_download_url: string;
  localPath?: string;
}

export interface GitHubRelease {
  id: number;
  tag_name: string;
  target_commitish?: string;
  name: string | null;
  body: string | null;
  draft: boolean;
  prerelease: boolean;
  created_at: string;
  published_at: string | null;
  html_url?: string;
  author?: GitHubUser | null;
  assets: GitHubReleaseAsset[];
}

export interface IssueBackupRecord {
  issue: GitHubIssue;
  comments: GitHubComment[];
}

export interface PullRequestBackupRecord {
  pullRequest: GitHubPullRequest;
  comments: GitHubComment[];
  reviews: GitHubReview[];
  reviewComments: GitHubReviewComment[];
  files: GitHubPrFile[];
  commits: GitHubPrCommit[];
  diffFile?: string;
  patchFile?: string;
  diffNote?: string;
}

export interface IssueSummary {
  number: number;
  title: string;
  state: string;
  author: string;
  labels: Array<{ name: string; color: string }>;
  commentsCount: number;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  file: string;
}

export interface PullRequestSummary {
  number: number;
  title: string;
  state: string;
  merged: boolean;
  draft: boolean;
  author: string;
  baseRef: string;
  headRef: string;
  labels: Array<{ name: string; color: string }>;
  commentsCount: number;
  reviewsCount: number;
  reviewCommentsCount: number;
  changedFiles: number;
  additions: number;
  deletions: number;
  createdAt: string;
  updatedAt: string;
  mergedAt: string | null;
  closedAt: string | null;
  file: string;
  diffFile?: string;
  patchFile?: string;
}

export interface BackupManifest {
  version: string;
  backupId: string;
  createdAt: string;
  completedAt: string;
  durationMs: number;
  repo: {
    owner: string;
    name: string;
    fullName: string;
    htmlUrl: string;
    defaultBranch: string;
    description: string | null;
    isPrivate: boolean;
  };
  options: Omit<BackupOptions, 'token' | 'apiBaseUrl' | 'gitBaseUrl'>;
  stats: {
    branches: number;
    tags: number;
    labels: number;
    milestones: number;
    contributors: number;
    issues: number;
    issueComments: number;
    pullRequests: number;
    prComments: number;
    prReviews: number;
    prReviewComments: number;
    releases: number;
    filesCount: number;
    totalBytes: number;
  };
  artifacts: {
    gitMirror: boolean;
    gitBundle: boolean;
    filesSnapshot: boolean;
    wikiMirror: boolean;
    markdown: boolean;
    zipFile?: string;
  };
  warnings: string[];
}

export type RestoreVisibility = 'same' | 'private' | 'public';

export interface RestoreOptions {
  backupDir: string;
  targetRepo: string;
  token: string;
  createIfMissing: boolean;
  visibility: RestoreVisibility;
  restoreGit: boolean;
  forcePush: boolean;
  restoreRepoSettings: boolean;
  restoreLabels: boolean;
  restoreMilestones: boolean;
  restoreIssues: boolean;
  restorePullRequests: boolean;
  restoreClosedPrsAsRealPrs: boolean;
  restoreReleases: boolean;
  restoreWiki: boolean;
  concurrency?: number;
  inlineComments?: boolean;
  preserveNumberOrder?: boolean;
  syncExisting?: boolean;
  writeDelayMs?: number;
  apiBaseUrl?: string;
  gitBaseUrl?: string;
}

export type RestoreStage =
  | 'validating'
  | 'repository'
  | 'git-push'
  | 'wiki'
  | 'labels-milestones'
  | 'issues'
  | 'pull-requests'
  | 'cleanup'
  | 'releases'
  | 'completed';

export interface RestoreProgressEvent {
  stage: RestoreStage;
  message: string;
  waitMessage?: string | null;
  current?: number;
  total?: number;
  percent?: number;
  rateLimit?: RateLimitInfo;
}

export interface RestoreReport {
  backupId: string;
  sourceRepo: string;
  targetRepo: string;
  targetHtmlUrl: string;
  createdRepo: boolean;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  stats: {
    branchesPushed: number;
    tagsPushed: number;
    labelsRestored: number;
    labelsRemoved?: number;
    milestonesRestored: number;
    milestonesUpdated?: number;
    milestonesRemoved?: number;
    issuesRestored: number;
    issuesUpdated?: number;
    issuesRemoved?: number;
    issueCommentsRestored: number;
    pullRequestsRestored: number;
    pullRequestsUpdated?: number;
    pullRequestsRemoved?: number;
    pullRequestsFallbackAsIssues: number;
    prCommentsRestored: number;
    releasesRestored: number;
    releasesUpdated?: number;
    releasesRemoved?: number;
    releaseAssetsUploaded: number;
    tempBranchesCleaned: number;
  };
  numberMap: Record<number, number>;
  warnings: string[];
}

export interface SecondaryRateLimitSnapshot {
  postsLastMinute: number;
  postsPerMinuteLimit: number;
  postsLastHour: number;
  postsPerHourLimit: number;
  pointsLastMinute: number;
  pointsPerMinuteLimit: number;
  nextMinuteResetAt: number | null;
  nextHourResetAt: number | null;
  hourlyBlockedUntil: number | null;
}

export interface SecondaryRateHistory {
  postTimestamps: number[];
  mutationTimestamps: number[];
  hourWindowStart?: number | null;
  postsInHourWindow?: number;
  hourlyBlockedUntil?: number | null;
}
