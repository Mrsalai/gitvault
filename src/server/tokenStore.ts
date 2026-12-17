import fs from 'node:fs/promises';
import path from 'node:path';
import { ensureDir } from '../core/fsUtils.js';
import type { RateLimitInfo, SecondaryRateHistory } from '../core/types.js';
import type { PublicRestoreJob } from './restoreManager.js';

export const TOKEN_FILE_NAME = '.gitvault-config.json';

interface TokenConfigFile {
  token?: string;
  rateLimit?: RateLimitInfo;
  secondaryHistory?: SecondaryRateHistory;
  lastRestoreJob?: PublicRestoreJob;
  updatedAt?: string;
}

let configWriteChain: Promise<void> = Promise.resolve();

function serializeConfigWrite<T>(fn: () => Promise<T>): Promise<T> {
  const next = configWriteChain.then(fn, fn);
  configWriteChain = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

export function getTokenFilePath(configDir: string): string {
  return path.join(path.resolve(configDir), TOKEN_FILE_NAME);
}

async function readConfigFile(configDir: string): Promise<TokenConfigFile> {
  const filePath = getTokenFilePath(configDir);
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw) as TokenConfigFile;
  } catch {
    return {};
  }
}

async function writeConfigFile(configDir: string, data: TokenConfigFile): Promise<string> {
  const filePath = getTokenFilePath(configDir);
  const hasToken = typeof data.token === 'string' && data.token.trim().length > 0;
  const hasRate = Boolean(data.rateLimit);
  const hasSecondary = Boolean(
    data.secondaryHistory &&
      (data.secondaryHistory.postTimestamps.length > 0 ||
        data.secondaryHistory.mutationTimestamps.length > 0 ||
        typeof data.secondaryHistory.hourWindowStart === 'number' ||
        (typeof data.secondaryHistory.postsInHourWindow === 'number' && data.secondaryHistory.postsInHourWindow > 0) ||
        typeof data.secondaryHistory.hourlyBlockedUntil === 'number')
  );
  const hasLastRestore = Boolean(data.lastRestoreJob);

  if (!hasToken && !hasRate && !hasSecondary && !hasLastRestore) {
    await fs.rm(filePath, { force: true });
    return filePath;
  }

  await ensureDir(path.dirname(filePath));
  const payload: TokenConfigFile = {
    ...(hasToken ? { token: data.token!.trim() } : {}),
    ...(hasRate ? { rateLimit: data.rateLimit } : {}),
    ...(hasSecondary ? { secondaryHistory: data.secondaryHistory } : {}),
    ...(hasLastRestore ? { lastRestoreJob: data.lastRestoreJob } : {}),
    updatedAt: new Date().toISOString(),
  };
  await fs.writeFile(filePath, JSON.stringify(payload, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
  return filePath;
}

export async function loadSavedToken(configDir: string): Promise<string | null> {
  const parsed = await readConfigFile(configDir);
  const trimmed = typeof parsed.token === 'string' ? parsed.token.trim() : '';
  return trimmed || null;
}

export async function saveToken(configDir: string, token: string): Promise<string> {
  return serializeConfigWrite(async () => {
    const existing = await readConfigFile(configDir);
    const trimmed = token.trim();
    if (!trimmed) {
      delete existing.token;
    } else {
      existing.token = trimmed;
    }
    return writeConfigFile(configDir, existing);
  });
}

export async function clearSavedToken(configDir: string): Promise<void> {
  await serializeConfigWrite(async () => {
    const existing = await readConfigFile(configDir);
    delete existing.token;
    await writeConfigFile(configDir, existing);
  });
}

export async function loadSavedRateLimit(configDir: string): Promise<RateLimitInfo | null> {
  const parsed = await readConfigFile(configDir);
  const rl = parsed.rateLimit;
  if (
    rl &&
    typeof rl.limit === 'number' &&
    typeof rl.remaining === 'number' &&
    typeof rl.reset === 'number'
  ) {
    return rl;
  }
  return null;
}

export async function saveRateLimit(configDir: string, info: RateLimitInfo): Promise<void> {
  await serializeConfigWrite(async () => {
    const existing = await readConfigFile(configDir);
    existing.rateLimit = info;
    await writeConfigFile(configDir, existing);
  });
}

export async function loadSecondaryHistory(configDir: string): Promise<SecondaryRateHistory> {
  const parsed = await readConfigFile(configDir);
  const raw = parsed.secondaryHistory;
  return {
    postTimestamps: Array.isArray(raw?.postTimestamps)
      ? raw.postTimestamps.filter((n) => typeof n === 'number' && Number.isFinite(n))
      : [],
    mutationTimestamps: Array.isArray(raw?.mutationTimestamps)
      ? raw.mutationTimestamps.filter((n) => typeof n === 'number' && Number.isFinite(n))
      : [],
    hourWindowStart:
      typeof raw?.hourWindowStart === 'number' && Number.isFinite(raw.hourWindowStart)
        ? raw.hourWindowStart
        : null,
    postsInHourWindow:
      typeof raw?.postsInHourWindow === 'number' && Number.isFinite(raw.postsInHourWindow) && raw.postsInHourWindow >= 0
        ? Math.trunc(raw.postsInHourWindow)
        : undefined,
    hourlyBlockedUntil:
      typeof raw?.hourlyBlockedUntil === 'number' && Number.isFinite(raw.hourlyBlockedUntil)
        ? raw.hourlyBlockedUntil
        : null,
  };
}

export async function saveSecondaryHistory(configDir: string, history: SecondaryRateHistory): Promise<void> {
  await serializeConfigWrite(async () => {
    const existing = await readConfigFile(configDir);
    existing.secondaryHistory = history;
    await writeConfigFile(configDir, existing);
  });
}

export async function loadLastRestoreJob(configDir: string): Promise<PublicRestoreJob | null> {
  const parsed = await readConfigFile(configDir);
  const job = parsed.lastRestoreJob;
  if (
    job &&
    typeof job.id === 'string' &&
    typeof job.targetRepo === 'string' &&
    typeof job.status === 'string' &&
    typeof job.stage === 'string' &&
    typeof job.startedAt === 'string'
  ) {
    return {
      ...job,
      logs: Array.isArray(job.logs) ? job.logs.filter((l) => typeof l === 'string') : [],
      percent: typeof job.percent === 'number' ? job.percent : 0,
      message: typeof job.message === 'string' ? job.message : '',
    };
  }
  return null;
}

export async function saveLastRestoreJob(configDir: string, job: PublicRestoreJob): Promise<void> {
  const trimmedJob: PublicRestoreJob = {
    ...job,
    logs: Array.isArray(job.logs) ? job.logs.slice(-200) : [],
  };
  await serializeConfigWrite(async () => {
    const existing = await readConfigFile(configDir);
    existing.lastRestoreJob = trimmedJob;
    await writeConfigFile(configDir, existing);
  });
}
