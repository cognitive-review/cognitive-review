import {
  Inject,
  Injectable,
  type OnApplicationShutdown,
} from '@nestjs/common';
import {
  createDatabase,
  type Database,
  type DatabaseConnection,
} from '@cognitive-review/database';
import type { RuntimeConfiguration } from '@cognitive-review/config/runtime';
import { RUNTIME_CONFIGURATION } from '../configuration/runtime-configuration.module';

@Injectable()
export class DatabaseService implements OnApplicationShutdown {
  private readonly connection: DatabaseConnection;

  constructor(
    @Inject(RUNTIME_CONFIGURATION)
    configuration: RuntimeConfiguration,
  ) {
    this.connection = createDatabase(configuration.databaseUrl);
  }

  get db(): Database {
    return this.connection.db;
  }

  async ping(): Promise<void> {
    await this.connection.client`select 1`;
  }

  async onApplicationShutdown(): Promise<void> {
    await this.connection.close();
  }
}
