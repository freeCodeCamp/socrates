import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

type SentItem = [{ type: string }, Record<string, unknown>];

const { envelopes } = vi.hoisted(() => {
  Object.assign(process.env, {
    NODE_ENV: 'production',
    API_KEY: 'test-api-key',
    GROQ_API_KEY: 'test-groq-key',
    SENTRY_DSN: 'https://public@sentry.invalid/1',
    SENTRY_ENVIRONMENT: 'test',
    SENTRY_TRACES_SAMPLE_RATE: '1',
  });
  return { envelopes: [] as unknown[] };
});

vi.mock('@sentry/node', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@sentry/node')>();
  return {
    ...actual,
    init: (options: Parameters<typeof actual.init>[0]) =>
      actual.init({
        ...options,
        transport: () => ({
          send: async (envelope) => {
            envelopes.push(envelope);
            return {};
          },
          flush: async () => true,
        }),
      }),
  };
});

import '../instrument';
import { close, flush, setupFastifyErrorHandler } from '@sentry/node';
import Fastify from 'fastify';
import { sharedSchemas } from '../config/swagger';
import { validationConfig } from '../config/validation';
import { errorHandler } from '../middleware/errorHandler';
import hintRoutes from '../routes/hint';

const MARKER = 'learner-code-marker-7f3a';
const realFetch = globalThis.fetch;
const app = Fastify({ logger: false, ajv: validationConfig });

function sentPayloads(type: string) {
  return envelopes
    .flatMap((envelope) => (envelope as [unknown, SentItem[]])[1])
    .filter(([header]) => header.type === type)
    .map(([, payload]) => payload);
}

beforeAll(async () => {
  vi.stubGlobal('fetch', async () => new Response('{}', { status: 400 }));
  setupFastifyErrorHandler(app);
  for (const schema of sharedSchemas) app.addSchema(schema);
  app.setErrorHandler(errorHandler);
  app.register(hintRoutes);
  const address = await app.listen({ port: 0, host: '127.0.0.1' });

  const response = await realFetch(`${address}/hint`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'test-api-key' },
    body: JSON.stringify({
      userId: 'user-123',
      challengeType: 'javascript',
      description: `Write a function ${MARKER}`,
      userInput: `const answer = '${MARKER}';`,
      seed: `// ${MARKER}`,
      hints: [{ text: `Expected ${MARKER}`, failed: true }],
    }),
  });
  expect(response.status).toBe(502);
  await flush(2000);
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await app.close();
  await close(2000);
});

describe('Sentry request body capture', () => {
  it('sends the error event of POST /hint without the request body', () => {
    const events = sentPayloads('event');
    expect(events).not.toHaveLength(0);
    for (const event of events) {
      expect(event.request).toMatchObject({ method: 'POST' });
      expect(JSON.stringify(event.request)).not.toContain(MARKER);
      expect(JSON.stringify(event.contexts)).not.toContain(MARKER);
    }
  });

  it('sends the transaction of POST /hint without the request body', () => {
    const transactions = sentPayloads('transaction');
    expect(transactions.map(({ transaction }) => transaction)).toContain('POST /hint');
    for (const transaction of transactions) {
      expect(JSON.stringify(transaction)).not.toContain(MARKER);
    }
  });
});
