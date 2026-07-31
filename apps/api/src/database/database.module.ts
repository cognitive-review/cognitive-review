import { Global, Module } from '@nestjs/common';
import { RuntimeConfigurationModule } from '../configuration/runtime-configuration.module';
import { DatabaseService } from './database.service';

@Global()
@Module({
  imports: [RuntimeConfigurationModule],
  providers: [DatabaseService],
  exports: [DatabaseService],
})
export class DatabaseModule {}
