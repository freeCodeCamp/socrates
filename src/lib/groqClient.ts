import * as Sentry from '@sentry/node';
import {
  GROQ_API_KEY,
  GROQ_BACKOFF_BASE_MS,
  GROQ_EMPTY_RESPONSE_RETRIES,
  GROQ_MAX_RETRIES,
  GROQ_MAX_TOKENS,
  GROQ_MAX_TOKENS_RETRY,
  GROQ_MODEL,
  GROQ_TIMEOUT_MS,
  MODEL_CB_COOLDOWN_MS,
  MODEL_CB_FAILURES,
} from '../config/env';
import { type Logger, rootLogger } from '../config/logger';
import { GroqApiError, HttpError } from '../errors/groqApiError';
import { ModelUnavailableError } from '../errors/modelUnavailableError';
import { CHALLENGE_TYPES, type ChallengeType } from '../types/hint';

export interface GroqRequestOptions {
  systemPrompt: string;
  userPrompt: string;
  challengeType?: ChallengeType;
  logger?: Logger;
}

export interface GroqResponse {
  hint: string;
  model_used: string;
}

const GROQ_API_URL = 'https://api.groq.com/openai/v1/chat/completions';

interface GroqErrorBody {
  error?: { code?: string };
}

interface ChatCompletion {
  model?: string;
  choices?: { message?: { content?: unknown } }[];
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    prompt_tokens_details?: { cached_tokens?: number };
  };
}

export function selectModel(challengeType?: ChallengeType): string {
  if (!challengeType) {
    return GROQ_MODEL;
  }
  // Dynamically check for GROQ_MODEL_<CHALLENGE_TYPE> env var
  const envVarName = `GROQ_MODEL_${challengeType.toUpperCase()}`;
  const typeSpecificModel = process.env[envVarName];
  return typeSpecificModel || GROQ_MODEL;
}

export interface ModelConfig {
  defaultModel: string;
  models: Record<ChallengeType, string>;
}

export function resolvedModelConfig(): ModelConfig {
  return {
    defaultModel: selectModel(),
    models: Object.fromEntries(CHALLENGE_TYPES.map((type) => [type, selectModel(type)])) as Record<
      ChallengeType,
      string
    >,
  };
}

// Circuit breaker state interface
interface CircuitBreaker {
  failures: number;
  openedUntil: number;
}

const circuitBreaker: CircuitBreaker = { failures: 0, openedUntil: 0 };

interface GroqApiCallOptions {
  systemPrompt: string;
  userPrompt: string;
  challengeType?: ChallengeType;
  maxTokens: number;
}

interface GroqApiResult {
  hint: string;
  model_used: string;
  completionTokens?: number;
}

/**
 * Makes a single API call to Groq with retry logic for transient errors.
 * Returns the result or throws an error.
 */
async function makeGroqApiCall(
  options: GroqApiCallOptions,
  cb: CircuitBreaker,
  logger: Logger,
): Promise<GroqApiResult> {
  const { systemPrompt, userPrompt, challengeType, maxTokens } = options;
  let lastError: Error | null = null;

  const maxRetries = GROQ_MAX_RETRIES();
  const requestModel = selectModel(challengeType);
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await Sentry.startSpan(
        {
          name: `chat ${requestModel}`,
          op: 'gen_ai.chat',
          attributes: {
            'gen_ai.operation.name': 'chat',
            'gen_ai.provider.name': 'groq',
            'gen_ai.request.model': requestModel,
            'gen_ai.request.max_tokens': maxTokens,
            'gen_ai.request.attempt': attempt,
            challenge_type: challengeType ?? 'unknown',
          },
        },
        async (span) => {
          const res = await fetch(GROQ_API_URL, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${GROQ_API_KEY}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              model: requestModel,
              messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userPrompt },
              ],
              max_tokens: maxTokens,
              temperature: 0.5,
            }),
            signal: AbortSignal.timeout(GROQ_TIMEOUT_MS()),
          });
          if (!res.ok) {
            const body = (await res.json().catch(() => undefined)) as GroqErrorBody | undefined;
            throw new HttpError(res.status, body?.error?.code);
          }

          const data = (await res.json()) as ChatCompletion;
          const content = data.choices?.[0]?.message?.content;
          const hint = typeof content === 'string' ? content.trim() : '';
          const model_used = data.model || GROQ_MODEL;
          const completionTokens = data.usage?.completion_tokens;

          // Log token usage and cache metrics for cost monitoring
          if (data.usage) {
            const cachedTokens = data.usage.prompt_tokens_details?.cached_tokens || 0;
            const cacheHitRate =
              data.usage.prompt_tokens > 0
                ? ((cachedTokens / data.usage.prompt_tokens) * 100).toFixed(1)
                : '0.0';

            span.setAttributes({
              'gen_ai.response.model': model_used,
              'gen_ai.usage.input_tokens': data.usage.prompt_tokens,
              'gen_ai.usage.output_tokens': data.usage.completion_tokens,
              'gen_ai.usage.total_tokens': data.usage.total_tokens,
              'gen_ai.usage.input_tokens.cached': cachedTokens,
              'gen_ai.usage.cache_hit_rate': Number(cacheHitRate),
            });

            logger.info(
              {
                model: model_used,
                challengeType: challengeType || 'unknown',
                promptTokens: data.usage.prompt_tokens,
                cachedTokens,
                cacheHitRate: `${cacheHitRate}%`,
                completionTokens: data.usage.completion_tokens,
                totalTokens: data.usage.total_tokens,
                maxTokensUsed: maxTokens,
              },
              'groq token usage',
            );
          }

          span.setAttribute('gen_ai.response.outcome', hint ? 'success' : 'empty');

          // An empty HTTP response is not a usable model success. Preserve
          // the failure count until generateFromGroq either gets a real hint
          // or records one exhausted empty-response failure.
          if (hint) cb.failures = 0;

          return { hint, model_used, completionTokens };
        },
      );
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));

      if (isNonRetryable(lastError)) {
        handleNonRetryableError(lastError, logger);
        throw new GroqApiError('Model provider request failed', 502, lastError, lastError.status);
      }

      logger.warn({ attempt, maxRetries, err: lastError }, 'groq request failed');

      // Exponential backoff with jitter
      if (attempt < maxRetries) {
        const backoff = Math.min(GROQ_BACKOFF_BASE_MS() * 2 ** attempt, 5000);
        const jitter = Math.floor(Math.random() * 200);
        await new Promise((resolve) => setTimeout(resolve, backoff + jitter));
      }
    }
  }

  // All retries failed - handle circuit breaker
  const finalError = lastError || new Error('Groq generate failed');
  if (isModelOutputError(finalError)) {
    logger.warn({ err: finalError }, 'groq output unparseable after all retries');
  } else {
    handleAllRetriesFailed(finalError, cb, logger);
  }
  throw new ModelUnavailableError('Groq unavailable after exhausting retries');
}

export async function generateFromGroq(options: GroqRequestOptions): Promise<GroqResponse> {
  const { systemPrompt, userPrompt, challengeType } = options;
  const logger = options.logger ?? rootLogger;
  const now = Date.now();

  const cb = circuitBreaker;

  if (cb.openedUntil && cb.openedUntil > now) {
    throw new ModelUnavailableError('Model circuit breaker is open');
  }

  const initialMaxTokens = GROQ_MAX_TOKENS();
  const retryMaxTokens = GROQ_MAX_TOKENS_RETRY();
  const emptyResponseRetries = GROQ_EMPTY_RESPONSE_RETRIES();

  // First attempt with standard max_tokens
  const result = await makeGroqApiCall(
    { systemPrompt, userPrompt, challengeType, maxTokens: initialMaxTokens },
    cb,
    logger,
  );

  // If we got a non-empty response, return it
  if (result.hint.length > 0) {
    return { hint: result.hint, model_used: result.model_used };
  }

  // Empty response detected - retry with higher max_tokens
  logger.warn(
    {
      initialMaxTokens,
      retryMaxTokens,
      completionTokens: result.completionTokens,
      challengeType: challengeType || 'unknown',
    },
    'groq returned empty response, retrying with higher max_tokens',
  );

  for (let emptyRetry = 1; emptyRetry <= emptyResponseRetries; emptyRetry++) {
    const retryResult = await makeGroqApiCall(
      { systemPrompt, userPrompt, challengeType, maxTokens: retryMaxTokens },
      cb,
      logger,
    );

    if (retryResult.hint.length > 0) {
      logger.info(
        {
          emptyRetryAttempt: emptyRetry,
          retryMaxTokens,
          challengeType: challengeType || 'unknown',
        },
        'groq retry with higher max_tokens succeeded',
      );
      return { hint: retryResult.hint, model_used: retryResult.model_used };
    }

    logger.warn(
      {
        emptyRetry,
        emptyResponseRetries,
        retryMaxTokens,
        completionTokens: retryResult.completionTokens,
        challengeType: challengeType || 'unknown',
      },
      'groq empty response retry still returned empty',
    );
  }

  handleAllRetriesFailed(
    new Error('Groq returned an empty response after all retries'),
    cb,
    logger,
    'groq returned empty response after all retries',
  );
  throw new ModelUnavailableError('Groq returned an empty response after all retries');
}

function isModelOutputError(err: Error): boolean {
  return err instanceof HttpError && err.status === 400 && err.code === 'output_parse_failed';
}

function isNonRetryable(err: Error): err is HttpError {
  return (
    err instanceof HttpError && err.status < 500 && err.status !== 429 && !isModelOutputError(err)
  );
}

function handleNonRetryableError(err: Error, logger: Logger): void {
  logger.error({ err }, 'non-retryable groq error');

  // Don't increment circuit breaker for non-retryable errors (authentication, bad request, etc.)
  // These are application/configuration issues, not service availability issues
}

function handleAllRetriesFailed(
  err: Error,
  cb: { failures: number; openedUntil: number },
  logger: Logger,
  message = 'all groq retry attempts failed',
): void {
  logger.warn({ err }, message);

  // Increment failure count and possibly open circuit breaker
  cb.failures = (cb.failures || 0) + 1;
  if (cb.failures >= MODEL_CB_FAILURES) {
    cb.openedUntil = Date.now() + MODEL_CB_COOLDOWN_MS;
    cb.failures = 0;
    logger.warn(
      { openedUntil: new Date(cb.openedUntil).toISOString() },
      'groq circuit breaker opened',
    );
  }
}

export default generateFromGroq;
