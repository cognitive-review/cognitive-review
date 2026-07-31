import { Global, Module } from '@nestjs/common';
import {
  parseRuntimeEnvironment,
  type RuntimeConfiguration,
} from '@cognitive-review/config/runtime';

export const RUNTIME_CONFIGURATION = Symbol('RUNTIME_CONFIGURATION');

@Global()
@Module({
  providers: [
    {
      provide: RUNTIME_CONFIGURATION,
      useFactory: (): RuntimeConfiguration =>
        parseRuntimeEnvironment(process.env),
    },
  ],
  exports: [RUNTIME_CONFIGURATION],
})
export class RuntimeConfigurationModule {}
