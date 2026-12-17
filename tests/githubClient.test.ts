import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { GitHubApiError, GitHubClient } from '../src/core/githubClient.js';
import type { RateLimitInfo } from '../src/core/types.js';

describe('GitHubClient', () => {
  let server: http.Server;
  let baseUrl: string;
  let lastAuthHeader: string | undefined;
  const transientHits = new Set<number>();
  let hourlyTestAttempts = 0;
  let hourlyEarlyLiftAttempts = 0;
  let rateLimitProbeCount = 0;

  before(async () => {
    server = http.createServer((req, res) => {
      lastAuthHeader = req.headers.authorization;
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');

      res.setHeader('x-ratelimit-limit', '5000');
      res.setHeader('x-ratelimit-remaining', '4999');
      res.setHeader('x-ratelimit-reset', '1800000000');
      res.setHeader('x-ratelimit-used', '1');

      if (url.pathname === '/paginated') {
        const page = Number(url.searchParams.get('page') ?? '1');
        if (page === 1) {
          res.setHeader('link', `<${baseUrl}/paginated?page=2&per_page=100>; rel="next"`);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify([{ id: 1 }, { id: 2 }]));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify([{ id: 3 }]));
        return;
      }

      if (url.pathname === '/missing') {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'Not Found' }));
        return;
      }

      if (url.pathname === '/ratelimited') {
        res.setHeader('x-ratelimit-remaining', '0');
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'API rate limit exceeded' }));
        return;
      }

      if (url.pathname === '/huge-diff') {
        res.writeHead(406, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'Diff too large' }));
        return;
      }

      if (url.pathname === '/transient-429') {
        const count = Number(url.searchParams.get('id') ?? '0');
        if (!transientHits.has(count)) {
          transientHits.add(count);
          res.setHeader('retry-after', '1');
          res.writeHead(429, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ message: 'You have exceeded a secondary rate limit.' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ recovered: true }));
        return;
      }

      if (url.pathname === '/transient-502') {
        const count = Number(url.searchParams.get('id') ?? '0');
        if (!transientHits.has(count)) {
          transientHits.add(count);
          res.writeHead(502, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ message: 'Bad Gateway' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ recovered502: true }));
        return;
      }

      if (url.pathname === '/dual-clock') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ method: req.method, ts: Date.now() }));
        return;
      }

      if (url.pathname === '/rate_limit') {
        rateLimitProbeCount += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            resources: {
              core: { limit: 5000, remaining: 4800, reset: Math.floor(Date.now() / 1000) + 1800, used: 200 },
            },
          })
        );
        return;
      }

      if (url.pathname === '/hourly-secondary') {
        hourlyTestAttempts += 1;
        if (hourlyTestAttempts <= 3) {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ message: 'You have exceeded a secondary rate limit.' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, attempts: hourlyTestAttempts }));
        return;
      }

      if (url.pathname === '/hourly-early-lift') {
        hourlyEarlyLiftAttempts += 1;
        if (hourlyEarlyLiftAttempts <= 4) {
          res.writeHead(429, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ message: 'You have exceeded a secondary rate limit.' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, attempts: hourlyEarlyLiftAttempts }));
        return;
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  it('sends bearer token, tracks rate limit, and follows Link pagination', async () => {
    let seenRate: RateLimitInfo | undefined;
    const client = new GitHubClient({
      token: 'secret-pat',
      apiBaseUrl: baseUrl,
      onRateLimit: (info) => {
        seenRate = info;
      },
    });

    const items = await client.getPaginated<{ id: number }>('/paginated?state=all');
    assert.deepEqual(items, [{ id: 1 }, { id: 2 }, { id: 3 }]);
    assert.equal(lastAuthHeader, 'Bearer secret-pat');
    assert.deepEqual(seenRate, { limit: 5000, remaining: 4999, reset: 1800000000, used: 1 });
  });

  it('throws clear error on 404 and exhausted 403 rate limit', async () => {
    const client = new GitHubClient({ apiBaseUrl: baseUrl });
    await assert.rejects(
      () => client.getJson('/missing'),
      (err: unknown) => err instanceof GitHubApiError && err.status === 404
    );
    await assert.rejects(
      () => client.getJson('/ratelimited'),
      (err: unknown) =>
        err instanceof GitHubApiError &&
        err.status === 403 &&
        err.message.includes('rate limit exhausted')
    );
  });

  it('returns non-throwing result on 406 diff too large', async () => {
    const client = new GitHubClient({ apiBaseUrl: baseUrl });
    const res = await client.getText('/huge-diff', 'application/vnd.github.v3.diff');
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.status, 406);
    }
  });

  it('automatically waits and retries on 429 when waitOnRateLimit is enabled', async () => {
    const waitMessages: string[] = [];
    const client = new GitHubClient({
      apiBaseUrl: baseUrl,
      waitOnRateLimit: true,
      maxRateLimitRetries: 3,
      onWait: (msg) => waitMessages.push(msg),
    });

    const data = await client.postJson<{ recovered: boolean }>('/transient-429?id=42', { test: true });
    assert.equal(data.recovered, true);
    assert.equal(waitMessages.length, 1);
    assert.match(waitMessages[0], /pausing all workers/i);
  });

  it('retries transient 502 gateway errors when waitOnRateLimit is enabled', async () => {
    const client = new GitHubClient({
      apiBaseUrl: baseUrl,
      waitOnRateLimit: true,
    });
    const data = await client.postJson<{ recovered502: boolean }>('/transient-502?id=502', { test: true });
    assert.equal(data.recovered502, true);
  });

  it('paces POST->POST by minPostIntervalMs without delaying PATCH behind POST', async () => {
    const client = new GitHubClient({
      apiBaseUrl: baseUrl,
      waitOnRateLimit: true,
      minPostIntervalMs: 300,
    });

    const t0 = Date.now();
    await client.postJson('/dual-clock', { step: 1 });
    await client.patchJson('/dual-clock', { step: 2 });
    const postPlusPatchMs = Date.now() - t0;
    // PATCH runs immediately (~50ms gap) rather than waiting 300ms
    assert.ok(postPlusPatchMs < 240, `Expected POST+PATCH < 240ms, got ${postPlusPatchMs}ms`);

    await client.postJson('/dual-clock', { step: 3 });
    const twoPostsMs = Date.now() - t0;
    assert.ok(twoPostsMs >= 260, `Expected POST->POST >= 260ms, got ${twoPostsMs}ms`);
  });

  it('probes /rate_limit after repeated secondary rejections, triggers hourly pause, and recovers', async () => {
    hourlyTestAttempts = 0;
    rateLimitProbeCount = 0;
    let hourlyResetReceived: number | null = null;

    const client = new GitHubClient({
      apiBaseUrl: baseUrl,
      waitOnRateLimit: true,
      maxRateLimitRetries: 6,
      hourlyConfirmAttempts: 3,
      hourlyPauseMs: 80,
      secondaryBackoffSeconds: [0.02, 0.02],
      onHourlyRateLimit: (resetAtMs) => {
        hourlyResetReceived = resetAtMs;
      },
    });

    const res = await client.postJson<{ ok: boolean; attempts: number }>('/hourly-secondary', { step: 1 });
    assert.equal(res.ok, true);
    assert.equal(res.attempts, 4);
    assert.equal(rateLimitProbeCount, 1);
    assert.ok(hourlyResetReceived !== null && hourlyResetReceived > Date.now() - 1000);
  });

  it('waits out remembered hourly secondary block before sending POST without resetting timer', async () => {
    const blockedUntil = Date.now() + 140;
    const waitMessages: string[] = [];
    let onHourlyCalled = false;

    const client = new GitHubClient({
      apiBaseUrl: baseUrl,
      waitOnRateLimit: true,
      getHourlyBlockedUntil: () => (Date.now() < blockedUntil ? blockedUntil : null),
      onHourlyRateLimit: () => {
        onHourlyCalled = true;
      },
      onWait: (msg) => waitMessages.push(msg),
    });

    const res = await client.postJson<{ method: string; ts: number }>('/dual-clock', { remembered: true });
    assert.equal(res.method, 'POST');
    assert.ok(res.ts >= blockedUntil - 10, `Expected POST at/after ${blockedUntil}, got ${res.ts}`);
    assert.equal(onHourlyCalled, false);
    assert.ok(waitMessages.some((m) => /Remembered hourly secondary limit still active/i.test(m)));
  });

  it('periodically probes during hourly pause and resumes early once lifted', async () => {
    hourlyEarlyLiftAttempts = 0;
    const logs: string[] = [];
    let mutationSuccessCount = 0;
    let mutationsRecorded = 0;

    const t0 = Date.now();
    const client = new GitHubClient({
      apiBaseUrl: baseUrl,
      waitOnRateLimit: true,
      maxRateLimitRetries: 5,
      hourlyConfirmAttempts: 3,
      hourlyPauseMs: 15_000,
      hourlyProbeIntervalMs: 60,
      secondaryBackoffSeconds: [0.01, 0.01],
      onMutation: () => {
        mutationsRecorded += 1;
      },
      onMutationSuccess: () => {
        mutationSuccessCount += 1;
      },
      onLog: (msg) => logs.push(msg),
    });

    const res = await client.postJson<{ ok: boolean; attempts: number }>('/hourly-early-lift', { probe: true });
    const elapsedMs = Date.now() - t0;
    assert.equal(res.ok, true);
    assert.equal(res.attempts, 5);
    assert.ok(elapsedMs < 6_000, `Expected early probe lift well under 15000ms, got ${elapsedMs}ms`);
    assert.equal(mutationSuccessCount, 1);
    // 3 initial failed POSTs + 1 successful final probe POST (failed probe #4 must NOT inflate post count)
    assert.equal(mutationsRecorded, 4);
    assert.ok(logs.some((l) => /Hourly secondary limit lifted early/i.test(l)));
  });
});
