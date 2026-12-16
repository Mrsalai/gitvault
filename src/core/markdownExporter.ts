import fs from 'node:fs/promises';
import path from 'node:path';
import { ensureDir, padNumber, sanitizeFilename } from './fsUtils.js';
import type {
  BackupManifest,
  GitHubLabel,
  IssueBackupRecord,
  PullRequestBackupRecord,
} from './types.js';

function escapeMdCell(text: string): string {
  return (text ?? '').replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
}

function formatLabelNames(labels: Array<GitHubLabel | string>): string {
  return labels
    .map((l) => (typeof l === 'string' ? l : l.name))
    .filter(Boolean)
    .join(', ');
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export async function generateMarkdownArchive(
  backupDir: string,
  manifest: BackupManifest,
  issues: IssueBackupRecord[],
  pullRequests: PullRequestBackupRecord[]
): Promise<void> {
  const mdDir = path.join(backupDir, 'markdown');
  const issuesMdDir = path.join(mdDir, 'issues');
  const prsMdDir = path.join(mdDir, 'pull-requests');

  await ensureDir(issuesMdDir);
  await ensureDir(prsMdDir);

  const issueLinks = new Map<number, string>();
  for (const record of issues) {
    const { issue, comments } = record;
    const filename = `${padNumber(issue.number)}-${sanitizeFilename(issue.title)}.md`;
    issueLinks.set(issue.number, `./issues/${filename}`);

    const labels = formatLabelNames(issue.labels);
    const assignees = (issue.assignees ?? []).map((a) => `@${a.login}`).join(', ');
    const lines: string[] = [
      `# #${issue.number}: ${issue.title}`,
      '',
      `- **State:** ${issue.state}${issue.state_reason ? ` (${issue.state_reason})` : ''}`,
      `- **Author:** @${issue.user?.login ?? 'ghost'}`,
      `- **Created:** ${issue.created_at}`,
      `- **Updated:** ${issue.updated_at}`,
      ...(issue.closed_at ? [`- **Closed:** ${issue.closed_at}`] : []),
      ...(labels ? [`- **Labels:** ${labels}`] : []),
      ...(assignees ? [`- **Assignees:** ${assignees}`] : []),
      ...(issue.milestone ? [`- **Milestone:** ${issue.milestone.title}`] : []),
      ...(issue.html_url ? [`- **Original URL:** ${issue.html_url}`] : []),
      '',
      '## Description',
      '',
      issue.body?.trim() ? issue.body : '_No description provided._',
      '',
      `## Comments (${comments.length})`,
      '',
    ];

    if (comments.length === 0) {
      lines.push('_No comments._', '');
    } else {
      for (const comment of comments) {
        lines.push(
          `### @${comment.user?.login ?? 'ghost'} — ${comment.created_at}`,
          '',
          comment.body?.trim() ? comment.body : '_Empty comment._',
          '',
          '---',
          ''
        );
      }
    }

    await fs.writeFile(path.join(issuesMdDir, filename), lines.join('\n'), 'utf8');
  }

  const prLinks = new Map<number, string>();
  for (const record of pullRequests) {
    const { pullRequest: pr, comments, reviews, reviewComments, files, commits, diffFile, patchFile, diffNote } = record;
    const filename = `${padNumber(pr.number)}-${sanitizeFilename(pr.title)}.md`;
    prLinks.set(pr.number, `./pull-requests/${filename}`);

    const status = pr.merged_at ? 'merged' : pr.state;
    const labels = formatLabelNames(pr.labels ?? []);
    const additions = pr.additions ?? files.reduce((s, f) => s + f.additions, 0);
    const deletions = pr.deletions ?? files.reduce((s, f) => s + f.deletions, 0);

    const lines: string[] = [
      `# PR #${pr.number}: ${pr.title}`,
      '',
      `- **Status:** ${status}${pr.draft ? ' (draft)' : ''}`,
      `- **Author:** @${pr.user?.login ?? 'ghost'}`,
      `- **Branches:** \`${pr.base.ref}\` <- \`${pr.head.label || pr.head.ref}\``,
      `- **Created:** ${pr.created_at}`,
      `- **Updated:** ${pr.updated_at}`,
      ...(pr.merged_at ? [`- **Merged:** ${pr.merged_at}`] : []),
      ...(pr.closed_at ? [`- **Closed:** ${pr.closed_at}`] : []),
      ...(labels ? [`- **Labels:** ${labels}`] : []),
      `- **Changes:** ${files.length} files (+${additions} / -${deletions}), ${commits.length} commits`,
      ...(diffFile ? [`- **Diff:** \`../../pull-requests/${diffFile}\``] : []),
      ...(patchFile ? [`- **Patch:** \`../../pull-requests/${patchFile}\``] : []),
      ...(diffNote ? [`- **Diff Note:** ${diffNote}`] : []),
      ...(pr.html_url ? [`- **Original URL:** ${pr.html_url}`] : []),
      '',
      '## Description',
      '',
      pr.body?.trim() ? pr.body : '_No description provided._',
      '',
      `## Changed Files (${files.length})`,
      '',
    ];

    if (files.length === 0) {
      lines.push('_No changed files recorded._', '');
    } else {
      lines.push('| File | Status | Changes |', '| --- | --- | --- |');
      for (const file of files) {
        lines.push(`| \`${escapeMdCell(file.filename)}\` | ${file.status} | +${file.additions} / -${file.deletions} |`);
      }
      lines.push('');
    }

    lines.push(`## Reviews (${reviews.length})`, '');
    if (reviews.length === 0) {
      lines.push('_No formal reviews._', '');
    } else {
      for (const review of reviews) {
        lines.push(
          `### @${review.user?.login ?? 'ghost'} — **${review.state}**${review.submitted_at ? ` (${review.submitted_at})` : ''}`,
          '',
          review.body?.trim() ? review.body : '_No review summary comment._',
          ''
        );
      }
    }

    lines.push(`## Inline Code Review Comments (${reviewComments.length})`, '');
    if (reviewComments.length === 0) {
      lines.push('_No inline review comments._', '');
    } else {
      for (const rc of reviewComments) {
        const loc = rc.line ?? rc.original_line ?? rc.position ?? '?';
        lines.push(
          `### @${rc.user?.login ?? 'ghost'} on \`${rc.path}\` (line ${loc}) — ${rc.created_at}`,
          '',
          ...(rc.diff_hunk ? ['```diff', rc.diff_hunk, '```', ''] : []),
          rc.body?.trim() ? rc.body : '_Empty comment._',
          '',
          '---',
          ''
        );
      }
    }

    lines.push(`## Conversation Comments (${comments.length})`, '');
    if (comments.length === 0) {
      lines.push('_No conversation comments._', '');
    } else {
      for (const comment of comments) {
        lines.push(
          `### @${comment.user?.login ?? 'ghost'} — ${comment.created_at}`,
          '',
          comment.body?.trim() ? comment.body : '_Empty comment._',
          '',
          '---',
          ''
        );
      }
    }

    await fs.writeFile(path.join(prsMdDir, filename), lines.join('\n'), 'utf8');
  }

  // Issues index
  const sortedIssues = [...issues].sort((a, b) => b.issue.number - a.issue.number);
  const issuesIndexLines = [
    `# Issues / Bug Reports — ${manifest.repo.fullName}`,
    '',
    `Total issues: **${issues.length}**`,
    '',
    '| # | State | Title | Author | Labels | Comments | Updated |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...sortedIssues.map(({ issue, comments }) => {
      const link = issueLinks.get(issue.number) ?? '#';
      const labels = escapeMdCell(formatLabelNames(issue.labels));
      return `| #${issue.number} | ${issue.state} | [${escapeMdCell(issue.title)}](${link}) | @${escapeMdCell(issue.user?.login ?? 'ghost')} | ${labels || '-'} | ${comments.length} | ${issue.updated_at} |`;
    }),
    '',
  ];
  await fs.writeFile(path.join(mdDir, 'ISSUES.md'), issuesIndexLines.join('\n'), 'utf8');

  // PRs index
  const sortedPrs = [...pullRequests].sort((a, b) => b.pullRequest.number - a.pullRequest.number);
  const prsIndexLines = [
    `# Pull Requests / Merge Requests — ${manifest.repo.fullName}`,
    '',
    `Total pull requests: **${pullRequests.length}**`,
    '',
    '| # | Status | Title | Author | Branches | Reviews | Comments | Diff |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...sortedPrs.map(({ pullRequest: pr, comments, reviews, diffFile }) => {
      const link = prLinks.get(pr.number) ?? '#';
      const status = pr.merged_at ? 'merged' : pr.state;
      const diffLink = diffFile ? `[diff](../pull-requests/${diffFile})` : '-';
      return `| #${pr.number} | ${status} | [${escapeMdCell(pr.title)}](${link}) | @${escapeMdCell(pr.user?.login ?? 'ghost')} | \`${escapeMdCell(pr.base.ref)}\` <- \`${escapeMdCell(pr.head.ref)}\` | ${reviews.length} | ${comments.length} | ${diffLink} |`;
    }),
    '',
  ];
  await fs.writeFile(path.join(mdDir, 'PULL_REQUESTS.md'), prsIndexLines.join('\n'), 'utf8');

  // Root README.md
  const rootReadme = [
    `# Backup Archive: ${manifest.repo.fullName}`,
    '',
    manifest.repo.description ? `> ${manifest.repo.description}\n` : '',
    `- **Backup ID:** \`${manifest.backupId}\``,
    `- **Created:** ${manifest.createdAt}`,
    `- **Default Branch:** \`${manifest.repo.defaultBranch}\``,
    `- **Source URL:** ${manifest.repo.htmlUrl}`,
    `- **Archive Size:** ${formatBytes(manifest.stats.totalBytes)} (${manifest.stats.filesCount} files)`,
    '',
    '## Contents',
    '',
    `- **Branches:** ${manifest.stats.branches}`,
    `- **Tags:** ${manifest.stats.tags}`,
    `- **Bug Reports (Issues):** ${manifest.stats.issues} (${manifest.stats.issueComments} comments) — [Browse Markdown](./markdown/ISSUES.md)`,
    `- **Merge Requests (Pull Requests):** ${manifest.stats.pullRequests} (${manifest.stats.prReviews} reviews, ${manifest.stats.prReviewComments} inline comments, ${manifest.stats.prComments} conversation comments) — [Browse Markdown](./markdown/PULL_REQUESTS.md)`,
    `- **Releases:** ${manifest.stats.releases}`,
    '',
    '## Restoring the Git Repository',
    '',
    'Restore from the portable single-file bundle (all branches, tags, and history):',
    '',
    '```bash',
    `git clone repo.bundle ${manifest.repo.name}-restored`,
    '```',
    '',
    'Or restore from the bare git mirror directory:',
    '',
    '```bash',
    `git clone repo.git ${manifest.repo.name}-restored`,
    '```',
    '',
    ...(manifest.warnings.length > 0
      ? ['## Warnings', '', ...manifest.warnings.map((w) => `- ${w}`), '']
      : []),
  ];

  await fs.writeFile(path.join(backupDir, 'README.md'), rootReadme.join('\n'), 'utf8');
}
