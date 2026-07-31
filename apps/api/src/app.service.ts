import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { DatabaseService } from './database/database.service';

export interface HealthResponse {
  service: 'cognitive-review-api';
  status: 'ok';
}

export interface ReadinessResponse extends HealthResponse {
  database: 'ok';
}

@Injectable()
export class AppService {
  constructor(private readonly database: DatabaseService) {}

  getHealth(): HealthResponse {
    return {
      service: 'cognitive-review-api',
      status: 'ok',
    };
  }

  async getReadiness(): Promise<ReadinessResponse> {
    try {
      await this.database.ping();
    } catch {
      throw new ServiceUnavailableException({
        service: 'cognitive-review-api',
        status: 'unavailable',
        database: 'unavailable',
      });
    }

    return {
      service: 'cognitive-review-api',
      status: 'ok',
      database: 'ok',
    };
  }
}
