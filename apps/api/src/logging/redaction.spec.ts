import {
  REDACTED_VALUE,
  redactSensitiveData,
  redactSensitiveText,
} from './redaction';

describe('redactSensitiveData', () => {
  it('redacts sensitive headers and secret fields recursively without mutation', () => {
    const input = {
      headers: {
        authorization: 'Bearer github-token',
        Cookie: 'session=abc123',
        'x-hub-signature-256': 'sha256=signature',
        'x-api-key': 'api-key-value',
      },
      githubPrivateKey: 'private-key-value',
      settings: {
        openRouterApiKey: 'openrouter-key-value',
        sessionSecret: 'session-secret-value',
        safeField: 'visible',
      },
    };

    const redacted = redactSensitiveData(input);
    const serialized = JSON.stringify(redacted);

    expect(redacted).toEqual({
      headers: {
        authorization: REDACTED_VALUE,
        Cookie: REDACTED_VALUE,
        'x-hub-signature-256': REDACTED_VALUE,
        'x-api-key': REDACTED_VALUE,
      },
      githubPrivateKey: REDACTED_VALUE,
      settings: {
        openRouterApiKey: REDACTED_VALUE,
        sessionSecret: REDACTED_VALUE,
        safeField: 'visible',
      },
    });
    expect(serialized).not.toContain('github-token');
    expect(serialized).not.toContain('session=abc123');
    expect(serialized).not.toContain('sha256=signature');
    expect(serialized).not.toContain('openrouter-key-value');
    expect(input.settings.openRouterApiKey).toBe('openrouter-key-value');
  });

  it('scrubs authorization values and PEM private keys from free text', () => {
    const text = [
      'Authorization: Bearer token-value',
      'Cookie: session=cookie-value',
      'x-hub-signature-256: sha256=signature-value',
      'OPENROUTER_API_KEY=api-key-value',
      'SESSION_SECRET=session-secret-value',
      '-----BEGIN PRIVATE KEY-----',
      'private-key-material',
      '-----END PRIVATE KEY-----',
    ].join('\n');

    const redacted = redactSensitiveText(text);

    expect(redacted).toContain('Authorization: [REDACTED]');
    expect(redacted).toContain('Cookie: [REDACTED]');
    expect(redacted).toContain('x-hub-signature-256: [REDACTED]');
    expect(redacted).toContain('OPENROUTER_API_KEY= [REDACTED]');
    expect(redacted).toContain('SESSION_SECRET= [REDACTED]');
    expect(redacted).toContain('[REDACTED PRIVATE KEY]');
    expect(redacted).not.toContain('token-value');
    expect(redacted).not.toContain('cookie-value');
    expect(redacted).not.toContain('signature-value');
    expect(redacted).not.toContain('api-key-value');
    expect(redacted).not.toContain('session-secret-value');
    expect(redacted).not.toContain('private-key-material');
  });

  it('scrubs credentials embedded in URLs and provider token formats', () => {
    const redacted = redactSensitiveText(
      [
        'postgresql://reviewer:database-password@database:5432/cognitive_review',
        'sk-or-v1-openrouterToken123',
        'ghp_123456789012345678901234567890123456',
        'github_pat_11AA_exampleTokenValue',
      ].join('\n'),
    );

    expect(redacted).toContain(
      'postgresql://reviewer:[REDACTED]@database:5432/cognitive_review',
    );
    expect(redacted.match(/\[REDACTED API KEY\]/g)).toHaveLength(3);
    expect(redacted).not.toContain('database-password');
    expect(redacted).not.toContain('openrouterToken123');
    expect(redacted).not.toContain('123456789012345678901234567890123456');
    expect(redacted).not.toContain('exampleTokenValue');
  });

  it('preserves actionable validation messages that name secret fields', () => {
    const message =
      'Invalid runtime configuration: [OPENROUTER_API_KEY] OPENROUTER_API_KEY is required';

    expect(redactSensitiveText(message)).toBe(message);
  });
});
