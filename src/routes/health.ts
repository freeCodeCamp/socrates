import type { FastifyInstance } from 'fastify';
import { BUILD_VERSION } from '../config/env';

const READY_PING_TIMEOUT_MS = 1000;

async function redisReady(redis: FastifyInstance['redis']): Promise<boolean> {
  if (redis.status !== 'ready') return false;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      redis.ping(),
      new Promise((_resolve, reject) => {
        timer = setTimeout(reject, READY_PING_TIMEOUT_MS);
      }),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function healthRoutes(fastify: FastifyInstance) {
  fastify.get(
    '/health',
    {
      schema: {
        description: 'Returns the health status of the API process. Does not check dependencies.',
        tags: ['Health'],
        response: {
          200: {
            description: 'API is healthy',
            $ref: 'HealthResponse#',
          },
        },
      },
    },
    async (_request, reply) => {
      return reply.send({ status: 'ok', uptime: process.uptime() });
    },
  );

  fastify.get(
    '/health/ready',
    {
      schema: {
        description: 'Returns whether the API can reach Redis.',
        tags: ['Health'],
        response: {
          200: {
            description: 'API is ready',
            type: 'object',
            properties: {
              status: { type: 'string' },
            },
          },
          503: {
            description: 'API is not ready',
            type: 'object',
            properties: {
              status: { type: 'string' },
              redis: { type: 'string' },
            },
          },
        },
      },
    },
    async (_request, reply) => {
      if (await redisReady(fastify.redis)) {
        return reply.send({ status: 'ready' });
      }
      return reply.status(503).send({ status: 'not-ready', redis: 'error' });
    },
  );

  fastify.get(
    '/health/version',
    {
      schema: {
        description: 'Returns the deployment version of the API.',
        tags: ['Health'],
        response: {
          200: {
            type: 'object',
            properties: {
              version: { type: 'string' },
            },
          },
        },
      },
    },
    async (_request, reply) => {
      return reply.send({ version: BUILD_VERSION });
    },
  );
}

export default healthRoutes;
