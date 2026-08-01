export const OPENROUTER_CREDENTIAL_READER = Symbol(
  'OPENROUTER_CREDENTIAL_READER',
);

export interface StoredOpenRouterCredential {
  readonly encryptedApiKey: string;
  readonly encryptionIv: string;
  readonly encryptionAuthTag: string;
  readonly encryptionKeyVersion: number;
}

export interface OpenRouterCredentialReader {
  findByInstallationId(
    installationId: number,
  ): Promise<StoredOpenRouterCredential | null>;
}

export interface QuizGenerationCredentialProvider {
  resolve(installationId: number): Promise<string>;
}
