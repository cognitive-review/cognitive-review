import { Injectable } from '@nestjs/common';
import { createGithubCheckRunIntentPersistence } from '@cognitive-review/database';

import { DatabaseService } from '../database/database.service';
import type { GithubCheckRunIntentDispatchPersistence } from './github-check-run-dispatcher.ports';

@Injectable()
export class DatabaseGithubCheckRunIntentAdapter implements GithubCheckRunIntentDispatchPersistence {
  private readonly persistence;

  constructor(database: DatabaseService) {
    this.persistence = createGithubCheckRunIntentPersistence(database.db);
  }

  async claimNext(
    input: Parameters<GithubCheckRunIntentDispatchPersistence['claimNext']>[0],
  ): ReturnType<GithubCheckRunIntentDispatchPersistence['claimNext']> {
    return await this.persistence.claimNext(input);
  }

  async fulfill(
    input: Parameters<GithubCheckRunIntentDispatchPersistence['fulfill']>[0],
  ): ReturnType<GithubCheckRunIntentDispatchPersistence['fulfill']> {
    return await this.persistence.fulfill(input);
  }

  async retry(
    input: Parameters<GithubCheckRunIntentDispatchPersistence['retry']>[0],
  ): ReturnType<GithubCheckRunIntentDispatchPersistence['retry']> {
    return await this.persistence.retry(input);
  }

  async abandon(
    input: Parameters<GithubCheckRunIntentDispatchPersistence['abandon']>[0],
  ): ReturnType<GithubCheckRunIntentDispatchPersistence['abandon']> {
    return await this.persistence.abandon(input);
  }
}
