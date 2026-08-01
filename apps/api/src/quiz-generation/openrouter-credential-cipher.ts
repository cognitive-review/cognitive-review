import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scryptSync,
} from 'node:crypto';

import { z } from 'zod';

const AES_KEY_BYTES = 32;
const GCM_IV_BYTES = 12;
const GCM_AUTH_TAG_BYTES = 16;
const KEY_DERIVATION_SALT = 'cognitive-review:openrouter-credential:v1';

const masterKeySchema = z.string().min(32).max(4_096);
const apiKeySchema = z
  .string()
  .min(8)
  .max(4_096)
  .refine((value) => value.trim() === value, 'must not have outer whitespace')
  .refine(
    (value) =>
      !Array.from(value).some(
        (character) => character <= '\u001f' || character === '\u007f',
      ),
    'must not contain control characters',
  );
const base64UrlSchema = z
  .string()
  .min(1)
  .max(8_192)
  .regex(/^[A-Za-z0-9_-]+$/u);
const encryptedCredentialSchema = z
  .object({
    encryptedApiKey: base64UrlSchema,
    encryptionIv: base64UrlSchema,
    encryptionAuthTag: base64UrlSchema,
    encryptionKeyVersion: z.literal(1),
  })
  .strict();

export interface EncryptedOpenRouterCredential {
  readonly encryptedApiKey: string;
  readonly encryptionIv: string;
  readonly encryptionAuthTag: string;
  readonly encryptionKeyVersion: 1;
}

export type OpenRouterCredentialCipherErrorCode =
  | 'INVALID_ENCRYPTION_MASTER_KEY'
  | 'INVALID_OPENROUTER_API_KEY'
  | 'INVALID_ENCRYPTED_CREDENTIAL'
  | 'OPENROUTER_CREDENTIAL_DECRYPTION_FAILED';

export class OpenRouterCredentialCipherError extends Error {
  constructor(readonly code: OpenRouterCredentialCipherErrorCode) {
    super('The OpenRouter credential could not be processed');
    this.name = 'OpenRouterCredentialCipherError';
  }
}

function parseBase64Url(value: string, expectedBytes?: number): Buffer {
  const decoded = Buffer.from(value, 'base64url');
  if (
    decoded.toString('base64url') !== value ||
    (expectedBytes !== undefined && decoded.byteLength !== expectedBytes)
  ) {
    throw new OpenRouterCredentialCipherError('INVALID_ENCRYPTED_CREDENTIAL');
  }
  return decoded;
}

export class OpenRouterCredentialCipher {
  private readonly encryptionKey: Buffer;

  constructor(masterKey: unknown) {
    const parsed = masterKeySchema.safeParse(masterKey);
    if (!parsed.success) {
      throw new OpenRouterCredentialCipherError(
        'INVALID_ENCRYPTION_MASTER_KEY',
      );
    }
    this.encryptionKey = scryptSync(
      parsed.data,
      KEY_DERIVATION_SALT,
      AES_KEY_BYTES,
    );
  }

  encrypt(apiKey: unknown): EncryptedOpenRouterCredential {
    const parsed = apiKeySchema.safeParse(apiKey);
    if (!parsed.success) {
      throw new OpenRouterCredentialCipherError('INVALID_OPENROUTER_API_KEY');
    }

    const iv = randomBytes(GCM_IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.encryptionKey, iv);
    const encrypted = Buffer.concat([
      cipher.update(parsed.data, 'utf8'),
      cipher.final(),
    ]);

    return Object.freeze({
      encryptedApiKey: encrypted.toString('base64url'),
      encryptionIv: iv.toString('base64url'),
      encryptionAuthTag: cipher.getAuthTag().toString('base64url'),
      encryptionKeyVersion: 1 as const,
    });
  }

  decrypt(value: unknown): string {
    const parsed = encryptedCredentialSchema.safeParse(value);
    if (!parsed.success) {
      throw new OpenRouterCredentialCipherError('INVALID_ENCRYPTED_CREDENTIAL');
    }

    try {
      const encrypted = parseBase64Url(parsed.data.encryptedApiKey);
      const iv = parseBase64Url(parsed.data.encryptionIv, GCM_IV_BYTES);
      const authTag = parseBase64Url(
        parsed.data.encryptionAuthTag,
        GCM_AUTH_TAG_BYTES,
      );
      const decipher = createDecipheriv('aes-256-gcm', this.encryptionKey, iv);
      decipher.setAuthTag(authTag);
      const decrypted = Buffer.concat([
        decipher.update(encrypted),
        decipher.final(),
      ]).toString('utf8');
      const apiKey = apiKeySchema.safeParse(decrypted);
      if (!apiKey.success) {
        throw new OpenRouterCredentialCipherError('INVALID_OPENROUTER_API_KEY');
      }
      return apiKey.data;
    } catch (error: unknown) {
      if (
        error instanceof OpenRouterCredentialCipherError &&
        error.code === 'INVALID_ENCRYPTED_CREDENTIAL'
      ) {
        throw error;
      }
      throw new OpenRouterCredentialCipherError(
        'OPENROUTER_CREDENTIAL_DECRYPTION_FAILED',
      );
    }
  }
}
