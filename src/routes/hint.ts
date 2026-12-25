import * as Sentry from '@sentry/node';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { InputValidationError } from '../errors/inputValidationError';
import { ModelUnavailableError } from '../errors/modelUnavailableError';
import { PromptSizeError } from '../errors/promptSizeError';
import { generateFromGroq } from '../lib/groqClient';
import formatHintOutput from '../lib/formatHintOutput';
import buildPrompt from '../lib/promptBuilder';
import normalizeHintRequest from '../lib/normalizeHintRequest';
import { apiKeyAuthHook } from '../middleware/apiKeyAuth';
import type { HintRequestBody } from '../types/hint';

function countHint(outcome: 'success' | 'fallback' | 'error') {
  try {
    Sentry.metrics.count('socrates.hint', 1, { attributes: { outcome } });
  } catch {}
}

async function hintRoutes(fastify: FastifyInstance) {
  fastify.addHook('onRequest', apiKeyAuthHook);

  fastify.post<{ Body: HintRequestBody }>(
    '/hint',
    {
      schema: {
        description:
          'Generates an AI-powered pedagogical hint to help users with their coding challenges. Requires API key authentication via the X-API-Key header. Rate limited per user and globally.',
        tags: ['Hints'],
        security: [{ ApiKeyAuth: [] }],
        body: { $ref: 'HintRequest#' },
        response: {
          200: {
            description: 'Hint generated successfully',
            $ref: 'HintResponse#',
          },
          400: {
            description: 'Validation error - missing or invalid request fields',
            $ref: 'ValidationErrorResponse#',
          },
          401: {
            description: 'API key missing',
            $ref: 'ErrorResponse#',
          },
          403: {
            description: 'Invalid API key',
            $ref: 'ErrorResponse#',
          },
          429: {
            description: 'Rate limit exceeded',
            $ref: 'RateLimitErrorResponse#',
          },
          500: {
            description: 'Internal server error',
            $ref: 'ErrorResponse#',
          },
          502: {
            description: 'Non-retryable model provider failure',
            $ref: 'ErrorResponse#',
          },
        },
      },
    },
    async (request: FastifyRequest<{ Body: HintRequestBody }>, reply) => {
      try {
        const normalized = normalizeHintRequest(request.body);

        const built = buildPrompt(normalized);

        // Call Groq
        const result = await generateFromGroq({
          systemPrompt: built.systemPrompt,
          userPrompt: built.userPrompt,
          challengeType: built.challengeType,
          logger: request.log,
        });

        const formattedHint = formatHintOutput(result.hint);

        if (!formattedHint) {
          throw new ModelUnavailableError('Model returned an empty hint after formatting');
        }

        reply.header('X-Model-Used', result.model_used || 'unknown');
        reply.header('X-Model-Available', 'true');
        countHint('success');
        return reply.send({ hint: formattedHint, model_used: result.model_used });
      } catch (err: unknown) {
        if (err instanceof InputValidationError || err instanceof PromptSizeError) throw err;
        if (err instanceof ModelUnavailableError) {
          // Provide a graceful fallback hint rather than failing hard
          const fallbackHint =
            'The hint service is temporarily unavailable. Try validating syntax, checking nesting, and reading the failing test message.';
          reply.header('X-Model-Available', 'false');
          reply.header('X-Model-Used', 'fallback');
          countHint('fallback');
          request.log.warn({ err }, 'model unavailable, returning fallback hint');
          return reply.send({ hint: fallbackHint, model_used: 'fallback' });
        }
        countHint('error');
        throw err;
      }
    },
  );
}

export default hintRoutes;
