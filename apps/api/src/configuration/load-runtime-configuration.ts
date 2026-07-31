import {
  parseRuntimeEnvironment,
  type RuntimeConfiguration,
  type RuntimeEnvironment,
} from '@cognitive-review/config/runtime';

export function validateRuntimeEnvironment(
  environment: RuntimeEnvironment,
): RuntimeEnvironment {
  parseRuntimeEnvironment(environment);

  return environment;
}

export function loadRuntimeConfiguration(): RuntimeConfiguration {
  return parseRuntimeEnvironment(process.env);
}
