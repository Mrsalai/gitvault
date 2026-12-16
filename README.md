## This project was made by antigravity for the sole puprose of backing up repos fully for the "newly released game"(manual testing was done, check my kalinka repo(its just vodka), below is the ai generated readme.

# GitVault — Full GitHub Repository Backup & Restore

GitVault is a local TypeScript / Node.js web app and CLI tool that creates complete, portable offline backups of GitHub repositories—and can restore an entire repository (code, branches, tags, settings, issues, pull requests, and releases) back to GitHub—including:

- **Full Git Mirror (`repo.git/`)** — every branch, tag, and commit in history
- **Portable Git Bundle (`repo.bundle`)** — single-file git archive for one-command restore
- **Browsable Files Snapshot (`files/`)** — clean working-tree checkout of the default branch
- **ALL Bug Reports (`issues/`)** — open and closed issues, labels, milestones, assignees, and all comments (with pull requests cleanly filtered out)
- **ALL Merge Requests (`pull-requests/`)** — open, closed, and merged PRs with formal reviews, inline code review comments, conversation comments, commits, changed files, and raw `.diff` / `.patch` files
- **Metadata (`metadata/`)** — repository settings, branches, tags, labels, milestones, and contributors
- **Human-Readable Markdown (`markdown/` + `README.md`)** — offline browsable tables and per-issue / per-PR documents
- **Optional ZIP Export (`<backupId>.zip`)**, **Releases & Binary Assets**, and **Repository Wiki (`wiki.git/`)**

---

## Requirements

- **Node.js** 20+ (tested on Node 24)
- **Git** installed and available on `PATH`

---

## Installation

```bash
npm install
npm run build
```

---

## Usage

### 1. Local Web UI + Offline Archive Inspector

Start the local web server:

```bash
npm run dev
# or after build:
npm start
```

Open **http://localhost:3456** in your browser. From the UI you can:
- Start a backup for any public or private GitHub repository (`owner/repo` or URL)
- Watch live stage progress, logs, and live GitHub primary (`5,000/hr`) + secondary (`80/min` & `500/hr`) rate-limit indicators
- Browse saved backups offline: inspect files, search/filter bug reports, and read merge requests with reviews, inline code comments, and colored unified diffs
- Download or import portable `.zip` archives
- **Restore to GitHub** in separate **Issues** and **Pull Requests** stages with auto-resume deduplication, comment inlining, `@mention` neutralization, and automatic rate-limit pause/recovery (probing `/rate_limit` to detect hourly write limits)

### 2. CLI (`gh-backup`)

Run via `npm run cli -- ...` (dev) or `node dist/cli.js ...` (built):

```bash
# Back up a public repository
npm run cli -- backup octocat/Hello-World

# Back up a private repository (or raise API rate limit to 5,000 req/hr)
npm run cli -- backup owner/private-repo --token YOUR_GITHUB_TOKEN

# Include releases, release binary assets, and wiki
npm run cli -- backup owner/repo --releases --release-assets --wiki -o ./my-backups

# Launch the web UI on a custom port
npm run cli -- serve --port 4000 --out ./my-backups

# List saved backups
npm run cli -- list --out ./backups

# Restore an entire backup (by backup ID, folder path, or .zip) into a GitHub repo
npm run cli -- restore owner__repo__2026-01-01_00-00-00 your-user/restored-repo --token YOUR_GITHUB_TOKEN

# Fast parallel restore options (4+ workers, inline comments, optional full parallel creation)
npm run cli -- restore owner__repo__2026-01-01_00-00-00 your-user/restored-repo --concurrency 6 --parallel-create
```

You can also use the **Restore to GitHub** tab in the web UI (`http://localhost:3456`) to select any saved backup or import a `.zip` archive and restore branches, tags, commits, settings, labels, milestones, issues, pull requests, and releases.

You can also pass the token via environment variable `GITHUB_TOKEN` or `GH_TOKEN`.

---

## GitHub Personal Access Token (PAT)

- **GitHub Token Setup:** Generate a token in [GitHub Token Settings](https://github.com/settings/tokens).
- **Unauthenticated:** 60 API requests/hour (public repositories only; small repos work fine, larger repos with many PRs/issues will hit the limit).
- **With a PAT:** 5,000 API requests/hour + private repository access.
  - Classic PAT scope: `repo` (or `public_repo` for public backups).
  - Fine-grained PAT permissions: **Contents**, **Issues**, **Pull requests**, **Metadata**, and **Administration** (Read for backup; Read & Write for restore).
- **Security & Credentials:**
  - Tokens entered in the Web UI are saved locally only in the gitignored `backups/.gitvault-config.json` file (alongside cached rate-limit counters) so they persist across restarts without ever entering backup archives, manifests, or git remotes.
  - GitVault passes tokens to `git` exclusively via transient `http.extraHeader` env/command config (never embedded in remote URLs) and never writes tokens to `manifest.json` or log files.
  - `.gitignore` excludes `backups/`, `.env`, and `**/.gitvault-config.json` so local credentials and backup data are never committed to Git.

---

## Backup Directory Layout

```text
backups/<owner>__<repo>__<YYYY-MM-DD_HH-mm-ss>/
├── manifest.json              # Backup metadata, counts, warnings
├── README.md                  # Human-readable overview & restore commands
├── repo.git/                  # Full bare git mirror (all branches, tags, commits)
├── repo.bundle                # Single-file portable git bundle
├── files/                     # Browsable working-tree files snapshot
├── metadata/
│   ├── repository.json
│   ├── branches.json
│   ├── tags.json
│   ├── labels.json
│   ├── milestones.json
│   └── contributors.json
├── issues/
│   ├── index.json
│   └── issue-0001.json
├── pull-requests/
│   ├── index.json
│   ├── pr-0002.json
│   ├── pr-0002.diff
│   └── pr-0002.patch
└── markdown/
    ├── ISSUES.md
    ├── PULL_REQUESTS.md
    ├── issues/
    └── pull-requests/
```

---

## Restoring a Repository from Backup

Using the single-file bundle:

```bash
git clone path/to/repo.bundle restored-repo
```

Or using the bare mirror directory:

```bash
git clone path/to/repo.git restored-repo
```

---

## Running Tests

```bash
npm run typecheck
npm run build
npm test
```
