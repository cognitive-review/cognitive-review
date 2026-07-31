import { Injectable } from '@nestjs/common';

export interface HealthResponse {
  service: 'cognitive-review-api';
  status: 'ok';
}

@Injectable()
export class AppService {
  getHealth(): HealthResponse {
    return {
      service: 'cognitive-review-api',
      status: 'ok',
    };
  }
}
