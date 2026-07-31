import { registerAs } from '@nestjs/config';

import { loadRuntimeConfiguration } from '../load-runtime-configuration';

export default registerAs('database', () => {
  const configuration = loadRuntimeConfiguration();

  return {
    url: configuration.databaseUrl,
  } as const;
});
