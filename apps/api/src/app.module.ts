import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { RuntimeConfigurationModule } from './configuration/runtime-configuration.module';
import { DatabaseModule } from './database/database.module';

@Module({
  imports: [RuntimeConfigurationModule, DatabaseModule],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
