import fs from 'node:fs';
import path from 'node:path';
import archiver from 'archiver';
import { ensureDir } from './fsUtils.js';

export interface ZipProgress {
  entriesProcessed: number;
  bytesProcessed: number;
}

export async function createZipArchive(
  sourceDir: string,
  zipPath: string,
  rootFolderName: string,
  onProgress?: (progress: ZipProgress) => void,
  signal?: AbortSignal
): Promise<{ zipPath: string; bytes: number }> {
  if (signal?.aborted) {
    throw new DOMException('The operation was aborted.', 'AbortError');
  }

  await ensureDir(path.dirname(zipPath));

  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(zipPath);
    const archive = archiver('zip', { zlib: { level: 6 } });
    let settled = false;

    const cleanupPartial = async () => {
      await fs.promises.rm(zipPath, { force: true }).catch(() => undefined);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      archive.abort();
      output.destroy();
      void cleanupPartial().finally(() => reject(err));
    };

    const onAbort = () => {
      fail(new DOMException('The operation was aborted.', 'AbortError'));
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    output.on('close', () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve({ zipPath, bytes: archive.pointer() });
    });

    output.on('error', (err) => fail(err));
    archive.on('error', (err) => fail(err));

    archive.on('progress', (data) => {
      onProgress?.({
        entriesProcessed: data.entries.processed,
        bytesProcessed: data.fs.processedBytes,
      });
    });

    archive.pipe(output);
    archive.directory(sourceDir, rootFolderName);
    void archive.finalize().catch((err) => fail(err instanceof Error ? err : new Error(String(err))));
  });
}
