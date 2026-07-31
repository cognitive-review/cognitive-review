export const REDACTED_VALUE = '[REDACTED]';

const SENSITIVE_EXACT_FIELDS = new Set([
  'authorization',
  'proxyauthorization',
  'cookie',
  'cookies',
  'setcookie',
  'xhubsignature',
  'xhubsignature256',
  'xgithubsignature',
  'xgithubsignature256',
  'githubsignature',
  'githubwebhooksignature',
]);

const SENSITIVE_FIELD_PARTS = [
  'apikey',
  'privatekey',
  'sessionsecret',
  'clientsecret',
  'webhooksecret',
  'cookiesecret',
  'accesskey',
];

const SENSITIVE_FIELD_TOKENS = new Set([
  'secret',
  'secrets',
  'password',
  'passwords',
  'passphrase',
  'passphrases',
  'token',
  'tokens',
  'credential',
  'credentials',
  'signature',
  'signatures',
]);

function fieldTokens(fieldName: string): string[] {
  return fieldName
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

export function isSensitiveFieldName(fieldName: string): boolean {
  const normalized = fieldTokens(fieldName).join('');

  return (
    SENSITIVE_EXACT_FIELDS.has(normalized) ||
    SENSITIVE_FIELD_PARTS.some((part) => normalized.includes(part)) ||
    fieldTokens(fieldName).some((token) => SENSITIVE_FIELD_TOKENS.has(token))
  );
}

export function redactSensitiveText(value: string): string {
  return value
    .replace(
      /-----BEGIN(?: [A-Z0-9]+)* PRIVATE KEY-----[\s\S]*?-----END(?: [A-Z0-9]+)* PRIVATE KEY-----/g,
      '[REDACTED PRIVATE KEY]',
    )
    .replace(
      /\b([a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)([^@\s/]+)(@)/gi,
      '$1[REDACTED]$3',
    )
    .replace(
      /\b(?:sk-or-v1-[A-Za-z0-9_-]+|github_pat_[A-Za-z0-9_]+|gh[pousr]_[A-Za-z0-9]{20,})\b/g,
      '[REDACTED API KEY]',
    )
    .replace(
      /\b(authorization|proxy[-_ ]?authorization|cookie|set[-_ ]?cookie|x[-_ ]?hub[-_ ]?signature(?:[-_ ]?256)?|x[-_ ]?github[-_ ]?signature(?:[-_ ]?256)?|github[-_ ]?(?:webhook[-_ ]?)?signature|[a-z0-9_-]*api[-_ ]?key|[a-z0-9_-]*private[-_ ]?key|[a-z0-9_-]*(?:secret|token|password|passphrase))\s*([:=])\s*([^\r\n]+)/gi,
      '$1$2 [REDACTED]',
    )
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]');
}

function redactValue(
  value: unknown,
  seen: WeakSet<object>,
  depth: number,
): unknown {
  if (typeof value === 'string') {
    return redactSensitiveText(value);
  }

  if (
    value === null ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }

  if (typeof value === 'bigint') {
    return value.toString();
  }

  if (typeof value === 'undefined') {
    return '[undefined]';
  }

  if (typeof value === 'symbol' || typeof value === 'function') {
    return `[${typeof value}]`;
  }

  if (depth >= 20) {
    return '[Maximum depth reached]';
  }

  if (seen.has(value)) {
    return '[Circular]';
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (Buffer.isBuffer(value)) {
    return `[Buffer ${String(value.length)} bytes]`;
  }

  seen.add(value);

  if (Array.isArray(value)) {
    const redacted = value.map((item) => redactValue(item, seen, depth + 1));
    seen.delete(value);
    return redacted;
  }

  const redacted: Record<string, unknown> = {};

  if (value instanceof Error) {
    redacted['name'] = value.name;
    redacted['message'] = redactSensitiveText(value.message);
    if (value.stack !== undefined) {
      redacted['stack'] = redactSensitiveText(value.stack);
    }
  }

  for (const [key, nestedValue] of Object.entries(value)) {
    redacted[key] = isSensitiveFieldName(key)
      ? REDACTED_VALUE
      : redactValue(nestedValue, seen, depth + 1);
  }

  seen.delete(value);
  return redacted;
}

/**
 * Produces a JSON-serializable copy with sensitive values removed. The input is
 * never mutated, so it is safe to use at the final logging boundary.
 */
export function redactSensitiveData(value: unknown): unknown {
  return redactValue(value, new WeakSet<object>(), 0);
}
