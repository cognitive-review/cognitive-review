import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { ApplicationConfigurationModule } from './configuration/application-configuration.module';
import { DatabaseModule } from './database/database.module';

@Module({
  imports: [ApplicationConfigurationModule, DatabaseModule],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
