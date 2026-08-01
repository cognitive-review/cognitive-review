import { z } from 'zod';

import {
  RuntimeConfigurationError,
  issuesFromZodError,
  type ConfigurationParseResult,
} from './errors';
import {
  DEFAULT_REPOSITORY_ANALYSIS_LIMITS,
  MAX_REPOSITORY_ANALYSIS_FILES,
  type RepositoryAnalysisLimits,
} from './repository-analysis';
import { OPENROUTER_MODEL_ID_MAX_LENGTH } from './openrouter';

export const DEFAULT_OPENROUTER_MODEL = 'anthropic/claude-sonnet-4';

const requiredSecret = (name: string, minimumLength = 1) =>
  z.preprocess(
    (value) => value ?? '',
    z.string().superRefine((value, context) => {
      if (value.trim().length === 0) {
        context.addIssue({
          code: 'custom',
          message: `${name} is required`,
        });
        return;
      }

      if (value.length < minimumLength) {
        context.addIssue({
          code: 'custom',
          message: `${name} must contain at least ${String(minimumLength)} characters`,
        });
      }
    }),
  );

const optionalSecret = z.preprocess(
  (value) =>
    typeof value === 'string' && value.trim().length === 0 ? undefined : value,
  z.string().optional(),
);

const appUrlSchema = z
  .url('APP_URL must be a valid URL')
  .max(2_048, 'APP_URL must contain at most 2048 characters')
  .refine((value) => /^https?:\/\//i.test(value), {
    message: 'APP_URL must use http or https',
  })
  .refine(
    (value) => {
      if (!URL.canParse(value)) {
        return true;
      }
      const url = new URL(value);
      return (
        url.protocol === 'https:' ||
        (url.protocol === 'http:' &&
          ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
      );
    },
    {
      message: 'APP_URL must use HTTPS unless it is a loopback development URL',
    },
  )
  .refine(
    (value) => {
      if (!URL.canParse(value)) {
        return true;
      }
      const url = new URL(value);
      return url.username.length === 0 && url.password.length === 0;
    },
    {
      message: 'APP_URL must not contain credentials',
    },
  );

const databaseUrlSchema = z
  .url('DATABASE_URL must be a valid URL')
  .refine((value) => /^postgres(?:ql)?:\/\//i.test(value), {
    message: 'DATABASE_URL must use postgres or postgresql',
  });

const githubPrivateKeySchema = requiredSecret('GITHUB_PRIVATE_KEY')
  .transform((value) => value.replaceAll('\\n', '\n'))
  .refine(
    (value) =>
      /^-----BEGIN (?:RSA )?PRIVATE KEY-----\n[\s\S]+\n-----END (?:RSA )?PRIVATE KEY-----$/.test(
        value.trim(),
      ),
    'GITHUB_PRIVATE_KEY must be a PEM-encoded private key',
  );

const positiveIntegerEnvironmentVariable = (
  defaultValue: number,
  maximumValue = Number.MAX_SAFE_INTEGER,
) =>
  z.preprocess((value) => {
    if (value === undefined || value === '') {
      return undefined;
    }

    if (typeof value === 'string' && /^\d+$/.test(value)) {
      return Number(value);
    }

    return value;
  }, z.number().int().positive().max(maximumValue).default(defaultValue));

const requiredPositiveSafeIntegerEnvironmentVariable = (name: string) =>
  z.preprocess(
    (value) => {
      if (typeof value === 'string' && /^\d+$/.test(value)) {
        return Number(value);
      }

      return value;
    },
    z
      .number({ error: `${name} must be a positive safe integer` })
      .int()
      .positive()
      .max(Number.MAX_SAFE_INTEGER),
  );

const nodeEnvironmentSchema = z.preprocess(
  (value) =>
    typeof value === 'string' && value.trim().length === 0 ? undefined : value,
  z.enum(['development', 'test', 'production']).default('development'),
);

const commonRuntimeEnvironmentShape = {
  NODE_ENV: nodeEnvironmentSchema,
  PORT: positiveIntegerEnvironmentVariable(3000, 65_535),
  DATABASE_URL: databaseUrlSchema,
  APP_URL: appUrlSchema,
  SESSION_SECRET: requiredSecret('SESSION_SECRET', 32),
  GITHUB_APP_ID:
    requiredPositiveSafeIntegerEnvironmentVariable('GITHUB_APP_ID'),
  GITHUB_CLIENT_ID: requiredSecret('GITHUB_CLIENT_ID'),
  GITHUB_CLIENT_SECRET: requiredSecret('GITHUB_CLIENT_SECRET'),
  GITHUB_PRIVATE_KEY: githubPrivateKeySchema,
  GITHUB_WEBHOOK_SECRET: requiredSecret('GITHUB_WEBHOOK_SECRET'),
  DEFAULT_OPENROUTER_MODEL: z.preprocess(
    (value) =>
      typeof value === 'string' && value.trim().length === 0
        ? undefined
        : value,
    z
      .string()
      .trim()
      .min(1)
      .max(OPENROUTER_MODEL_ID_MAX_LENGTH)
      .default(DEFAULT_OPENROUTER_MODEL),
  ),
  MAX_DIFF_CHARACTERS: positiveIntegerEnvironmentVariable(
    DEFAULT_REPOSITORY_ANALYSIS_LIMITS.maxDiffCharacters,
  ),
  MAX_FILES: positiveIntegerEnvironmentVariable(
    DEFAULT_REPOSITORY_ANALYSIS_LIMITS.maxFiles,
    MAX_REPOSITORY_ANALYSIS_FILES,
  ),
  MAX_TOTAL_SOURCE_CHARACTERS: positiveIntegerEnvironmentVariable(
    DEFAULT_REPOSITORY_ANALYSIS_LIMITS.maxTotalSourceCharacters,
  ),
};

const saasRuntimeEnvironmentSchema = z.object({
  ...commonRuntimeEnvironmentShape,
  DEPLOYMENT_MODE: z.literal('saas'),
  ENCRYPTION_MASTER_KEY: requiredSecret('ENCRYPTION_MASTER_KEY', 32),
  OPENROUTER_API_KEY: optionalSecret,
});

const selfHostedRuntimeEnvironmentSchema = z.object({
  ...commonRuntimeEnvironmentShape,
  DEPLOYMENT_MODE: z.literal('self_hosted'),
  ENCRYPTION_MASTER_KEY: optionalSecret,
  OPENROUTER_API_KEY: requiredSecret('OPENROUTER_API_KEY'),
});

interface CommonRuntimeConfiguration {
  readonly nodeEnvironment: 'development' | 'test' | 'production';
  readonly port: number;
  readonly databaseUrl: string;
  readonly appUrl: string;
  readonly sessionSecret: string;
  readonly githubAppId: number;
  readonly githubClientId: string;
  readonly githubClientSecret: string;
  readonly githubPrivateKey: string;
  readonly githubWebhookSecret: string;
  readonly defaultOpenRouterModel: string;
  readonly repositoryAnalysisLimits: RepositoryAnalysisLimits;
}

export interface SaasRuntimeConfiguration extends CommonRuntimeConfiguration {
  readonly deploymentMode: 'saas';
  readonly encryptionMasterKey: string;
  readonly openRouterApiKey?: never;
}

export interface SelfHostedRuntimeConfiguration extends CommonRuntimeConfiguration {
  readonly deploymentMode: 'self_hosted';
  readonly encryptionMasterKey?: string;
  readonly openRouterApiKey: string;
}

export type RuntimeConfiguration =
  SaasRuntimeConfiguration | SelfHostedRuntimeConfiguration;

function toCommonRuntimeConfiguration(
  environment:
    | z.output<typeof saasRuntimeEnvironmentSchema>
    | z.output<typeof selfHostedRuntimeEnvironmentSchema>,
): CommonRuntimeConfiguration {
  return {
    nodeEnvironment: environment.NODE_ENV,
    port: environment.PORT,
    databaseUrl: environment.DATABASE_URL,
    appUrl: environment.APP_URL,
    sessionSecret: environment.SESSION_SECRET,
    githubAppId: environment.GITHUB_APP_ID,
    githubClientId: environment.GITHUB_CLIENT_ID,
    githubClientSecret: environment.GITHUB_CLIENT_SECRET,
    githubPrivateKey: environment.GITHUB_PRIVATE_KEY,
    githubWebhookSecret: environment.GITHUB_WEBHOOK_SECRET,
    defaultOpenRouterModel: environment.DEFAULT_OPENROUTER_MODEL,
    repositoryAnalysisLimits: {
      maxDiffCharacters: environment.MAX_DIFF_CHARACTERS,
      maxFiles: environment.MAX_FILES,
      maxTotalSourceCharacters: environment.MAX_TOTAL_SOURCE_CHARACTERS,
    },
  };
}

export const runtimeEnvironmentSchema = z
  .discriminatedUnion('DEPLOYMENT_MODE', [
    saasRuntimeEnvironmentSchema,
    selfHostedRuntimeEnvironmentSchema,
  ])
  .superRefine((environment, context) => {
    if (
      environment.NODE_ENV === 'production' &&
      URL.canParse(environment.APP_URL) &&
      new URL(environment.APP_URL).protocol !== 'https:'
    ) {
      context.addIssue({
        code: 'custom',
        path: ['APP_URL'],
        message: 'APP_URL must use HTTPS in production',
      });
    }
  })
  .transform((environment): RuntimeConfiguration => {
    const common = toCommonRuntimeConfiguration(environment);

    if (environment.DEPLOYMENT_MODE === 'saas') {
      return {
        ...common,
        deploymentMode: 'saas',
        encryptionMasterKey: environment.ENCRYPTION_MASTER_KEY,
      };
    }

    return {
      ...common,
      deploymentMode: 'self_hosted',
      ...(environment.ENCRYPTION_MASTER_KEY === undefined
        ? {}
        : { encryptionMasterKey: environment.ENCRYPTION_MASTER_KEY }),
      openRouterApiKey: environment.OPENROUTER_API_KEY,
    };
  });

export type RuntimeEnvironment = Readonly<Record<string, unknown>>;

export function safeParseRuntimeEnvironment(
  environment: RuntimeEnvironment,
): ConfigurationParseResult<RuntimeConfiguration, RuntimeConfigurationError> {
  const result = runtimeEnvironmentSchema.safeParse(environment);

  if (result.success) {
    return { success: true, data: result.data };
  }

  return {
    success: false,
    error: new RuntimeConfigurationError(issuesFromZodError(result.error)),
  };
}

export function parseRuntimeEnvironment(
  environment: RuntimeEnvironment,
): RuntimeConfiguration {
  const result = safeParseRuntimeEnvironment(environment);

  if (!result.success) {
    throw result.error;
  }

  return result.data;
}
