import { registerAs } from '@nestjs/config';

import { loadRuntimeConfiguration } from '../load-runtime-configuration';

export default registerAs('application', () => {
  const configuration = loadRuntimeConfiguration();

  return {
    deploymentMode: configuration.deploymentMode,
    nodeEnvironment: configuration.nodeEnvironment,
    port: configuration.port,
    url: configuration.appUrl,
  } as const;
});
