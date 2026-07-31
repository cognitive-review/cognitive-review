import { registerAs } from '@nestjs/config';

import { loadRuntimeConfiguration } from '../load-runtime-configuration';

export default registerAs('session', () => {
  const configuration = loadRuntimeConfiguration();

  return {
    secret: configuration.sessionSecret,
  } as const;
});
