import { describe, expect, it, vi } from 'vitest';
import type Redis from 'ioredis';

vi.mock('../../config/env', () => ({
  API_KEY: 'test',
  GROQ_API_KEY: 'test',
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  BUILD_VERSION: 'test',
  PER_USER_LIMIT: 10,
  GLOBAL_LIMIT: 1000,
}));

vi.mock('@sentry/node', () => ({ metrics: { count: vi.fn() } }));

const Sentry = await import('@sentry/node');
const { rateLimiterHook } = await import('../rateLimiter');

function fakeRedis() {
  return {
    script: vi.fn().mockResolvedValue('deadbeef'),
    call: vi.fn(),
  } as unknown as Redis & { script: ReturnType<typeof vi.fn> };
}

describe('rateLimiterHook script load', () => {
  it('issues SCRIPT LOAD against every redis client passed in', async () => {
    const r1 = fakeRedis();
    const r2 = fakeRedis();

    rateLimiterHook({ redisClient: r1 });
    rateLimiterHook({ redisClient: r2 });

    // Both clients must see their own SCRIPT LOAD. Module-scope flags
    // would have skipped the second one and silently reused r1's SHA.
    await new Promise((resolve) => setImmediate(resolve));
    expect(r1.script).toHaveBeenCalledWith('load', expect.any(String));
    expect(r2.script).toHaveBeenCalledWith('load', expect.any(String));
  });
});

async function run(redis: Redis) {
  const request = { body: { userId: 'u' }, ip: '127.0.0.1', log: { warn: vi.fn() } };
  const reply = { header: vi.fn(), status: vi.fn() };
  const result = await rateLimiterHook({ redisClient: redis })(request as never, reply as never);
  return { result, reply };
}

describe('rateLimiterHook fail-open', () => {
  it('counts a request let through because Redis failed', async () => {
    vi.mocked(Sentry.metrics.count).mockReset();
    const redis = fakeRedis();
    vi.mocked(redis.call).mockRejectedValue(new Error('redis down'));

    const { result, reply } = await run(redis);

    expect(result).toBeUndefined();
    expect(reply.status).not.toHaveBeenCalled();
    expect(Sentry.metrics.count).toHaveBeenCalledExactlyOnceWith(
      'socrates.rate_limiter_fail_open',
      1,
    );
  });

  it('still lets the request through when the metric call throws', async () => {
    vi.mocked(Sentry.metrics.count)
      .mockReset()
      .mockImplementation(() => {
        throw new Error('metrics broke');
      });
    const redis = fakeRedis();
    vi.mocked(redis.call).mockRejectedValue(new Error('redis down'));

    const { result, reply } = await run(redis);

    expect(result).toBeUndefined();
    expect(reply.status).not.toHaveBeenCalled();
  });

  it('does not count when Redis answers', async () => {
    vi.mocked(Sentry.metrics.count).mockReset();
    const redis = fakeRedis();
    vi.mocked(redis.call).mockResolvedValue([1, 9, 1, 999]);

    await run(redis);

    expect(Sentry.metrics.count).not.toHaveBeenCalled();
  });
});
