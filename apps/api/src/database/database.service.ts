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
import type { ConfigType } from '@nestjs/config';
import databaseConfig from '../configuration/namespaces/database.config';

@Injectable()
export class DatabaseService implements OnApplicationShutdown {
  private readonly connection: DatabaseConnection;

  constructor(
    @Inject(databaseConfig.KEY)
    configuration: ConfigType<typeof databaseConfig>,
  ) {
    this.connection = createDatabase(configuration.url);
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
