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
  private hourlyBlockedUntilMs: number | null = null;
  private lastFlushAtMs = 0;

  constructor(configDir: string) {
    this.configDir = configDir;
  }

  async init(): Promise<void> {
    const loaded = await loadSecondaryHistory(this.configDir);
    this.postTimestamps = loaded.postTimestamps;
    this.mutationTimestamps = loaded.mutationTimestamps;
    this.hourlyBlockedUntilMs = loaded.hourlyBlockedUntil ?? null;
    this.prune(Date.now());
  }

  private prune(now: number): void {
    const hourCutoff = now - ONE_HOUR_MS;
    const minCutoff = now - ONE_MINUTE_MS;
    this.postTimestamps = this.postTimestamps.filter((ts) => ts > hourCutoff && ts <= now);
    this.mutationTimestamps = this.mutationTimestamps.filter((ts) => ts > minCutoff && ts <= now);
    if (this.hourlyBlockedUntilMs !== null && this.hourlyBlockedUntilMs <= now) {
      this.hourlyBlockedUntilMs = null;
    }
  }

  record(method: string, now = Date.now()): SecondaryRateLimitSnapshot {
    const upper = method.toUpperCase();
    const isMutation = upper === 'POST' || upper === 'PATCH' || upper === 'PUT' || upper === 'DELETE';
    if (isMutation) {
      this.mutationTimestamps.push(now);
      if (upper === 'POST') {
        this.postTimestamps.push(now);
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
    if (this.postTimestamps.length >= SECONDARY_POSTS_PER_HOUR_LIMIT) {
      const rollingReset = Math.min(...this.postTimestamps) + ONE_HOUR_MS;
      if (rollingReset > now) {
        return rollingReset;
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
        } else if (this.postTimestamps.length >= SECONDARY_POSTS_PER_HOUR_LIMIT) {
          const rollingReset = Math.min(...this.postTimestamps) + ONE_HOUR_MS;
          if (rollingReset > now) {
            nextResetAt = Math.min(rollingReset, resetAtMs);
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
    const hadBlock = this.hourlyBlockedUntilMs !== null;
    this.hourlyBlockedUntilMs = null;
    if (hadBlock) {
      this.lastFlushAtMs = now;
      void this.flush().catch(() => undefined);
    }
    return { snapshot: this.getSnapshot(now), changed: hadBlock };
  }

  getSnapshot(now = Date.now()): SecondaryRateLimitSnapshot {
    this.prune(now);
    const minCutoff = now - ONE_MINUTE_MS;
    const postsInLastMin = this.postTimestamps.filter((ts) => ts > minCutoff);

    const oldestMinPost = postsInLastMin.length > 0 ? Math.min(...postsInLastMin) : null;
    const oldestHourPost = this.postTimestamps.length > 0 ? Math.min(...this.postTimestamps) : null;
    const isHourlyBlocked = this.hourlyBlockedUntilMs !== null && this.hourlyBlockedUntilMs > now;

    return {
      postsLastMinute: postsInLastMin.length,
      postsPerMinuteLimit: SECONDARY_POSTS_PER_MINUTE_LIMIT,
      postsLastHour: isHourlyBlocked
        ? Math.max(this.postTimestamps.length, SECONDARY_POSTS_PER_HOUR_LIMIT)
        : this.postTimestamps.length,
      postsPerHourLimit: SECONDARY_POSTS_PER_HOUR_LIMIT,
      pointsLastMinute: this.mutationTimestamps.length * POINTS_PER_MUTATION,
      pointsPerMinuteLimit: SECONDARY_POINTS_PER_MINUTE_LIMIT,
      nextMinuteResetAt: oldestMinPost !== null ? oldestMinPost + ONE_MINUTE_MS : null,
      nextHourResetAt: isHourlyBlocked
        ? this.hourlyBlockedUntilMs
        : oldestHourPost !== null
          ? oldestHourPost + ONE_HOUR_MS
          : null,
      hourlyBlockedUntil: isHourlyBlocked ? this.hourlyBlockedUntilMs : null,
    };
  }

  async flush(): Promise<void> {
    this.prune(Date.now());
    const history: SecondaryRateHistory = {
      postTimestamps: [...this.postTimestamps],
      mutationTimestamps: [...this.mutationTimestamps],
      ...(this.hourlyBlockedUntilMs !== null ? { hourlyBlockedUntil: this.hourlyBlockedUntilMs } : {}),
    };
    await saveSecondaryHistory(this.configDir, history);
  }
}
