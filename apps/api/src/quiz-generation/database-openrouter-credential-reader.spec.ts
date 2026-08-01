import { Test } from '@nestjs/testing';

import { DatabaseService } from '../database/database.service';
import { DatabaseOpenRouterCredentialReader } from './database-openrouter-credential-reader';
import type { StoredOpenRouterCredential } from './openrouter-credential.ports';

interface FindCredentialInput {
  readonly columns: {
    readonly encryptedApiKey: true;
    readonly encryptionIv: true;
    readonly encryptionAuthTag: true;
    readonly encryptionKeyVersion: true;
  };
  readonly where: (
    table: { readonly githubInstallationId: symbol },
    operators: { readonly eq: jest.Mock },
  ) => unknown;
}

async function readerWith(
  value: StoredOpenRouterCredential | undefined,
): Promise<{
  readonly findFirst: jest.Mock<
    Promise<StoredOpenRouterCredential | undefined>,
    [FindCredentialInput]
  >;
  readonly reader: DatabaseOpenRouterCredentialReader;
}> {
  const findFirst = jest
    .fn<
      Promise<StoredOpenRouterCredential | undefined>,
      [FindCredentialInput]
    >()
    .mockResolvedValue(value);
  const moduleRef = await Test.createTestingModule({
    providers: [
      DatabaseOpenRouterCredentialReader,
      {
        provide: DatabaseService,
        useValue: {
          db: { query: { openrouterCredentials: { findFirst } } },
        },
      },
    ],
  }).compile();
  return {
    findFirst,
    reader: moduleRef.get(DatabaseOpenRouterCredentialReader),
  };
}

describe('DatabaseOpenRouterCredentialReader', () => {
  it('returns only encrypted credential material for the immutable installation ID', async () => {
    const stored = {
      encryptedApiKey: 'encrypted-value',
      encryptionIv: 'iv-value',
      encryptionAuthTag: 'tag-value',
      encryptionKeyVersion: 1,
    };
    const { findFirst, reader } = await readerWith(stored);

    await expect(reader.findByInstallationId(12_345)).resolves.toEqual(stored);
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        columns: {
          encryptedApiKey: true,
          encryptionIv: true,
          encryptionAuthTag: true,
          encryptionKeyVersion: true,
        },
      }),
    );

    const options = findFirst.mock.calls[0]?.[0];
    if (options === undefined) {
      throw new Error('Expected a credential query');
    }
    const eq = jest.fn().mockReturnValue('predicate');
    const column = Symbol('githubInstallationId');
    expect(options.where({ githubInstallationId: column }, { eq })).toBe(
      'predicate',
    );
    expect(eq).toHaveBeenCalledWith(column, 12_345n);
  });

  it('maps a missing row to null', async () => {
    const { reader } = await readerWith(undefined);

    await expect(reader.findByInstallationId(12_345)).resolves.toBeNull();
  });
});
