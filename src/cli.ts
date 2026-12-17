#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Command } from 'commander';
import { runBackup } from './core/backupEngine.js';
import { removeDirForce } from './core/fsUtils.js';
import { runRestore } from './core/restoreEngine.js';
import type { BackupOptions, RestoreOptions, RestoreVisibility } from './core/types.js';
import { importZipArchive } from './core/zipExtractor.js';
import { BackupManager } from './server/backupManager.js';
import { startServer } from './server/index.js';
import { loadSavedToken } from './server/tokenStore.js';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

const program = new Command();

program
  .name('gh-backup')
  .description('GitVault — Full local backup of GitHub repositories (git mirror, files, issues, pull requests, diffs, Markdown, ZIP)')
  .version('1.0.0');

program
  .command('backup')
  .description('Back up a GitHub repository locally')
  .argument('<repo>', 'GitHub repository ("owner/repo" or URL)')
  .option('-t, --token <token>', 'GitHub Personal Access Token (or set GITHUB_TOKEN env var)')
  .option('-o, --out <dir>', 'Output directory for backups', './backups')
  .option('--no-mirror', 'Skip bare git mirror (only if --no-bundle and --no-files too)')
  .option('--no-bundle', 'Skip creating portable repo.bundle')
  .option('--no-files', 'Skip extracting browsable files snapshot')
  .option('--no-issues', 'Skip backing up issues / bug reports')
  .option('--no-prs', 'Skip backing up pull requests / merge requests')
  .option('--no-pr-diffs', 'Skip downloading raw .diff and .patch files for PRs')
  .option('--no-markdown', 'Skip generating human-readable Markdown archive')
  .option('--no-zip', 'Skip packaging a .zip archive')
  .option('--releases', 'Include GitHub releases metadata', false)
  .option('--release-assets', 'Download release binary assets (implies --releases)', false)
  .option('--wiki', 'Attempt to mirror repository wiki', false)
  .action(async (repo: string, opts: Record<string, unknown>) => {
    const abortController = new AbortController();
    const onSigInt = () => {
      console.error('\nCancelling backup...');
      abortController.abort();
    };
    process.on('SIGINT', onSigInt);

    const resolvedOutputDir = path.resolve(String(opts.out ?? './backups'));
    const token =
      (typeof opts.token === 'string' && opts.token.trim()) ||
      process.env.GITHUB_TOKEN ||
      process.env.GH_TOKEN ||
      (await loadSavedToken(resolvedOutputDir)) ||
      undefined;

    const includeReleases = Boolean(opts.releases) || Boolean(opts.releaseAssets);

    const backupOptions: BackupOptions = {
      repo,
      token,
      outputDir: resolvedOutputDir,
      includeGitMirror: Boolean(opts.mirror),
      includeBundle: Boolean(opts.bundle),
      includeFilesSnapshot: Boolean(opts.files),
      includeIssues: Boolean(opts.issues),
      includePullRequests: Boolean(opts.prs),
      includePrDiffs: Boolean(opts.prDiffs),
      includeReleases,
      includeReleaseAssets: Boolean(opts.releaseAssets),
      includeWiki: Boolean(opts.wiki),
      generateMarkdown: Boolean(opts.markdown),
      createZip: Boolean(opts.zip),
    };

    let lastStage = '';

    try {
      const manifest = await runBackup(backupOptions, {
        signal: abortController.signal,
        onProgress: (ev) => {
          if (ev.stage !== lastStage || ev.current !== undefined) {
            lastStage = ev.stage;
            const pct = ev.percent !== undefined ? `${ev.percent}%` : '';
            console.log(`[${ev.stage}] ${pct ? pct + ' ' : ''}${ev.message}`);
          }
        },
        onLog: (msg) => {
          if (msg.startsWith('Warning:')) {
            console.warn(`  ! ${msg}`);
          }
        },
      });

      console.log('\n=== Backup Summary ===');
      console.log(`Repository:    ${manifest.repo.fullName}`);
      console.log(`Backup ID:     ${manifest.backupId}`);
      console.log(`Location:      ${path.join(backupOptions.outputDir, manifest.backupId)}`);
      if (manifest.artifacts.zipFile) {
        console.log(`ZIP Archive:   ${path.join(backupOptions.outputDir, manifest.artifacts.zipFile)}`);
      }
      console.log(`Branches/Tags: ${manifest.stats.branches} branches, ${manifest.stats.tags} tags`);
      console.log(`Bug Reports:   ${manifest.stats.issues} issues (${manifest.stats.issueComments} comments)`);
      console.log(
        `Merge Reqs:    ${manifest.stats.pullRequests} PRs (${manifest.stats.prReviews} reviews, ${manifest.stats.prReviewComments} inline comments, ${manifest.stats.prComments} comments)`
      );
      console.log(`Archive Size:  ${formatBytes(manifest.stats.totalBytes)} (${manifest.stats.filesCount} files)`);
      console.log(`Duration:      ${(manifest.durationMs / 1000).toFixed(1)}s`);
      if (manifest.artifacts.gitBundle) {
        console.log(`\nRestore git repo: git clone "${path.join(backupOptions.outputDir, manifest.backupId, 'repo.bundle')}" ${manifest.repo.name}-restored`);
      }
      if (manifest.warnings.length > 0) {
        console.log(`\nWarnings (${manifest.warnings.length}):`);
        for (const w of manifest.warnings) {
          console.log(`  - ${w}`);
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`\nBackup failed: ${msg}`);
      process.exitCode = 1;
    } finally {
      process.off('SIGINT', onSigInt);
    }
  });

program
  .command('serve')
  .description('Launch the local GitVault web UI and API server')
  .option('-p, --port <port>', 'Port to listen on', '3456')
  .option('-o, --out <dir>', 'Default backups directory', './backups')
  .action(async (opts: { port: string; out: string }) => {
    const port = Number.parseInt(opts.port, 10);
    if (Number.isNaN(port) || port < 1 || port > 65535) {
      console.error(`Invalid port: ${opts.port}`);
      process.exit(1);
    }
    await startServer({ port, outputDir: path.resolve(opts.out) });
  });

program
  .command('list')
  .description('List saved local backups')
  .option('-o, --out <dir>', 'Backups directory to inspect', './backups')
  .action(async (opts: { out: string }) => {
    const manager = new BackupManager(path.resolve(opts.out));
    const archives = await manager.listArchives();
    if (archives.length === 0) {
      console.log(`No backups found in ${manager.getDefaultOutputDir()}`);
      return;
    }
    console.log(`Saved backups in ${manager.getDefaultOutputDir()}:\n`);
    for (const item of archives) {
      const m = item.manifest;
      console.log(`- ${item.id}`);
      console.log(
        `  Repo: ${m.repo.fullName} | Created: ${m.createdAt} | Issues: ${m.stats.issues} | PRs: ${m.stats.pullRequests} | Size: ${formatBytes(m.stats.totalBytes)}${item.hasZip ? ' (+ZIP)' : ''}`
      );
    }
  });

program
  .command('restore')
  .description('Restore a GitVault backup (backup ID, folder path, or .zip) into a GitHub repository')
  .argument('<backup>', 'Backup ID in --out, path to backup directory, or path to .zip archive')
  .argument('<targetRepo>', 'Target GitHub repository ("owner/repo" or URL)')
  .option('-t, --token <token>', 'GitHub Personal Access Token (or set GITHUB_TOKEN env var)')
  .option('-o, --out <dir>', 'Backups directory when resolving a backup ID', './backups')
  .option('--no-create', 'Do not create the target repository if it does not exist')
  .option('--visibility <mode>', 'Visibility when creating repo: same, private, or public', 'same')
  .option('--no-git', 'Skip pushing git branches, tags, and commit history')
  .option('--no-force-push', 'Do not force-push branches and tags')
  .option('--no-settings', 'Skip restoring repo description, homepage, and topics')
  .option('--no-labels', 'Skip restoring labels')
  .option('--no-milestones', 'Skip restoring milestones')
  .option('--no-issues', 'Skip restoring issues / bug reports')
  .option('--no-prs', 'Skip restoring pull requests / merge requests')
  .option('--no-real-closed-prs', 'Archive closed/merged PRs as issues instead of recreating real PRs')
  .option('--no-releases', 'Skip restoring releases and assets')
  .option('--no-wiki', 'Skip restoring wiki')
  .option('--concurrency <n>', 'Parallel worker count (1-10)', '4')
  .option('--no-inline-comments', 'Post each comment as a separate API request instead of inlining into the body')
  .option('--parallel-create', 'Create issues and PRs across parallel workers (does not preserve exact #number order)', false)
  .option('--sync', 'Update changed items and prune/close removed branches, tags, labels, milestones, issues, PRs, and releases', false)
  .option('--delay-ms <ms>', 'Delay in ms between POST API calls', '750')
  .action(async (backupArg: string, targetRepo: string, opts: Record<string, unknown>) => {
    const abortController = new AbortController();
    const onSigInt = () => {
      console.error('\nCancelling restore...');
      abortController.abort();
    };
    process.on('SIGINT', onSigInt);

    const resolvedOutDir = path.resolve(String(opts.out ?? './backups'));
    const token =
      (typeof opts.token === 'string' && opts.token.trim()) ||
      process.env.GITHUB_TOKEN ||
      process.env.GH_TOKEN ||
      (await loadSavedToken(resolvedOutDir)) ||
      '';

    if (!token) {
      console.error('Error: A GitHub Personal Access Token (--token or GITHUB_TOKEN) is required to restore.');
      process.exitCode = 1;
      process.off('SIGINT', onSigInt);
      return;
    }

    let tempZipExtractRoot: string | null = null;

    try {
      let backupDir: string;
      const candidatePath = path.resolve(backupArg);
      if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile() && candidatePath.toLowerCase().endsWith('.zip')) {
        tempZipExtractRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gitvault-cli-restore-'));
        const zipBuf = await fs.promises.readFile(candidatePath);
        const imported = await importZipArchive(zipBuf, tempZipExtractRoot);
        backupDir = imported.backupDir;
        console.log(`Extracted ZIP backup "${imported.backupId}" for restore.`);
      } else if (fs.existsSync(path.join(candidatePath, 'manifest.json'))) {
        backupDir = candidatePath;
      } else {
        const manager = new BackupManager(path.resolve(String(opts.out ?? './backups')));
        backupDir = manager.resolveArchiveDir(backupArg);
      }

      const rawVis = String(opts.visibility ?? 'same');
      const visibility: RestoreVisibility =
        rawVis === 'private' || rawVis === 'public' ? rawVis : 'same';
      const delayMs = Number.parseInt(String(opts.delayMs ?? '750'), 10);
      const concurrency = Number.parseInt(String(opts.concurrency ?? '4'), 10);

      const restoreOptions: RestoreOptions = {
        backupDir,
        targetRepo,
        token,
        createIfMissing: Boolean(opts.create),
        visibility,
        restoreGit: Boolean(opts.git),
        forcePush: Boolean(opts.forcePush),
        restoreRepoSettings: Boolean(opts.settings),
        restoreLabels: Boolean(opts.labels),
        restoreMilestones: Boolean(opts.milestones),
        restoreIssues: Boolean(opts.issues),
        restorePullRequests: Boolean(opts.prs),
        restoreClosedPrsAsRealPrs: Boolean(opts.realClosedPrs),
        restoreReleases: Boolean(opts.releases),
        restoreWiki: Boolean(opts.wiki),
        concurrency: Number.isNaN(concurrency) ? 4 : concurrency,
        inlineComments: Boolean(opts.inlineComments),
        preserveNumberOrder: !Boolean(opts.parallelCreate),
        syncExisting: Boolean(opts.sync),
        writeDelayMs: Number.isNaN(delayMs) ? 750 : delayMs,
      };

      let lastStage = '';
      const report = await runRestore(restoreOptions, {
        signal: abortController.signal,
        onProgress: (ev) => {
          if (ev.stage !== lastStage || ev.current !== undefined) {
            lastStage = ev.stage;
            const pct = ev.percent !== undefined ? `${ev.percent}% ` : '';
            console.log(`[${ev.stage}] ${pct}${ev.message}`);
          }
        },
        onLog: (msg) => {
          if (msg.startsWith('Warning:')) {
            console.warn(`  ! ${msg}`);
          }
        },
      });

      console.log('\n=== Restore Summary ===');
      console.log(`Source Repo:   ${report.sourceRepo}`);
      console.log(`Target Repo:   ${report.targetRepo} (${report.targetHtmlUrl})`);
      console.log(`Branches/Tags: ${report.stats.branchesPushed} branches, ${report.stats.tagsPushed} tags`);
      console.log(`Labels/Miles.: ${report.stats.labelsRestored} labels, ${report.stats.milestonesRestored} milestones`);
      console.log(`Issues:        ${report.stats.issuesRestored} (${report.stats.issueCommentsRestored} comments)`);
      console.log(
        `Pull Requests: ${report.stats.pullRequestsRestored} native PRs, ${report.stats.pullRequestsFallbackAsIssues} archived as issues (${report.stats.prCommentsRestored} comments/reviews)`
      );
      console.log(`Releases:      ${report.stats.releasesRestored} (${report.stats.releaseAssetsUploaded} assets)`);
      console.log(`Duration:      ${(report.durationMs / 1000).toFixed(1)}s`);
      if (report.warnings.length > 0) {
        console.log(`\nWarnings (${report.warnings.length}):`);
        for (const w of report.warnings) {
          console.log(`  - ${w}`);
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`\nRestore failed: ${msg}`);
      process.exitCode = 1;
    } finally {
      process.off('SIGINT', onSigInt);
      if (tempZipExtractRoot) {
        await removeDirForce(tempZipExtractRoot).catch(() => undefined);
      }
    }
  });

program.parseAsync(process.argv).catch((err) => {
  console.error(err);
  process.exit(1);
});
