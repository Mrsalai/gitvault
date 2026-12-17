import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ensureDir } from './fsUtils.js';
import type { RateLimitInfo } from './types.js';

export interface GitHubClientOptions {
  token?: string;
  apiBaseUrl?: string;
  onRateLimit?: (info: RateLimitInfo) => void;
  onLog?: (msg: string) => void;
  onWait?: (message: string) => void;
  onMutation?: (method: string, url: string) => void;
  onHourlyRateLimit?: (resetAtMs: number, explicit?: boolean) => number | void;
  getHourlyBlockedUntil?: () => number | null;
  onMutationSuccess?: (method: string) => void;
  waitOnRateLimit?: boolean;
  maxRateLimitRetries?: number;
  minPostIntervalMs?: number;
  hourlyPauseMs?: number;
  hourlyProbeIntervalMs?: number;
  hourlyConfirmAttempts?: number;
  secondaryBackoffSeconds?: number[];
  signal?: AbortSignal;
}

export class GitHubApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'GitHubApiError';
    this.status = status;
  }
}

function parseNextLink(linkHeader: string | null): string | null {
  if (!linkHeader) {
    return null;
  }
  const parts = linkHeader.split(',');
  for (const part of parts) {
    const match = part.match(/<([^>]+)>\s*;\s*rel="next"/i);
    if (match) {
      return match[1];
    }
  }
  return null;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException('The operation was aborted.', 'AbortError'));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);

    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('The operation was aborted.', 'AbortError'));
    };

    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function parseRetryAfterMs(headerVal: string | null): number | null {
  if (!headerVal) return null;
  const trimmed = headerVal.trim();
  const asNum = Number(trimmed);
  if (!Number.isNaN(asNum) && asNum > 0) {
    return asNum * 1000;
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    const diff = parsedDate - Date.now();
    return diff > 0 ? diff : 1000;
  }
  return null;
}

function isSecondaryRateLimitBody(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes('secondary rate limit') ||
    lower.includes('abuse detection') ||
    lower.includes('rate limit') ||
    lower.includes('submitted too quickly') ||
    lower.includes('too many requests')
  );
}

function extractRateLimitSnippet(text: string): string {
  if (!text) return '';
  try {
    const parsed = JSON.parse(text) as { message?: string };
    if (parsed.message) {
      return parsed.message.slice(0, 120);
    }
  } catch {
    // Ignore non-JSON body
  }
  return text.replace(/\s+/g, ' ').trim().slice(0, 120);
}

export class GitHubClient {
  private readonly token?: string;
  private readonly apiBaseUrl: string;
  private readonly onRateLimit?: (info: RateLimitInfo) => void;
  private readonly onLog?: (msg: string) => void;
  private readonly onWait?: (message: string) => void;
  private readonly onMutation?: (method: string, url: string) => void;
  private readonly onHourlyRateLimit?: (resetAtMs: number, explicit?: boolean) => number | void;
  private readonly getHourlyBlockedUntil?: () => number | null;
  private readonly onMutationSuccess?: (method: string) => void;
  private readonly waitOnRateLimit: boolean;
  private readonly maxRateLimitRetries: number;
  private readonly minPostIntervalMs: number;
  private readonly hourlyPauseMs: number;
  private readonly hourlyProbeIntervalMs: number;
  private readonly hourlyConfirmAttempts: number;
  private readonly secondaryBackoffSeconds: number[];
  private currentPostIntervalMs: number;
  private readonly signal?: AbortSignal;
  private pauseUntilMs = 0;
  private localHourlyBlockedUntilMs = 0;
  private hourlyProbeInFlight = false;
  private nextPostAtMs = 0;
  private nextMutationAtMs = 0;
  private mutationGate: Promise<void> = Promise.resolve();
  private lastBackoffBumpAtMs = 0;
  private consecutiveCleanPosts = 0;
  private consecutiveSecondaryFailures = 0;

  constructor(options: GitHubClientOptions = {}) {
    this.token = options.token?.trim() || undefined;
    this.apiBaseUrl = (options.apiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '');
    this.onRateLimit = options.onRateLimit;
    this.onLog = options.onLog;
    this.onWait = options.onWait;
    this.onMutation = options.onMutation;
    this.onHourlyRateLimit = options.onHourlyRateLimit;
    this.getHourlyBlockedUntil = options.getHourlyBlockedUntil;
    this.onMutationSuccess = options.onMutationSuccess;
    this.waitOnRateLimit = Boolean(options.waitOnRateLimit);
    this.maxRateLimitRetries = options.maxRateLimitRetries ?? (this.waitOnRateLimit ? 15 : 3);
    this.minPostIntervalMs = Math.max(0, options.minPostIntervalMs ?? 0);
    this.hourlyPauseMs = Math.max(10, options.hourlyPauseMs ?? 3_600_000);
    this.hourlyProbeIntervalMs = Math.max(10, options.hourlyProbeIntervalMs ?? 180_000);
    this.hourlyConfirmAttempts = Math.max(1, options.hourlyConfirmAttempts ?? 3);
    this.secondaryBackoffSeconds = options.secondaryBackoffSeconds ?? [30, 60, 120, 180, 300];
    this.currentPostIntervalMs = this.minPostIntervalMs;
    this.signal = options.signal;
  }

  private async checkPrimaryRateLimit(): Promise<RateLimitInfo | null> {
    try {
      const response = await fetch(this.buildUrl('/rate_limit'), {
        method: 'GET',
        headers: this.buildHeaders(),
        signal: this.signal,
      });
      if (!response.ok) return null;
      const body = (await response.json()) as { resources?: { core?: RateLimitInfo } };
      const core = body.resources?.core;
      if (core && typeof core.limit === 'number' && typeof core.remaining === 'number' && typeof core.reset === 'number') {
        const info: RateLimitInfo = {
          limit: core.limit,
          remaining: core.remaining,
          reset: core.reset,
          used: typeof core.used === 'number' ? core.used : Math.max(0, core.limit - core.remaining),
        };
        this.onRateLimit?.(info);
        return info;
      }
      return null;
    } catch (err) {
      if ((err as Error).name === 'AbortError') throw err;
      return null;
    }
  }

  private getEffectiveHourlyBlockedUntil(now = Date.now()): number | null {
    const external = this.getHourlyBlockedUntil?.() ?? null;
    const activeExternal = external !== null && external > now ? external : null;
    const activeLocal = this.localHourlyBlockedUntilMs > now ? this.localHourlyBlockedUntilMs : null;
    if (activeExternal !== null && activeLocal !== null) {
      return Math.min(activeExternal, activeLocal);
    }
    return activeExternal ?? activeLocal;
  }

  private async sleepHourlyProbeSlice(
    sliceMs: number,
    resetAtMs: number,
    prefix = 'Hourly secondary limit'
  ): Promise<void> {
    if (sliceMs <= 15_000) {
      await sleepAbortable(sliceMs, this.signal);
      return;
    }

    const sliceEndMs = Date.now() + sliceMs;
    const resetTimeStr = new Date(resetAtMs).toLocaleTimeString();
    while (true) {
      const now = Date.now();
      const remainingSliceMs = sliceEndMs - now;
      if (remainingSliceMs <= 0) break;

      const totalMin = Math.max(1, Math.ceil((resetAtMs - now) / 60_000));
      const probeMin = Math.max(1, Math.ceil(remainingSliceMs / 60_000));
      const msg =
        resetAtMs - sliceEndMs > 10_000
          ? `${prefix} — ${totalMin}m remaining (resumes by ${resetTimeStr}; next check in ${probeMin}m)`
          : `${prefix} — ${totalMin}m remaining (resumes at ${resetTimeStr})`;
      this.onWait?.(msg);
      await sleepAbortable(Math.min(remainingSliceMs, 30_000), this.signal);
    }
  }

  private runSerializedMutation<T>(method: string, fn: () => Promise<T>): Promise<T> {
    const runTurn = async (): Promise<T> => {
      const targetTime =
        method === 'POST'
          ? Math.max(this.pauseUntilMs, this.nextMutationAtMs, this.nextPostAtMs)
          : Math.max(this.pauseUntilMs, this.nextMutationAtMs);
      const waitMs = targetTime - Date.now();
      if (waitMs > 0) {
        await sleepAbortable(waitMs, this.signal);
      }
      if (method === 'POST') {
        this.nextPostAtMs = Date.now() + this.currentPostIntervalMs;
      }
      try {
        return await fn();
      } finally {
        const mutationGapMs = this.currentPostIntervalMs > 0 ? 50 : 0;
        this.nextMutationAtMs = Date.now() + mutationGapMs;
      }
    };

    const turnPromise = this.mutationGate.then(runTurn);
    // Keep the gate chain alive even if an individual caller rejects/aborts
    this.mutationGate = turnPromise.then(
      () => undefined,
      () => undefined
    );
    return turnPromise;
  }

  private buildUrl(pathOrUrl: string): string {
    if (/^https?:\/\//i.test(pathOrUrl)) {
      return pathOrUrl;
    }
    const normalized = pathOrUrl.startsWith('/') ? pathOrUrl : `/${pathOrUrl}`;
    return `${this.apiBaseUrl}${normalized}`;
  }

  private buildHeaders(accept = 'application/vnd.github+json', contentType?: string): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: accept,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'gitvault-github-backup/1.0.0',
    };
    if (contentType) {
      headers['Content-Type'] = contentType;
    }
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    return headers;
  }

  private emitRateLimit(headers: Headers): RateLimitInfo | undefined {
    const limitRaw = headers.get('x-ratelimit-limit');
    const remainingRaw = headers.get('x-ratelimit-remaining');
    const resetRaw = headers.get('x-ratelimit-reset');
    const usedRaw = headers.get('x-ratelimit-used');

    if (limitRaw === null || remainingRaw === null || resetRaw === null) {
      return undefined;
    }

    const info: RateLimitInfo = {
      limit: Number(limitRaw),
      remaining: Number(remainingRaw),
      reset: Number(resetRaw),
      used: usedRaw !== null ? Number(usedRaw) : 0,
    };

    if (!Number.isNaN(info.limit) && !Number.isNaN(info.remaining) && !Number.isNaN(info.reset)) {
      this.onRateLimit?.(info);
      return info;
    }
    return undefined;
  }

  private async fetchWithRetry(
    url: string,
    init: { method?: string; accept?: string; body?: BodyInit | null; contentType?: string } = {}
  ): Promise<Response> {
    const maxRateRetries = this.maxRateLimitRetries;
    const maxTransientRetries = 3;
    const backoffSeconds = [30, 60, 120, 180, 300];
    const transientBackoffSec = [2, 5, 10];
    const method = (init.method ?? 'GET').toUpperCase();
    const isMutation = method === 'POST' || method === 'PATCH' || method === 'PUT' || method === 'DELETE';
    const isIdempotent = method === 'GET' || method === 'PATCH' || method === 'PUT' || method === 'DELETE';

    let rateAttempt = 0;
    let transientAttempt = 0;
    let allowHourlyProbeNow = false;
    let hourlyProbeCount = 0;
    const maxHourlyProbes = 120;

    while (true) {
      if (this.waitOnRateLimit && method === 'POST') {
        const knownBlockedUntil = this.getEffectiveHourlyBlockedUntil();
        if (knownBlockedUntil !== null && knownBlockedUntil > Date.now() && !allowHourlyProbeNow) {
          const remainingMs = knownBlockedUntil - Date.now();
          if (this.hourlyProbeInFlight) {
            await sleepAbortable(Math.min(remainingMs, 5_000), this.signal);
            continue;
          }

          const sliceMs = Math.min(remainingMs, this.hourlyProbeIntervalMs);
          this.hourlyProbeInFlight = true;
          let handedOffToFetch = false;
          try {
            this.pauseUntilMs = Math.max(this.pauseUntilMs, Date.now() + sliceMs);
            if (hourlyProbeCount === 0 && rateAttempt === 0) {
              const waitMin = Math.max(1, Math.round(remainingMs / 60_000));
              const checkMin = Math.max(1, Math.round(this.hourlyProbeIntervalMs / 60_000));
              const msg = `Remembered hourly secondary limit still active — pausing for ${waitMin}m until ${new Date(knownBlockedUntil).toLocaleTimeString()} (checking every ${checkMin}m)...`;
              this.onLog?.(msg);
              this.onWait?.(msg);
            }
            await this.sleepHourlyProbeSlice(sliceMs, knownBlockedUntil);
            if (Date.now() < knownBlockedUntil && hourlyProbeCount < maxHourlyProbes) {
              allowHourlyProbeNow = true;
              hourlyProbeCount += 1;
              this.pauseUntilMs = 0;
              const checkMsg = 'Checking if hourly secondary limit has lifted...';
              this.onLog?.(checkMsg);
              this.onWait?.(checkMsg);
              handedOffToFetch = true;
            } else {
              this.localHourlyBlockedUntilMs = 0;
              continue;
            }
          } finally {
            if (!handedOffToFetch) {
              this.hourlyProbeInFlight = false;
            }
          }
        }
      }

      const isHourlyProbe = allowHourlyProbeNow;
      allowHourlyProbeNow = false;

      const doFetch = () => {
        if (isMutation && !isHourlyProbe) {
          this.onMutation?.(method, url);
        }
        return fetch(url, {
          method,
          headers: this.buildHeaders(init.accept, init.contentType),
          body: init.body,
          signal: this.signal,
        });
      };

      let response: Response;
      try {
        if (this.waitOnRateLimit && isMutation) {
          response = await this.runSerializedMutation(method, doFetch);
        } else {
          const pendingPauseMs = this.pauseUntilMs - Date.now();
          if (pendingPauseMs > 0) {
            await sleepAbortable(pendingPauseMs, this.signal);
          }
          response = await doFetch();
        }
      } catch (err) {
        if ((err as Error).name === 'AbortError' || this.signal?.aborted) {
          throw err;
        }
        if (this.waitOnRateLimit && isIdempotent && transientAttempt < maxTransientRetries) {
          const waitSec = transientBackoffSec[transientAttempt] ?? 10;
          transientAttempt += 1;
          this.onLog?.(
            `Transient network error on ${method} (${(err as Error).message}); retrying in ${waitSec}s (${transientAttempt}/${maxTransientRetries})...`
          );
          await sleepAbortable(waitSec * 1000, this.signal);
          continue;
        }
        throw err;
      } finally {
        if (isHourlyProbe) {
          this.hourlyProbeInFlight = false;
        }
      }

      const rateInfo = this.emitRateLimit(response.headers);

      if (
        this.waitOnRateLimit &&
        (response.status === 502 || response.status === 503 || response.status === 504) &&
        transientAttempt < maxTransientRetries
      ) {
        const waitSec = transientBackoffSec[transientAttempt] ?? 10;
        transientAttempt += 1;
        const msg = `GitHub HTTP ${response.status} gateway error — retrying in ${waitSec}s (${transientAttempt}/${maxTransientRetries})...`;
        this.onLog?.(msg);
        this.onWait?.(msg);
        await sleepAbortable(waitSec * 1000, this.signal);
        continue;
      }

      if (response.status === 403 || response.status === 429) {
        const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));

        if (!this.waitOnRateLimit) {
          if (retryAfterMs !== null && retryAfterMs <= 120_000 && rateAttempt < maxRateRetries) {
            const sec = Math.ceil(retryAfterMs / 1000);
            this.pauseUntilMs = Math.max(this.pauseUntilMs, Date.now() + retryAfterMs);
            this.onLog?.(`GitHub secondary rate limit hit; pausing all workers for ${sec}s...`);
            rateAttempt += 1;
            await sleepAbortable(retryAfterMs, this.signal);
            continue;
          }

          if (rateInfo && rateInfo.remaining === 0) {
            const resetIso = new Date(rateInfo.reset * 1000).toISOString();
            const tokenHint = this.token
              ? 'Your token rate limit is exhausted.'
              : 'Provide a GitHub Personal Access Token (PAT) to raise the limit from 60 to 5,000 requests/hour.';
            throw new GitHubApiError(
              `GitHub API rate limit exhausted (resets at ${resetIso}). ${tokenHint}`,
              response.status
            );
          }

          if (rateAttempt < maxRateRetries) {
            const clonedText = await response.clone().text().catch(() => '');
            if (clonedText.toLowerCase().includes('secondary rate limit')) {
              const waitSec = backoffSeconds[rateAttempt] ?? 60;
              const waitMs = waitSec * 1000;
              this.pauseUntilMs = Math.max(this.pauseUntilMs, Date.now() + waitMs);
              this.onLog?.(`GitHub secondary rate limit detected; pausing all workers for ${waitSec}s...`);
              rateAttempt += 1;
              await sleepAbortable(waitMs, this.signal);
              continue;
            }
          }
        } else if (rateAttempt < maxRateRetries) {
          const clonedText = await response.clone().text().catch(() => '');
          const snippet = extractRateLimitSnippet(clonedText);
          const isExplicitPrimary = rateInfo !== undefined && rateInfo.remaining === 0 && retryAfterMs === null;
          const isSecondary =
            !isExplicitPrimary &&
            (retryAfterMs !== null || response.status === 429 || isSecondaryRateLimitBody(clonedText));

          if (isSecondary) {
            if (isHourlyProbe) {
              this.consecutiveSecondaryFailures = 0;
              let resetAtMs = this.getEffectiveHourlyBlockedUntil() ?? Date.now() + this.hourlyPauseMs;
              if (retryAfterMs !== null && retryAfterMs >= 600_000) {
                resetAtMs = Date.now() + retryAfterMs + 1000;
                this.localHourlyBlockedUntilMs = resetAtMs;
                const adjusted = this.onHourlyRateLimit?.(resetAtMs, true);
                if (typeof adjusted === 'number' && adjusted > Date.now()) {
                  resetAtMs = adjusted;
                  this.localHourlyBlockedUntilMs = resetAtMs;
                }
              }
              const nextCheckMs = Math.min(Math.max(0, resetAtMs - Date.now()), this.hourlyProbeIntervalMs);
              const nextCheckMin = Math.max(1, Math.round(nextCheckMs / 60_000));
              this.onLog?.(
                `Hourly secondary limit still active — checking again in ${nextCheckMin}m (resumes by ${new Date(resetAtMs).toLocaleTimeString()}).`
              );
              continue;
            }

            this.consecutiveSecondaryFailures += 1;
            const shouldVerifyHourly =
              (retryAfterMs !== null && retryAfterMs >= 600_000) ||
              this.consecutiveSecondaryFailures >= this.hourlyConfirmAttempts;

            if (shouldVerifyHourly) {
              const core = await this.checkPrimaryRateLimit();
              if (core && core.remaining === 0) {
                const waitMs = Math.max(1000, core.reset * 1000 - Date.now() + 2000);
                if (waitMs <= 3_700_000) {
                  this.pauseUntilMs = Math.max(this.pauseUntilMs, Date.now() + waitMs);
                  rateAttempt += 1;
                  const msg = `Primary GitHub API rate limit exhausted (${core.remaining}/${core.limit}) — pausing until ${new Date(core.reset * 1000).toLocaleTimeString()}...`;
                  this.onLog?.(msg);
                  this.onWait?.(msg);
                  await this.sleepHourlyProbeSlice(waitMs, core.reset * 1000, 'Primary rate limit');
                  this.consecutiveSecondaryFailures = 0;
                  continue;
                }
              }

              // Primary quota has remaining requests -> hourly secondary limit (500/hr) confirmed!
              const hasExplicitRetryAfter = retryAfterMs !== null && retryAfterMs >= 600_000;
              let resetAtMs: number;
              if (hasExplicitRetryAfter) {
                resetAtMs = Date.now() + retryAfterMs + 1000;
              } else {
                const existingReset = this.getEffectiveHourlyBlockedUntil();
                resetAtMs = existingReset ?? Date.now() + this.hourlyPauseMs;
              }
              const adjusted = this.onHourlyRateLimit?.(resetAtMs, hasExplicitRetryAfter);
              if (typeof adjusted === 'number' && adjusted > Date.now()) {
                resetAtMs = adjusted;
              }
              this.localHourlyBlockedUntilMs = resetAtMs;
              const checkMin = Math.max(1, Math.round(this.hourlyProbeIntervalMs / 60_000));
              this.consecutiveSecondaryFailures = 0;
              this.consecutiveCleanPosts = 0;
              rateAttempt += 1;
              const coreInfo = core ? `${core.remaining}/${core.limit} primary left` : 'checked /rate_limit';
              const msg = `Hourly secondary write limit confirmed (${coreInfo}${snippet ? `, "${snippet}"` : ''}) — pausing until ${new Date(resetAtMs).toLocaleTimeString()} (checking every ${checkMin}m, retry ${rateAttempt}/${maxRateRetries})`;
              this.onLog?.(msg);
              this.onWait?.(msg);
              continue;
            }
          }

          let waitMs: number | null = null;
          let reason = 'GitHub rate limit';

          if (retryAfterMs !== null && retryAfterMs <= 3_600_000) {
            waitMs = retryAfterMs + 1000;
            reason = `GitHub Retry-After rate limit${snippet ? ` ("${snippet}")` : ''}`;
          } else if (rateInfo && rateInfo.remaining === 0) {
            const untilReset = Math.max(1000, rateInfo.reset * 1000 - Date.now() + 2000);
            if (untilReset <= 3_700_000) {
              waitMs = untilReset;
              reason = `Primary GitHub API rate limit exhausted (resets at ${new Date(rateInfo.reset * 1000).toISOString()})`;
            }
          } else if (response.status === 429 || isSecondaryRateLimitBody(clonedText)) {
            const fallbackSec =
              this.secondaryBackoffSeconds[Math.min(rateAttempt, this.secondaryBackoffSeconds.length - 1)] ?? 60;
            waitMs = fallbackSec * 1000;
            reason = `GitHub secondary/abuse rate limit${snippet ? ` ("${snippet}")` : ''}`;
          }

          if (waitMs !== null) {
            const now = Date.now();
            this.consecutiveCleanPosts = 0;
            if ((this.minPostIntervalMs > 0 || method === 'POST') && now - this.lastBackoffBumpAtMs >= 5000) {
              this.currentPostIntervalMs = Math.min(3000, Math.max(this.currentPostIntervalMs + 250, 1000));
              this.lastBackoffBumpAtMs = now;
            }
            this.pauseUntilMs = Math.max(this.pauseUntilMs, now + waitMs);
            rateAttempt += 1;
            const waitSec = Math.ceil(waitMs / 1000);
            const msg = `${reason} — pausing all workers for ${waitSec}s (retry ${rateAttempt}/${maxRateRetries}, POST pacing ${this.currentPostIntervalMs}ms)...`;
            this.onLog?.(msg);
            this.onWait?.(msg);
            await sleepAbortable(waitMs, this.signal);
            continue;
          }
        } else {
          throw new GitHubApiError('Exceeded maximum GitHub API retry attempts.', response.status);
        }
      }

      if (isMutation && response.ok) {
        if (isHourlyProbe) {
          this.localHourlyBlockedUntilMs = 0;
          this.pauseUntilMs = 0;
          this.onMutation?.(method, url);
          this.onLog?.('Hourly secondary limit lifted early — resuming writes!');
        }
        this.consecutiveSecondaryFailures = 0;
        this.onMutationSuccess?.(method);
      }

      if (method === 'POST' && response.ok) {
        this.consecutiveCleanPosts += 1;
        if (this.consecutiveCleanPosts >= 20 && this.currentPostIntervalMs > this.minPostIntervalMs) {
          this.currentPostIntervalMs = Math.max(this.minPostIntervalMs, this.currentPostIntervalMs - 100);
          this.consecutiveCleanPosts = 0;
          this.onLog?.(`Stepping POST pacing back down to ${this.currentPostIntervalMs}ms after sustained clean writes.`);
        }
      }

      return response;
    }
  }

  private async throwForError(response: Response): Promise<never> {
    let bodyMessage = '';
    try {
      const text = await response.text();
      if (text) {
        try {
          const parsed = JSON.parse(text) as { message?: string };
          bodyMessage = parsed.message ? `: ${parsed.message}` : '';
        } catch {
          bodyMessage = `: ${text.slice(0, 200)}`;
        }
      }
    } catch {
      // Ignore body read error
    }

    if (response.status === 401) {
      throw new GitHubApiError('Authentication failed: check your GitHub Personal Access Token.', 401);
    }
    if (response.status === 404) {
      throw new GitHubApiError(
        'Repository or resource not found (if it is private, provide a GitHub token with `repo` scope).',
        404
      );
    }
    throw new GitHubApiError(`GitHub API error HTTP ${response.status}${bodyMessage}`, response.status);
  }

  async getJson<T>(pathOrUrl: string): Promise<T> {
    const url = this.buildUrl(pathOrUrl);
    const response = await this.fetchWithRetry(url);
    if (!response.ok) {
      await this.throwForError(response);
    }
    return (await response.json()) as T;
  }

  async getPaginated<T>(
    apiPath: string,
    onPage?: (countSoFar: number, page: number) => void
  ): Promise<T[]> {
    const initialUrl = new URL(this.buildUrl(apiPath));
    if (!initialUrl.searchParams.has('per_page')) {
      initialUrl.searchParams.set('per_page', '100');
    }

    const items: T[] = [];
    let nextUrl: string | null = initialUrl.toString();
    let page = 0;

    while (nextUrl) {
      page += 1;
      const response = await this.fetchWithRetry(nextUrl);
      if (!response.ok) {
        await this.throwForError(response);
      }
      const pageItems = (await response.json()) as T[];
      items.push(...pageItems);
      onPage?.(items.length, page);
      nextUrl = parseNextLink(response.headers.get('link'));
    }

    return items;
  }

  async getText(
    apiPath: string,
    accept: string
  ): Promise<{ ok: true; text: string } | { ok: false; status: number; reason: string }> {
    const url = this.buildUrl(apiPath);
    const response = await this.fetchWithRetry(url, { accept });
    if (response.ok) {
      return { ok: true, text: await response.text() };
    }
    if (response.status === 406 || response.status === 422) {
      return {
        ok: false,
        status: response.status,
        reason: `Diff/patch unavailable (HTTP ${response.status}, likely exceeds GitHub diff size limit).`,
      };
    }
    if (response.status === 404) {
      return {
        ok: false,
        status: 404,
        reason: 'Diff/patch not found (HTTP 404).',
      };
    }
    return await this.throwForError(response);
  }

  async postJson<T>(pathOrUrl: string, body: unknown): Promise<T> {
    const url = this.buildUrl(pathOrUrl);
    const response = await this.fetchWithRetry(url, {
      method: 'POST',
      contentType: 'application/json',
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      await this.throwForError(response);
    }
    return (await response.json()) as T;
  }

  async patchJson<T>(pathOrUrl: string, body: unknown): Promise<T> {
    const url = this.buildUrl(pathOrUrl);
    const response = await this.fetchWithRetry(url, {
      method: 'PATCH',
      contentType: 'application/json',
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      await this.throwForError(response);
    }
    return (await response.json()) as T;
  }

  async putJson<T>(pathOrUrl: string, body: unknown): Promise<T> {
    const url = this.buildUrl(pathOrUrl);
    const response = await this.fetchWithRetry(url, {
      method: 'PUT',
      contentType: 'application/json',
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      await this.throwForError(response);
    }
    return (await response.json()) as T;
  }

  async deleteRequest(pathOrUrl: string): Promise<void> {
    const url = this.buildUrl(pathOrUrl);
    const response = await this.fetchWithRetry(url, { method: 'DELETE' });
    if (!response.ok && response.status !== 204) {
      await this.throwForError(response);
    }
  }

  async uploadBinary<T>(
    uploadUrlTemplate: string,
    filePath: string,
    assetName: string,
    contentType = 'application/octet-stream'
  ): Promise<T> {
    const baseUploadUrl = uploadUrlTemplate.replace(/\{[^}]*\}$/, '');
    const targetUrl = new URL(baseUploadUrl);
    targetUrl.searchParams.set('name', assetName);

    const data = await fs.promises.readFile(filePath);
    const response = await this.fetchWithRetry(targetUrl.toString(), {
      method: 'POST',
      contentType: contentType || 'application/octet-stream',
      body: data,
    });
    if (!response.ok) {
      await this.throwForError(response);
    }
    return (await response.json()) as T;
  }

  async downloadFile(url: string, destPath: string): Promise<void> {
    await ensureDir(path.dirname(destPath));
    const headers: Record<string, string> = {
      Accept: 'application/octet-stream',
      'User-Agent': 'gitvault-github-backup/1.0.0',
    };
    if (this.token && url.startsWith(this.apiBaseUrl)) {
      headers.Authorization = `Bearer ${this.token}`;
    }

    const response = await fetch(url, { headers, signal: this.signal });
    if (!response.ok || !response.body) {
      throw new GitHubApiError(`Failed to download file (HTTP ${response.status})`, response.status);
    }

    const fileStream = fs.createWriteStream(destPath);
    try {
      const nodeStream = Readable.fromWeb(response.body as unknown as import('node:stream/web').ReadableStream);
      await pipeline(nodeStream, fileStream, { signal: this.signal });
    } catch (err) {
      fileStream.destroy();
      await fs.promises.rm(destPath, { force: true }).catch(() => undefined);
      throw err;
    }
  }
}
