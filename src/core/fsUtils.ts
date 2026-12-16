import fs from 'node:fs/promises';
import path from 'node:path';

export async function ensureDir(dirPath: string): Promise<void> {
  await fs.mkdir(dirPath, { recursive: true });
}

export async function writeJson(filePath: string, data: unknown): Promise<void> {
  await ensureDir(path.dirname(filePath));
  await fs.writeFile(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

export function sanitizeFilename(name: string, maxLen = 60): string {
  const cleaned = (name ?? '')
    .replace(/[\x00-\x1f<>:"/\\|?*]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.\s-]+$/g, '');

  const truncated = cleaned.slice(0, maxLen).replace(/[.\s-]+$/g, '');
  return truncated || 'item';
}

export function padNumber(n: number, width = 4): string {
  return String(Math.max(0, Math.trunc(n))).padStart(width, '0');
}

export async function getDirectoryStats(dirPath: string): Promise<{ files: number; bytes: number }> {
  let files = 0;
  let bytes = 0;

  async function walk(current: string): Promise<void> {
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        const stat = await fs.stat(fullPath);
        files += 1;
        bytes += stat.size;
      }
    }
  }

  await walk(dirPath);
  return { files, bytes };
}

async function clearReadOnlyRecursive(targetPath: string): Promise<void> {
  try {
    const stat = await fs.lstat(targetPath);
    if (stat.isSymbolicLink()) {
      return;
    }
    if (stat.isDirectory()) {
      await fs.chmod(targetPath, 0o777).catch(() => undefined);
      const entries = await fs.readdir(targetPath);
      for (const entry of entries) {
        await clearReadOnlyRecursive(path.join(targetPath, entry));
      }
    } else {
      await fs.chmod(targetPath, 0o666).catch(() => undefined);
    }
  } catch {
    // Ignore missing/inaccessible entries during cleanup
  }
}

/**
 * Windows-safe recursive removal that clears read-only flags on git packfiles
 * before deleting to avoid EPERM errors.
 */
export async function removeDirForce(dirPath: string): Promise<void> {
  try {
    await fs.access(dirPath);
  } catch {
    return;
  }

  await clearReadOnlyRecursive(dirPath);
  await fs.rm(dirPath, {
    recursive: true,
    force: true,
    maxRetries: 3,
    retryDelay: 100,
  });
}

/**
 * Resolves a relative path inside rootDir and throws if it escapes rootDir.
 */
export function resolveSafeChildPath(rootDir: string, relativePath: string): string {
  const resolvedRoot = path.resolve(rootDir);
  const normalizedRel = (relativePath ?? '').replace(/^[/\\]+/, '');
  const candidate = path.resolve(resolvedRoot, normalizedRel);

  const relative = path.relative(resolvedRoot, candidate);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Path traversal rejected: "${relativePath}"`);
  }
  return candidate;
}

export async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}
