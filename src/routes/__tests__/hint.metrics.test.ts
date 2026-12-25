import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../config/env', () => ({
  API_KEY: 'test-api-key',
  NODE_ENV: 'test',
  SERVER_URL: 'http://localhost:3001',
}));

vi.mock('@sentry/node', () => ({ metrics: { count: vi.fn() } }));

vi.mock('../../lib/groqClient', () => ({ generateFromGroq: vi.fn() }));

import * as Sentry from '@sentry/node';
import Fastify, { type FastifyInstance } from 'fastify';
import { sharedSchemas } from '../../config/swagger';
import { validationConfig } from '../../config/validation';
import { GroqApiError } from '../../errors/groqApiError';
import { InputValidationError } from '../../errors/inputValidationError';
import { ModelUnavailableError } from '../../errors/modelUnavailableError';
import { PromptSizeError } from '../../errors/promptSizeError';
import { generateFromGroq } from '../../lib/groqClient';
import { errorHandler } from '../../middleware/errorHandler';
import hintRoutes from '../hint';

const logLines: string[] = [];
const count = vi.mocked(Sentry.metrics.count);
let app: FastifyInstance;

const validBody = {
  userId: 'user-123',
  challengeType: 'javascript',
  description: 'Write a function',
  userInput: 'function sum(a, b) { return a + b; }',
  hints: [{ text: 'Expected a return value', failed: true }],
};

const postHint = () => app.inject({ method: 'POST', url: '/hint', payload: validBody });

const outcome = (value: string) => ['socrates.hint', 1, { attributes: { outcome: value } }];

const fallbackWarnings = () =>
  logLines
    .map((line) => JSON.parse(line) as { level: number; msg: string })
    .filter((entry) => entry.level === 40 && entry.msg.includes('fallback'));

beforeAll(async () => {
  app = Fastify({
    ajv: validationConfig,
    logger: { level: 'warn', stream: { write: (line: string) => void logLines.push(line) } },
  });
  for (const schema of sharedSchemas) app.addSchema(schema);
  app.setErrorHandler(errorHandler);
  app.register(hintRoutes);
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  logLines.length = 0;
  count.mockReset();
  vi.mocked(generateFromGroq)
    .mockReset()
    .mockResolvedValue({ hint: 'test hint', model_used: 'test-model' });
});

describe('POST /hint metrics', () => {
  it('counts a real hint as success', async () => {
    await postHint();
    expect(count.mock.calls).toStrictEqual([outcome('success')]);
    expect(fallbackWarnings()).toHaveLength(0);
  });

  it('counts a fallback and logs one warning', async () => {
    vi.mocked(generateFromGroq).mockRejectedValue(new ModelUnavailableError('circuit open'));
    await postHint();
    expect(count.mock.calls).toStrictEqual([outcome('fallback')]);
    expect(fallbackWarnings()).toHaveLength(1);
  });

  it('counts a rethrown provider failure as error', async () => {
    vi.mocked(generateFromGroq).mockRejectedValue(
      new GroqApiError('Model provider request failed', 502, undefined, 401),
    );
    const response = await postHint();
    expect(response.statusCode).toBe(502);
    expect(count.mock.calls).toStrictEqual([outcome('error')]);
  });

  it.each([
    ['an input validation error', new InputValidationError('bad input')],
    ['a too large prompt', new PromptSizeError('prompt too large')],
  ])('does not count %s', async (_name, error) => {
    vi.mocked(generateFromGroq).mockRejectedValue(error);
    const response = await postHint();
    expect(response.statusCode).toBe(400);
    expect(count).not.toHaveBeenCalled();
  });

  it.each([
    ['a real hint', () => Promise.resolve({ hint: 'test hint', model_used: 'test-model' }), 200],
    ['a fallback', () => Promise.reject(new ModelUnavailableError('circuit open')), 200],
    ['a provider failure', () => Promise.reject(new GroqApiError('provider failed', 502)), 502],
  ])('keeps the reply to %s when the metric call throws', async (_name, groq, status) => {
    vi.mocked(generateFromGroq).mockImplementation(groq);
    const expected = await postHint();
    count.mockImplementation(() => {
      throw new Error('metrics broke');
    });
    const response = await postHint();
    expect(response.statusCode).toBe(status);
    expect(response.json()).toStrictEqual(expected.json());
  });
});
