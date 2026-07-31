import { registerAs } from '@nestjs/config';

import { loadRuntimeConfiguration } from '../load-runtime-configuration';

export default registerAs('repositoryAnalysis', () => {
  const configuration = loadRuntimeConfiguration();

  return {
    ...configuration.repositoryAnalysisLimits,
  } as const;
});
