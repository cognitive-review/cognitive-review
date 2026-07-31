import { registerAs } from '@nestjs/config';

import { loadRuntimeConfiguration } from '../load-runtime-configuration';

export default registerAs('openRouter', () => {
  const configuration = loadRuntimeConfiguration();

  if (configuration.deploymentMode === 'saas') {
    return {
      credentialSource: 'installation' as const,
      encryptionMasterKey: configuration.encryptionMasterKey,
      model: configuration.defaultOpenRouterModel,
    };
  }

  return {
    apiKey: configuration.openRouterApiKey,
    credentialSource: 'environment' as const,
    encryptionMasterKey: configuration.encryptionMasterKey,
    model: configuration.defaultOpenRouterModel,
  };
});
