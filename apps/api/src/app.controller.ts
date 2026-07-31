import { Controller, Get } from '@nestjs/common';
import {
  AppService,
  type HealthResponse,
  type ReadinessResponse,
} from './app.service';

@Controller()
export class AppController {
  constructor(private readonly appService: AppService) {}

  @Get('health')
  getHealth(): HealthResponse {
    return this.appService.getHealth();
  }

  @Get('health/ready')
  async getReadiness(): Promise<ReadinessResponse> {
    return this.appService.getReadiness();
  }
}
