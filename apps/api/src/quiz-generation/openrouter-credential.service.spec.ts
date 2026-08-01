import { OpenRouterCredentialCipher } from './openrouter-credential-cipher';
import type { OpenRouterCredentialReader } from './openrouter-credential.ports';
import { OpenRouterCredentialService } from './openrouter-credential.service';

const MASTER_KEY = 'synthetic-master-key-that-is-longer-than-thirty-two-chars';
const API_KEY = 'sk-or-v1-synthetic-secret-value';

function reader(
  result: Awaited<
    ReturnType<OpenRouterCredentialReader['findByInstallationId']>
  >,
): {
  readonly credentialReader: OpenRouterCredentialReader;
  readonly findByInstallationId: jest.Mock<
    ReturnType<OpenRouterCredentialReader['findByInstallationId']>,
    Parameters<OpenRouterCredentialReader['findByInstallationId']>
  >;
} {
  const findByInstallationId = jest
    .fn<
      ReturnType<OpenRouterCredentialReader['findByInstallationId']>,
      Parameters<OpenRouterCredentialReader['findByInstallationId']>
    >()
    .mockResolvedValue(result);
  return {
    credentialReader: { findByInstallationId },
    findByInstallationId,
  };
}

describe('OpenRouterCredentialService', () => {
  it('returns the environment credential in self-hosted mode', async () => {
    const { credentialReader, findByInstallationId } = reader(null);
    const service = new OpenRouterCredentialService(
      {
        apiKey: API_KEY,
        credentialSource: 'environment',
        encryptionMasterKey: undefined,
        model: 'synthetic/model',
      },
      credentialReader,
    );

    await expect(service.resolve(12_345)).resolves.toBe(API_KEY);
    expect(findByInstallationId).not.toHaveBeenCalled();
  });

  it('decrypts the installation credential in SaaS mode', async () => {
    const encrypted = new OpenRouterCredentialCipher(MASTER_KEY).encrypt(
      API_KEY,
    );
    const { credentialReader, findByInstallationId } = reader(encrypted);
    const service = new OpenRouterCredentialService(
      {
        credentialSource: 'installation',
        encryptionMasterKey: MASTER_KEY,
        model: 'synthetic/model',
      },
      credentialReader,
    );

    await expect(service.resolve(12_345)).resolves.toBe(API_KEY);
    expect(findByInstallationId).toHaveBeenCalledWith(12_345);
  });

  it('returns safe errors for a missing or invalid installation credential', async () => {
    const missing = new OpenRouterCredentialService(
      {
        credentialSource: 'installation',
        encryptionMasterKey: MASTER_KEY,
        model: 'synthetic/model',
      },
      reader(null).credentialReader,
    );
    await expect(missing.resolve(12_345)).rejects.toMatchObject({
      code: 'OPENROUTER_CREDENTIAL_MISSING',
      retryable: false,
    });

    const invalid = new OpenRouterCredentialService(
      {
        credentialSource: 'installation',
        encryptionMasterKey: MASTER_KEY,
        model: 'synthetic/model',
      },
      reader({
        encryptedApiKey: 'invalid',
        encryptionIv: 'invalid',
        encryptionAuthTag: 'invalid',
        encryptionKeyVersion: 1,
      }).credentialReader,
    );
    await expect(invalid.resolve(12_345)).rejects.toMatchObject({
      code: 'OPENROUTER_CREDENTIAL_UNAVAILABLE',
      retryable: false,
    });
  });

  it('rejects unsafe installation IDs before reading storage', async () => {
    const { credentialReader, findByInstallationId } = reader(null);
    const service = new OpenRouterCredentialService(
      {
        credentialSource: 'installation',
        encryptionMasterKey: MASTER_KEY,
        model: 'synthetic/model',
      },
      credentialReader,
    );

    await expect(
      service.resolve(Number.MAX_SAFE_INTEGER + 1),
    ).rejects.toMatchObject({ code: 'INVALID_GITHUB_INSTALLATION_ID' });
    expect(findByInstallationId).not.toHaveBeenCalled();
  });
});
