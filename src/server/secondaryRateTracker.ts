import type { SecondaryRateHistory, SecondaryRateLimitSnapshot } from '../core/types.js';
import { loadSecondaryHistory, saveSecondaryHistory } from './tokenStore.js';

const ONE_MINUTE_MS = 60_000;
const ONE_HOUR_MS = 3_600_000;

export const SECONDARY_POSTS_PER_MINUTE_LIMIT = 80;
export const SECONDARY_POSTS_PER_HOUR_LIMIT = 500;
export const SECONDARY_POINTS_PER_MINUTE_LIMIT = 900;
const POINTS_PER_MUTATION = 5;

export class SecondaryRateTracker {
  private readonly configDir: string;
  private postTimestamps: number[] = [];
  private mutationTimestamps: number[] = [];
  private hourWindowStartMs: number | null = null;
  private postsInHourWindow = 0;
  private hourlyBlockedUntilMs: number | null = null;
  private lastFlushAtMs = 0;

  constructor(configDir: string) {
    this.configDir = configDir;
  }

  async init(): Promise<void> {
    const loaded = await loadSecondaryHistory(this.configDir);
    const now = Date.now();
    this.postTimestamps = loaded.postTimestamps;
    this.mutationTimestamps = loaded.mutationTimestamps;
    this.hourlyBlockedUntilMs = loaded.hourlyBlockedUntil ?? null;

    if (typeof loaded.hourWindowStart === 'number' && typeof loaded.postsInHourWindow === 'number') {
      this.hourWindowStartMs = loaded.hourWindowStart;
      this.postsInHourWindow = loaded.postsInHourWindow;
    } else if (loaded.postTimestamps.length > 0) {
      // Backward compatibility for configs saved before fixed hourWindowStart was stored
      const valid = loaded.postTimestamps.filter((ts) => ts > now - ONE_HOUR_MS && ts <= now);
      if (valid.length > 0) {
        this.hourWindowStartMs = Math.min(...valid);
        this.postsInHourWindow = valid.length;
      }
    }

    this.prune(now);
  }

  private prune(now: number): void {
    const minCutoff = now - ONE_MINUTE_MS;
    this.postTimestamps = this.postTimestamps.filter((ts) => ts > minCutoff && ts <= now);
    this.mutationTimestamps = this.mutationTimestamps.filter((ts) => ts > minCutoff && ts <= now);
    if (this.hourWindowStartMs !== null && (now >= this.hourWindowStartMs + ONE_HOUR_MS || this.hourWindowStartMs > now)) {
      this.hourWindowStartMs = null;
      this.postsInHourWindow = 0;
    }
    if (this.hourlyBlockedUntilMs !== null && this.hourlyBlockedUntilMs <= now) {
      this.hourlyBlockedUntilMs = null;
    }
  }

  record(method: string, now = Date.now()): SecondaryRateLimitSnapshot {
    this.prune(now);
    const upper = method.toUpperCase();
    const isMutation = upper === 'POST' || upper === 'PATCH' || upper === 'PUT' || upper === 'DELETE';
    if (isMutation) {
      this.mutationTimestamps.push(now);
      if (upper === 'POST') {
        this.postTimestamps.push(now);
        if (this.hourWindowStartMs === null) {
          this.hourWindowStartMs = now;
        }
        this.postsInHourWindow += 1;
      }
    }

    const snapshot = this.getSnapshot(now);
    if (isMutation && now - this.lastFlushAtMs >= 1500) {
      this.lastFlushAtMs = now;
      void this.flush().catch(() => undefined);
    }
    return snapshot;
  }

  getSuggestedHourlyResetAt(now = Date.now()): number | null {
    this.prune(now);
    if (this.hourlyBlockedUntilMs !== null && this.hourlyBlockedUntilMs > now) {
      return this.hourlyBlockedUntilMs;
    }
    if (this.postsInHourWindow >= SECONDARY_POSTS_PER_HOUR_LIMIT && this.hourWindowStartMs !== null) {
      const windowReset = this.hourWindowStartMs + ONE_HOUR_MS;
      if (windowReset > now) {
        return windowReset;
      }
    }
    return null;
  }

  markHourlyExhausted(
    resetAtMs = Date.now() + ONE_HOUR_MS,
    now = Date.now(),
    explicit = false
  ): SecondaryRateLimitSnapshot {
    this.prune(now);
    if (resetAtMs > now) {
      let nextResetAt = resetAtMs;
      if (!explicit) {
        if (this.hourlyBlockedUntilMs !== null && this.hourlyBlockedUntilMs > now) {
          nextResetAt = Math.min(this.hourlyBlockedUntilMs, resetAtMs);
        } else if (this.postsInHourWindow >= SECONDARY_POSTS_PER_HOUR_LIMIT && this.hourWindowStartMs !== null) {
          const windowReset = this.hourWindowStartMs + ONE_HOUR_MS;
          if (windowReset > now) {
            nextResetAt = Math.min(windowReset, resetAtMs);
          }
        }
      }
      this.hourlyBlockedUntilMs = nextResetAt;
      this.lastFlushAtMs = now;
      void this.flush().catch(() => undefined);
    }
    return this.getSnapshot(now);
  }

  clearHourlyExhausted(now = Date.now()): { snapshot: SecondaryRateLimitSnapshot; changed: boolean } {
    this.prune(now);
    const hadBlock = this.hourlyBlockedUntilMs !== null;
    this.hourlyBlockedUntilMs = null;
    if (hadBlock) {
      if (this.postsInHourWindow >= SECONDARY_POSTS_PER_HOUR_LIMIT) {
        this.hourWindowStartMs = now;
        this.postsInHourWindow = 1;
      }
      this.lastFlushAtMs = now;
      void this.flush().catch(() => undefined);
    }
    return { snapshot: this.getSnapshot(now), changed: hadBlock };
  }

  getSnapshot(now = Date.now()): SecondaryRateLimitSnapshot {
    this.prune(now);
    const oldestMinPost = this.postTimestamps.length > 0 ? Math.min(...this.postTimestamps) : null;
    const isHourlyBlocked = this.hourlyBlockedUntilMs !== null && this.hourlyBlockedUntilMs > now;
    const hourResetAt =
      isHourlyBlocked
        ? this.hourlyBlockedUntilMs
        : this.hourWindowStartMs !== null
          ? this.hourWindowStartMs + ONE_HOUR_MS
          : null;

    return {
      postsLastMinute: this.postTimestamps.length,
      postsPerMinuteLimit: SECONDARY_POSTS_PER_MINUTE_LIMIT,
      postsLastHour: isHourlyBlocked
        ? Math.max(this.postsInHourWindow, SECONDARY_POSTS_PER_HOUR_LIMIT)
        : this.postsInHourWindow,
      postsPerHourLimit: SECONDARY_POSTS_PER_HOUR_LIMIT,
      pointsLastMinute: this.mutationTimestamps.length * POINTS_PER_MUTATION,
      pointsPerMinuteLimit: SECONDARY_POINTS_PER_MINUTE_LIMIT,
      nextMinuteResetAt: oldestMinPost !== null ? oldestMinPost + ONE_MINUTE_MS : null,
      nextHourResetAt: hourResetAt,
      hourlyBlockedUntil: isHourlyBlocked ? this.hourlyBlockedUntilMs : null,
    };
  }

  async flush(): Promise<void> {
    this.prune(Date.now());
    const history: SecondaryRateHistory = {
      postTimestamps: [...this.postTimestamps],
      mutationTimestamps: [...this.mutationTimestamps],
      ...(this.hourWindowStartMs !== null ? { hourWindowStart: this.hourWindowStartMs } : {}),
      ...(this.postsInHourWindow > 0 ? { postsInHourWindow: this.postsInHourWindow } : {}),
      ...(this.hourlyBlockedUntilMs !== null ? { hourlyBlockedUntil: this.hourlyBlockedUntilMs } : {}),
    };
    await saveSecondaryHistory(this.configDir, history);
  }
}
