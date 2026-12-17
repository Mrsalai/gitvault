import { spawn } from 'node:child_process';
import path from 'node:path';
import { ensureDir, removeDirForce } from './fsUtils.js';

export interface GitRunOptions {
  token?: string;
  onLog?: (msg: string) => void;
  signal?: AbortSignal;
}

interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

function buildGitEnv(remoteUrl: string | undefined, token?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
  };

  if (token && remoteUrl && /^https:\/\//i.test(remoteUrl)) {
    const basic = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64');
    env.GIT_CONFIG_COUNT = '1';
    env.GIT_CONFIG_KEY_0 = 'http.extraHeader';
    env.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${basic}`;
  }

  return env;
}

async function runGit(
  args: string[],
  opts: { cwd?: string; remoteUrlForAuth?: string; token?: string; onLog?: (msg: string) => void; signal?: AbortSignal } = {}
): Promise<GitResult> {
  if (opts.signal?.aborted) {
    throw new DOMException('The operation was aborted.', 'AbortError');
  }

  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-c', 'core.longpaths=true', ...args], {
      cwd: opts.cwd,
      env: buildGitEnv(opts.remoteUrlForAuth, opts.token),
      shell: false,
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let aborted = false;

    const onAbort = () => {
      aborted = true;
      child.kill();
    };

    opts.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });

    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      stderr += text;
      if (opts.onLog) {
        const lines = text.split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean);
        for (const line of lines) {
          opts.onLog(line);
        }
      }
    });

    child.on('error', (err) => {
      opts.signal?.removeEventListener('abort', onAbort);
      reject(err);
    });

    child.on('close', (code) => {
      opts.signal?.removeEventListener('abort', onAbort);
      if (aborted) {
        reject(new DOMException('The operation was aborted.', 'AbortError'));
        return;
      }
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

function sanitizeGitError(message: string, token?: string): string {
  if (!token) {
    return message;
  }
  return message.split(token).join('***');
}

export async function cloneMirror(
  remoteUrl: string,
  targetDir: string,
  opts: GitRunOptions = {}
): Promise<void> {
  await ensureDir(path.dirname(targetDir));
  const res = await runGit(['clone', '--mirror', '--progress', remoteUrl, targetDir], {
    remoteUrlForAuth: remoteUrl,
    token: opts.token,
    onLog: opts.onLog,
    signal: opts.signal,
  });

  if (res.code !== 0) {
    throw new Error(
      `git clone --mirror failed (exit ${res.code}): ${sanitizeGitError(res.stderr.trim() || res.stdout.trim(), opts.token)}`
    );
  }
}

export async function isBareRepoEmpty(bareDir: string, signal?: AbortSignal): Promise<boolean> {
  const res = await runGit(['-C', bareDir, 'rev-list', '--all', '--count'], { signal });
  if (res.code !== 0) {
    return true;
  }
  const count = Number.parseInt(res.stdout.trim(), 10);
  return Number.isNaN(count) || count === 0;
}

export async function createBundle(
  bareDir: string,
  bundlePath: string,
  opts: { signal?: AbortSignal } = {}
): Promise<{ created: boolean; reason?: string }> {
  if (await isBareRepoEmpty(bareDir, opts.signal)) {
    return { created: false, reason: 'Repository has no commits; skipped git bundle.' };
  }

  await ensureDir(path.dirname(bundlePath));
  const res = await runGit(['-C', bareDir, 'bundle', 'create', bundlePath, '--all'], {
    signal: opts.signal,
  });

  if (res.code !== 0) {
    throw new Error(`git bundle create failed (exit ${res.code}): ${res.stderr.trim()}`);
  }
  return { created: true };
}

async function branchExistsInBareRepo(bareDir: string, branchName: string, signal?: AbortSignal): Promise<boolean> {
  const res = await runGit(['-C', bareDir, 'show-ref', '--verify', '--quiet', `refs/heads/${branchName}`], {
    signal,
  });
  return res.code === 0;
}

export async function createFilesSnapshot(
  bareDir: string,
  filesDir: string,
  defaultBranch?: string,
  opts: { onLog?: (msg: string) => void; signal?: AbortSignal } = {}
): Promise<{ created: boolean; reason?: string }> {
  if (await isBareRepoEmpty(bareDir, opts.signal)) {
    return { created: false, reason: 'Repository has no commits; skipped files snapshot.' };
  }

  await ensureDir(path.dirname(filesDir));
  const args = ['clone', '--shared'];
  if (defaultBranch && (await branchExistsInBareRepo(bareDir, defaultBranch, opts.signal))) {
    args.push('--branch', defaultBranch);
  }
  args.push(bareDir, filesDir);

  const res = await runGit(args, { onLog: opts.onLog, signal: opts.signal });
  if (res.code !== 0) {
    throw new Error(`Failed to create files snapshot (exit ${res.code}): ${res.stderr.trim()}`);
  }

  await removeDirForce(path.join(filesDir, '.git'));
  return { created: true };
}

export async function cloneWikiMirror(
  wikiUrl: string,
  targetDir: string,
  opts: GitRunOptions = {}
): Promise<{ backedUp: boolean; reason?: string }> {
  await ensureDir(path.dirname(targetDir));
  const res = await runGit(['clone', '--mirror', wikiUrl, targetDir], {
    remoteUrlForAuth: wikiUrl,
    token: opts.token,
    onLog: opts.onLog,
    signal: opts.signal,
  });

  if (res.code !== 0) {
    await removeDirForce(targetDir);
    const lower = res.stderr.toLowerCase();
    if (
      res.code === 128 ||
      lower.includes('not found') ||
      lower.includes('does not exist') ||
      lower.includes('repository not found')
    ) {
      return { backedUp: false, reason: 'No wiki repository or wiki pages found.' };
    }
    return {
      backedUp: false,
      reason: `Wiki clone skipped: ${sanitizeGitError(res.stderr.trim(), opts.token)}`,
    };
  }

  if (await isBareRepoEmpty(targetDir, opts.signal)) {
    await removeDirForce(targetDir);
    return { backedUp: false, reason: 'Wiki repository is empty.' };
  }

  return { backedUp: true };
}

export async function cloneBareFromBundle(
  bundlePath: string,
  targetBareDir: string,
  opts: { onLog?: (msg: string) => void; signal?: AbortSignal } = {}
): Promise<void> {
  await ensureDir(path.dirname(targetBareDir));
  const res = await runGit(['clone', '--mirror', bundlePath, targetBareDir], {
    onLog: opts.onLog,
    signal: opts.signal,
  });
  if (res.code !== 0) {
    throw new Error(`git clone from bundle failed (exit ${res.code}): ${res.stderr.trim()}`);
  }
}

export async function listRefsInBareRepo(
  bareDir: string,
  prefix: string,
  signal?: AbortSignal
): Promise<Array<{ ref: string; sha: string }>> {
  const res = await runGit(
    ['-C', bareDir, 'for-each-ref', '--format=%(refname) %(objectname)', prefix],
    { signal }
  );
  if (res.code !== 0) {
    return [];
  }
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const spaceIdx = line.indexOf(' ');
      if (spaceIdx === -1) return null;
      return { ref: line.slice(0, spaceIdx), sha: line.slice(spaceIdx + 1).trim() };
    })
    .filter((entry): entry is { ref: string; sha: string } => entry !== null);
}

export async function commitExistsInBareRepo(
  bareDir: string,
  sha: string,
  signal?: AbortSignal
): Promise<boolean> {
  if (!sha || !/^[0-9a-f]{7,64}$/i.test(sha)) {
    return false;
  }
  const res = await runGit(['-C', bareDir, 'cat-file', '-e', `${sha}^{commit}`], { signal });
  return res.code === 0;
}

export async function countCommitsBetween(
  bareDir: string,
  base: string,
  head: string,
  signal?: AbortSignal
): Promise<number> {
  const res = await runGit(['-C', bareDir, 'rev-list', '--count', `${base}..${head}`], { signal });
  if (res.code !== 0) {
    return 0;
  }
  const count = Number.parseInt(res.stdout.trim(), 10);
  return Number.isNaN(count) ? 0 : count;
}

export async function pushRefSpec(
  bareDir: string,
  targetUrl: string,
  refSpecs: string | string[],
  opts: GitRunOptions & { force?: boolean; prune?: boolean } = {}
): Promise<void> {
  const specs = Array.isArray(refSpecs) ? refSpecs : [refSpecs];
  if (specs.length === 0) return;

  const args = ['-C', bareDir, 'push'];
  if (opts.force) {
    args.push('--force');
  }
  if (opts.prune) {
    args.push('--prune');
  }
  args.push(targetUrl, ...specs);

  const res = await runGit(args, {
    remoteUrlForAuth: targetUrl,
    token: opts.token,
    onLog: opts.onLog,
    signal: opts.signal,
  });

  if (res.code !== 0) {
    throw new Error(
      `git push failed (exit ${res.code}): ${sanitizeGitError(res.stderr.trim() || res.stdout.trim(), opts.token)}`
    );
  }
}

export async function pushBranchesAndTags(
  bareDir: string,
  targetUrl: string,
  opts: GitRunOptions & { force?: boolean; prune?: boolean } = {}
): Promise<{ branchesPushed: number; tagsPushed: number }> {
  const branches = await listRefsInBareRepo(bareDir, 'refs/heads', opts.signal);
  const tags = await listRefsInBareRepo(bareDir, 'refs/tags', opts.signal);

  const refSpecs: string[] = [];
  if (branches.length > 0) {
    refSpecs.push('refs/heads/*:refs/heads/*');
  }
  if (tags.length > 0) {
    refSpecs.push('refs/tags/*:refs/tags/*');
  }

  if (refSpecs.length > 0) {
    await pushRefSpec(bareDir, targetUrl, refSpecs, opts);
  }

  return {
    branchesPushed: branches.length,
    tagsPushed: tags.length,
  };
}

export async function deleteRemoteBranches(
  bareDir: string,
  targetUrl: string,
  branchNames: string[],
  opts: GitRunOptions = {}
): Promise<number> {
  const unique = Array.from(new Set(branchNames.filter(Boolean)));
  if (unique.length === 0) return 0;

  let deleted = 0;
  const chunkSize = 50;
  for (let i = 0; i < unique.length; i += chunkSize) {
    const chunk = unique.slice(i, i + chunkSize);
    const deleteSpecs = chunk.map((name) => `:refs/heads/${name}`);
    const res = await runGit(['-C', bareDir, 'push', targetUrl, ...deleteSpecs], {
      remoteUrlForAuth: targetUrl,
      token: opts.token,
      onLog: opts.onLog,
      signal: opts.signal,
    });
    if (res.code === 0) {
      deleted += chunk.length;
    } else {
      // Fall back to individual deletions so one missing ref does not block others
      for (const name of chunk) {
        const single = await runGit(['-C', bareDir, 'push', targetUrl, `:refs/heads/${name}`], {
          remoteUrlForAuth: targetUrl,
          token: opts.token,
          onLog: opts.onLog,
          signal: opts.signal,
        });
        if (single.code === 0) {
          deleted += 1;
        }
      }
    }
  }

  return deleted;
}
