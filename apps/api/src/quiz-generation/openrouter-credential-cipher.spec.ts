import {
  OpenRouterCredentialCipher,
  OpenRouterCredentialCipherError,
} from './openrouter-credential-cipher';

const MASTER_KEY = 'synthetic-master-key-that-is-longer-than-thirty-two-chars';
const API_KEY = 'sk-or-v1-synthetic-secret-value';

function expectCipherError(
  operation: () => unknown,
  code: OpenRouterCredentialCipherError['code'],
): void {
  try {
    operation();
    throw new Error('Expected credential cipher operation to fail');
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(OpenRouterCredentialCipherError);
    if (!(error instanceof OpenRouterCredentialCipherError)) {
      throw error;
    }
    expect(error.code).toBe(code);
  }
}

describe('OpenRouterCredentialCipher', () => {
  it('round-trips an API key with AES-256-GCM and fresh nonces', () => {
    const cipher = new OpenRouterCredentialCipher(MASTER_KEY);
    const first = cipher.encrypt(API_KEY);
    const second = cipher.encrypt(API_KEY);

    expect(first).not.toEqual(second);
    expect(first.encryptedApiKey).not.toContain(API_KEY);
    expect(cipher.decrypt(first)).toBe(API_KEY);
    expect(cipher.decrypt(second)).toBe(API_KEY);
  });

  it('rejects invalid master keys and API keys without including them in errors', () => {
    expectCipherError(
      () => new OpenRouterCredentialCipher('short-secret'),
      'INVALID_ENCRYPTION_MASTER_KEY',
    );
    const cipher = new OpenRouterCredentialCipher(MASTER_KEY);
    const invalidApiKey = ' exposed-secret ';

    try {
      cipher.encrypt(invalidApiKey);
      throw new Error('Expected invalid key rejection');
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(OpenRouterCredentialCipherError);
      expect(String(error)).not.toContain(invalidApiKey);
    }
  });

  it('rejects tampering, noncanonical encoding, and unsupported versions', () => {
    const cipher = new OpenRouterCredentialCipher(MASTER_KEY);
    const encrypted = cipher.encrypt(API_KEY);
    const ciphertext = Buffer.from(encrypted.encryptedApiKey, 'base64url');
    ciphertext[0] = (ciphertext[0] ?? 0) ^ 1;

    expectCipherError(
      () =>
        cipher.decrypt({
          ...encrypted,
          encryptedApiKey: ciphertext.toString('base64url'),
        }),
      'OPENROUTER_CREDENTIAL_DECRYPTION_FAILED',
    );
    expectCipherError(
      () => cipher.decrypt({ ...encrypted, encryptionIv: 'not+base64url' }),
      'INVALID_ENCRYPTED_CREDENTIAL',
    );
    expectCipherError(
      () => cipher.decrypt({ ...encrypted, encryptionKeyVersion: 2 }),
      'INVALID_ENCRYPTED_CREDENTIAL',
    );
  });

  it('cannot decrypt with a different master key', () => {
    const encrypted = new OpenRouterCredentialCipher(MASTER_KEY).encrypt(
      API_KEY,
    );
    const otherCipher = new OpenRouterCredentialCipher(
      'another-synthetic-master-key-that-is-definitely-long-enough',
    );

    expectCipherError(
      () => otherCipher.decrypt(encrypted),
      'OPENROUTER_CREDENTIAL_DECRYPTION_FAILED',
    );
  });
});
