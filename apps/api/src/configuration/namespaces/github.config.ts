import { registerAs } from '@nestjs/config';

import { loadRuntimeConfiguration } from '../load-runtime-configuration';

export default registerAs('github', () => {
  const configuration = loadRuntimeConfiguration();

  return {
    appId: configuration.githubAppId,
    clientId: configuration.githubClientId,
    clientSecret: configuration.githubClientSecret,
    privateKey: configuration.githubPrivateKey,
    webhookSecret: configuration.githubWebhookSecret,
  } as const;
});
