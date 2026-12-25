import * as Sentry from '@sentry/node';
import type { FastifyInstance } from 'fastify';
import { rootLogger } from '../config/logger';

const SENTRY_FLUSH_TIMEOUT_MS = 2000;

export async function shutdown(app: Pick<FastifyInstance, 'close'>, signal: string): Promise<void> {
  rootLogger.info({ signal }, 'shutting down');

  try {
    await app.close();
  } catch (err) {
    rootLogger.error({ err }, 'shutdown error');
  }

  try {
    await Sentry.close(SENTRY_FLUSH_TIMEOUT_MS);
  } catch (err) {
    rootLogger.error({ err }, 'Sentry.close failed during shutdown');
  } finally {
    process.exit(0);
  }
}
