import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { ensureDir, fileExists, removeDirForce, resolveSafeChildPath, sanitizeFilename } from './fsUtils.js';
import type { BackupManifest } from './types.js';

function assertSafeZipEntryName(entryName: string): string {
  const normalized = entryName.replace(/\\/g, '/');
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new Error(`Unsafe ZIP entry path rejected: "${entryName}"`);
  }
  const segments = normalized.split('/').filter(Boolean);
  if (segments.some((seg) => seg === '..')) {
    throw new Error(`Zip Slip path traversal rejected: "${entryName}"`);
  }
  return segments.join('/');
}

async function locateManifestRoot(extractDir: string): Promise<string> {
  if (await fileExists(path.join(extractDir, 'manifest.json'))) {
    return extractDir;
  }

  const entries = await fs.readdir(extractDir, { withFileTypes: true });
  const subdirs = entries.filter((e) => e.isDirectory());
  for (const dir of subdirs) {
    const candidate = path.join(extractDir, dir.name);
    if (await fileExists(path.join(candidate, 'manifest.json'))) {
      return candidate;
    }
  }

  throw new Error('ZIP archive does not contain a valid GitVault manifest.json file.');
}

/**
 * Safely extracts a GitVault backup .zip buffer into targetOutputDir without
 * allowing Zip Slip path traversal or overwriting existing archives.
 */
export async function importZipArchive(
  zipBuffer: Buffer,
  targetOutputDir: string
): Promise<{ backupId: string; backupDir: string }> {
  const outputRoot = path.resolve(targetOutputDir);
  await ensureDir(outputRoot);

  const tempExtractDir = path.join(outputRoot, `.tmp-import-${randomUUID()}`);
  await ensureDir(tempExtractDir);

  try {
    const zip = new AdmZip(zipBuffer);
    const entries = zip.getEntries();
    if (entries.length === 0) {
      throw new Error('Uploaded ZIP file is empty.');
    }

    for (const entry of entries) {
      const safeRel = assertSafeZipEntryName(entry.entryName);
      if (!safeRel) continue;
      const destPath = resolveSafeChildPath(tempExtractDir, safeRel);

      if (entry.isDirectory) {
        await ensureDir(destPath);
      } else {
        await ensureDir(path.dirname(destPath));
        await fs.writeFile(destPath, entry.getData());
      }
    }

    const archiveSourceDir = await locateManifestRoot(tempExtractDir);
    const manifestRaw = await fs.readFile(path.join(archiveSourceDir, 'manifest.json'), 'utf8');
    const manifest = JSON.parse(manifestRaw) as Partial<BackupManifest>;

    const baseId = sanitizeFilename(manifest.backupId || path.basename(archiveSourceDir) || 'imported-backup', 120);
    let finalId = baseId;
    let finalDir = path.join(outputRoot, finalId);

    if (await fileExists(finalDir)) {
      const suffix = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      finalId = `${baseId}-imported-${suffix}`;
      finalDir = path.join(outputRoot, finalId);
    }

    await fs.rename(archiveSourceDir, finalDir);
    return { backupId: finalId, backupDir: finalDir };
  } finally {
    await removeDirForce(tempExtractDir);
  }
}
