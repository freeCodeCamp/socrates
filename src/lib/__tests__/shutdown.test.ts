import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@sentry/node', () => ({ close: vi.fn() }));

vi.mock('../../config/logger', () => ({ rootLogger: { info: vi.fn(), error: vi.fn() } }));

import * as Sentry from '@sentry/node';
import Fastify from 'fastify';
import { rootLogger } from '../../config/logger';
import { shutdown } from '../shutdown';

const steps: string[] = [];

const appThatCloses = (onClose: () => Promise<void>) => {
  const app = Fastify();

  app.addHook('onClose', async () => {
    steps.push('app closing');
    await onClose();
  });

  return app;
};

describe('shutdown', () => {
  beforeEach(() => {
    steps.length = 0;

    vi.mocked(rootLogger.error).mockImplementation(() => {
      steps.push('error logged');
    });

    vi.mocked(Sentry.close).mockImplementation(async () => {
      steps.push('sentry flushed');

      return true;
    });

    vi.spyOn(process, 'exit').mockImplementation((code) => {
      steps.push(`exit ${code}`);
      throw new Error('process exited');
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('closes the app, flushes Sentry, then exits', async () => {
    const app = appThatCloses(async () => {});

    await expect(shutdown(app, 'SIGTERM')).rejects.toThrow('process exited');

    expect(steps).toEqual(['app closing', 'sentry flushed', 'exit 0']);
  });

  it('flushes the shutdown error to Sentry when the app fails to close', async () => {
    const err = new Error('redis quit failed');
    const app = appThatCloses(() => Promise.reject(err));

    await expect(shutdown(app, 'SIGTERM')).rejects.toThrow('process exited');

    expect(steps).toEqual(['app closing', 'error logged', 'sentry flushed', 'exit 0']);
    expect(rootLogger.error).toHaveBeenCalledWith({ err }, 'shutdown error');
  });

  it('exits when the Sentry flush fails', async () => {
    vi.mocked(Sentry.close).mockRejectedValue(new Error('flush failed'));
    const app = appThatCloses(async () => {});

    await expect(shutdown(app, 'SIGTERM')).rejects.toThrow('process exited');

    expect(steps).toEqual(['app closing', 'error logged', 'exit 0']);
  });
});
