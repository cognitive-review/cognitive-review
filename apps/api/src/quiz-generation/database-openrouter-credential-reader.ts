import { Injectable } from '@nestjs/common';

import { DatabaseService } from '../database/database.service';
import type {
  OpenRouterCredentialReader,
  StoredOpenRouterCredential,
} from './openrouter-credential.ports';

@Injectable()
export class DatabaseOpenRouterCredentialReader implements OpenRouterCredentialReader {
  constructor(private readonly database: DatabaseService) {}

  async findByInstallationId(
    installationId: number,
  ): Promise<StoredOpenRouterCredential | null> {
    const credential =
      await this.database.db.query.openrouterCredentials.findFirst({
        columns: {
          encryptedApiKey: true,
          encryptionIv: true,
          encryptionAuthTag: true,
          encryptionKeyVersion: true,
        },
        where: (table, { eq }) =>
          eq(table.githubInstallationId, BigInt(installationId)),
      });

    return credential === undefined ? null : Object.freeze(credential);
  }
}
