import { z } from 'zod';

import { QuizGenerationError } from './errors';
import { buildOpenRouterQuizPrompt } from './prompt';
import type {
  GenerateQuizRequest,
  GeneratedQuiz,
  QuizGenerationErrorCode,
  QuizGenerator,
} from './types';
import {
  makeOpenRouterQuizJsonSchema,
  parseGeneratedQuiz,
  parseGenerateQuizRequest,
} from './validation';

export const OPENROUTER_CHAT_COMPLETIONS_URL =
  'https://openrouter.ai/api/v1/chat/completions';

const DEFAULT_TIMEOUT_MS = 90_000;
const DEFAULT_MAX_RESPONSE_BYTES = 1_048_576;
const MAX_RETRY_AFTER_SECONDS = 3_600;

export interface CreateOpenRouterQuizGeneratorOptions {
  readonly fetch?: typeof globalThis.fetch;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}

interface ParsedGeneratorOptions {
  readonly fetch: typeof globalThis.fetch;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
}

const generatorOptionsSchema = z.strictObject({
  fetch: z
    .custom<typeof globalThis.fetch>((value) => typeof value === 'function')
    .optional(),
  timeoutMs: z.number().int().min(10).max(300_000).optional(),
  maxResponseBytes: z.number().int().min(1_024).max(10_485_760).optional(),
});

const providerErrorSchema = z.object({
  code: z.number().int(),
  message: z.string(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

const providerErrorEnvelopeSchema = z.object({
  error: providerErrorSchema,
});

const choiceProviderErrorEnvelopeSchema = z.object({
  choices: z
    .array(
      z.object({
        finish_reason: z.literal('error'),
        error: providerErrorSchema,
      }),
    )
    .min(1),
});

const chatCompletionEnvelopeSchema = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({
          content: z.string(),
        }),
        finish_reason: z.string().nullable().optional(),
      }),
    )
    .min(1),
});

const contentLengthSchema = z
  .string()
  .regex(/^\d+$/u)
  .transform((value) => Number(value))
  .refine(Number.isSafeInteger);

const retryAfterSecondsSchema = z
  .string()
  .regex(/^\d+(?:\.\d+)?$/u)
  .transform((value) => Number(value))
  .refine((value) => Number.isFinite(value) && value > 0);

function invalidGeneratorOptions(): never {
  throw new QuizGenerationError('Quiz generator options are invalid', {
    code: 'INVALID_GENERATION_INPUT',
    classification: 'configuration',
    retryable: false,
  });
}

function parseGeneratorOptions(
  options: CreateOpenRouterQuizGeneratorOptions,
): ParsedGeneratorOptions {
  const parsed = generatorOptionsSchema.safeParse(options);
  if (!parsed.success) {
    invalidGeneratorOptions();
  }
  return Object.freeze({
    fetch: parsed.data.fetch ?? globalThis.fetch,
    timeoutMs: parsed.data.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxResponseBytes:
      parsed.data.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
  });
}

function parseRetryAfter(headers: Headers): number | undefined {
  const value = headers.get('retry-after');
  if (value === null) {
    return undefined;
  }

  const seconds = retryAfterSecondsSchema.safeParse(value.trim());
  if (seconds.success) {
    return Math.min(Math.ceil(seconds.data), MAX_RETRY_AFTER_SECONDS);
  }

  const date = Date.parse(value);
  if (!Number.isFinite(date)) {
    return undefined;
  }
  const deltaSeconds = Math.ceil((date - Date.now()) / 1_000);
  if (deltaSeconds <= 0) {
    return undefined;
  }
  return Math.min(deltaSeconds, MAX_RETRY_AFTER_SECONDS);
}

interface ErrorDefinition {
  readonly code: QuizGenerationErrorCode;
  readonly message: string;
  readonly classification: 'configuration' | 'transient';
  readonly retryable: boolean;
}

function definitionForProviderStatus(status: number): ErrorDefinition {
  switch (status) {
    case 401:
      return {
        code: 'OPENROUTER_AUTHENTICATION_FAILED',
        message: 'OpenRouter rejected the API credential',
        classification: 'configuration',
        retryable: false,
      };
    case 402:
      return {
        code: 'OPENROUTER_INSUFFICIENT_CREDITS',
        message: 'OpenRouter account has insufficient credits',
        classification: 'configuration',
        retryable: false,
      };
    case 403:
      return {
        code: 'OPENROUTER_FORBIDDEN',
        message: 'OpenRouter denied the request',
        classification: 'configuration',
        retryable: false,
      };
    case 408:
    case 504:
      return {
        code: 'OPENROUTER_TIMEOUT',
        message: 'OpenRouter request timed out',
        classification: 'transient',
        retryable: true,
      };
    case 429:
      return {
        code: 'OPENROUTER_RATE_LIMITED',
        message: 'OpenRouter rate limit was reached',
        classification: 'transient',
        retryable: true,
      };
    case 500:
    case 502:
    case 503:
      return {
        code: 'OPENROUTER_UNAVAILABLE',
        message: 'OpenRouter is temporarily unavailable',
        classification: 'transient',
        retryable: true,
      };
    default:
      if (status >= 500) {
        return {
          code: 'OPENROUTER_UNAVAILABLE',
          message: 'OpenRouter is temporarily unavailable',
          classification: 'transient',
          retryable: true,
        };
      }
      return {
        code: 'OPENROUTER_MODEL_CONFIGURATION_ERROR',
        message: 'OpenRouter rejected the model or request configuration',
        classification: 'configuration',
        retryable: false,
      };
  }
}

function providerError(status: number, headers: Headers): QuizGenerationError {
  const definition = definitionForProviderStatus(status);
  const retryAfterSeconds =
    status === 429 || status === 503 ? parseRetryAfter(headers) : undefined;
  return new QuizGenerationError(definition.message, {
    code: definition.code,
    classification: definition.classification,
    retryable: definition.retryable,
    ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
  });
}

function responseTooLarge(): QuizGenerationError {
  return new QuizGenerationError('OpenRouter response exceeds the safe limit', {
    code: 'OPENROUTER_RESPONSE_TOO_LARGE',
    classification: 'configuration',
    retryable: false,
  });
}

async function readBoundedResponseBody(
  response: Response,
  maximumBytes: number,
  abortController: AbortController,
): Promise<string> {
  const declaredLength = response.headers.get('content-length');
  if (declaredLength !== null) {
    const parsedLength = contentLengthSchema.safeParse(declaredLength);
    if (parsedLength.success && parsedLength.data > maximumBytes) {
      abortController.abort();
      throw responseTooLarge();
    }
  }

  if (response.body === null) {
    return '';
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let totalBytes = 0;
  let text = '';

  let result = await reader.read();
  while (!result.done) {
    totalBytes += result.value.byteLength;
    if (totalBytes > maximumBytes) {
      abortController.abort();
      throw responseTooLarge();
    }
    text += decoder.decode(result.value, { stream: true });
    result = await reader.read();
  }

  return text + decoder.decode();
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new QuizGenerationError('OpenRouter returned malformed JSON', {
      code: 'OPENROUTER_INVALID_RESPONSE',
      classification: 'configuration',
      retryable: false,
    });
  }
}

function parseQuizFromResponse(
  responseBody: string,
  request: GenerateQuizRequest,
  headers: Headers,
): GeneratedQuiz {
  const envelope: unknown = parseJson(responseBody);
  const embeddedError = providerErrorEnvelopeSchema.safeParse(envelope);
  if (embeddedError.success) {
    throw providerError(embeddedError.data.error.code, headers);
  }
  const choiceError = choiceProviderErrorEnvelopeSchema.safeParse(envelope);
  if (choiceError.success) {
    const [choice] = choiceError.data.choices;
    if (choice !== undefined) {
      throw providerError(choice.error.code, headers);
    }
  }

  const completion = chatCompletionEnvelopeSchema.safeParse(envelope);
  if (!completion.success) {
    throw new QuizGenerationError(
      'OpenRouter returned an invalid completion envelope',
      {
        code: 'OPENROUTER_INVALID_RESPONSE',
        classification: 'configuration',
        retryable: false,
      },
    );
  }

  const [choice] = completion.data.choices;
  if (choice === undefined) {
    throw new QuizGenerationError('OpenRouter returned no completion', {
      code: 'OPENROUTER_INVALID_RESPONSE',
      classification: 'configuration',
      retryable: false,
    });
  }
  return parseGeneratedQuiz(parseJson(choice.message.content), request.context);
}

function makeRequestBody(request: GenerateQuizRequest): string {
  const prompt = buildOpenRouterQuizPrompt(request.context);
  return JSON.stringify({
    model: request.context.configuration.ai.model,
    messages: [
      { role: 'system', content: prompt.system },
      { role: 'user', content: prompt.user },
    ],
    n: 1,
    stream: false,
    provider: { require_parameters: true, data_collection: 'deny' },
    response_format: {
      type: 'json_schema',
      json_schema: {
        name: 'cognitive_review_quiz',
        strict: true,
        schema: makeOpenRouterQuizJsonSchema(
          request.context.configuration.quiz.questions,
        ),
      },
    },
  });
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException
    ? error.name === 'AbortError'
    : error instanceof Error && error.name === 'AbortError';
}

class OpenRouterQuizGenerator implements QuizGenerator {
  readonly #options: ParsedGeneratorOptions;

  constructor(options: ParsedGeneratorOptions) {
    this.#options = options;
  }

  async generate(request: GenerateQuizRequest): Promise<GeneratedQuiz> {
    const parsedRequest = parseGenerateQuizRequest(request);
    const abortController = new AbortController();
    const timeout = setTimeout(() => {
      abortController.abort();
    }, this.#options.timeoutMs);

    try {
      const response = await this.#options.fetch(
        OPENROUTER_CHAT_COMPLETIONS_URL,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${parsedRequest.apiKey}`,
            'content-type': 'application/json',
          },
          body: makeRequestBody(parsedRequest),
          signal: abortController.signal,
        },
      );
      if (!response.ok) {
        throw providerError(response.status, response.headers);
      }
      const responseBody = await readBoundedResponseBody(
        response,
        this.#options.maxResponseBytes,
        abortController,
      );
      return parseQuizFromResponse(
        responseBody,
        parsedRequest,
        response.headers,
      );
    } catch (error: unknown) {
      if (error instanceof QuizGenerationError) {
        throw error;
      }
      if (abortController.signal.aborted || isAbortError(error)) {
        throw new QuizGenerationError('OpenRouter request timed out', {
          code: 'OPENROUTER_TIMEOUT',
          classification: 'transient',
          retryable: true,
        });
      }
      throw new QuizGenerationError('OpenRouter request failed', {
        code: 'OPENROUTER_UNAVAILABLE',
        classification: 'transient',
        retryable: true,
      });
    } finally {
      clearTimeout(timeout);
    }
  }
}

export function createOpenRouterQuizGenerator(
  options: CreateOpenRouterQuizGeneratorOptions = {},
): QuizGenerator {
  return new OpenRouterQuizGenerator(parseGeneratorOptions(options));
}
