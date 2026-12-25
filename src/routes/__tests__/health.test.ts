import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../config/env', () => ({
  SERVER_URL: 'http://localhost:3001',
  API_KEY: 'test-api-key',
  BUILD_VERSION: 'test-version',
}));

import Fastify from 'fastify';
import { sharedSchemas } from '../../config/swagger';
import healthRoutes from '../../routes/health';

const redis = { status: 'ready', ping: vi.fn<() => Promise<string>>() };
const app = Fastify();

for (const schema of sharedSchemas) {
  app.addSchema(schema);
}
app.decorate('redis', redis as never);
app.register(healthRoutes);

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  redis.status = 'ready';
  redis.ping.mockReset().mockResolvedValue('PONG');
});

afterEach(() => {
  vi.useRealTimers();
});

const notReady = { status: 'not-ready', redis: 'error' };

describe('GET /health', () => {
  it('returns status 200 with status ok and numeric uptime', async () => {
    const response = await app.inject({ method: 'GET', url: '/health' });
    expect(response.statusCode).toBe(200);

    const body = response.json();
    expect(Object.keys(body)).toStrictEqual(['status', 'uptime']);
    expect(body.status).toBe('ok');
    expect(typeof body.uptime).toBe('number');
  });

  it('stays 200 when Redis is down', async () => {
    redis.status = 'reconnecting';
    redis.ping.mockRejectedValue(new Error('connection lost'));
    const response = await app.inject({ method: 'GET', url: '/health' });
    expect(response.statusCode).toBe(200);
    expect(response.json().status).toBe('ok');
  });
});

describe('GET /health/ready', () => {
  it('returns 200 when Redis answers the ping', async () => {
    const response = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toStrictEqual({ status: 'ready' });
  });

  it('returns 503 without error text when the ping rejects', async () => {
    redis.ping.mockRejectedValue(new Error('secret-host:6379 refused'));
    const response = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toStrictEqual(notReady);
  });

  it('returns 503 after 1 second when the ping never answers', async () => {
    redis.ping.mockReturnValue(new Promise(() => {}));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pending = app.inject({ method: 'GET', url: '/health/ready' }).then((r) => r);
    await vi.waitFor(() => expect(redis.ping).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(1000);
    const response = await pending;
    expect(response.statusCode).toBe(503);
    expect(response.json()).toStrictEqual(notReady);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('leaves no timer running after a ready answer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const response = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(response.statusCode).toBe(200);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('returns 503 without a ping while Redis is reconnecting', async () => {
    redis.status = 'reconnecting';
    const response = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toStrictEqual(notReady);
    expect(redis.ping).not.toHaveBeenCalled();
  });
});

describe('GET /health/version', () => {
  it('returns status 200 with deployment version', async () => {
    const response = await app.inject({ method: 'GET', url: '/health/version' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toStrictEqual({ version: 'test-version' });
  });
});
