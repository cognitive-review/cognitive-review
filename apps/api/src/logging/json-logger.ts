import type { LoggerService } from '@nestjs/common';
import { getRequestContext } from './request-context';
import { redactSensitiveData, redactSensitiveText } from './redaction';

type LogLevel = 'debug' | 'error' | 'fatal' | 'info' | 'verbose' | 'warn';

export interface JsonLoggerOptions {
  environment?: string;
  service: string;
  write?: (line: string) => void;
  now?: () => Date;
}

/** A one-JSON-object-per-line logger for NestJS and Railway stdout capture. */
export class JsonLogger implements LoggerService {
  private readonly write: (line: string) => void;
  private readonly now: () => Date;

  constructor(private readonly options: JsonLoggerOptions) {
    this.write = options.write ?? ((line) => process.stdout.write(line));
    this.now = options.now ?? (() => new Date());
  }

  log(message: unknown, ...optionalParams: unknown[]): void {
    this.emit('info', message, optionalParams);
  }

  error(message: unknown, ...optionalParams: unknown[]): void {
    this.emit('error', message, optionalParams);
  }

  warn(message: unknown, ...optionalParams: unknown[]): void {
    this.emit('warn', message, optionalParams);
  }

  debug(message: unknown, ...optionalParams: unknown[]): void {
    this.emit('debug', message, optionalParams);
  }

  verbose(message: unknown, ...optionalParams: unknown[]): void {
    this.emit('verbose', message, optionalParams);
  }

  fatal(message: unknown, ...optionalParams: unknown[]): void {
    this.emit('fatal', message, optionalParams);
  }

  private emit(
    level: LogLevel,
    rawMessage: unknown,
    rawOptionalParams: unknown[],
  ): void {
    const optionalParams = [...rawOptionalParams];
    const lastParam = optionalParams.at(-1);
    const context = typeof lastParam === 'string' ? lastParam : undefined;
    if (context !== undefined) {
      optionalParams.pop();
    }
    const requestContext = getRequestContext();
    const error = rawMessage instanceof Error ? rawMessage : undefined;
    const message =
      typeof rawMessage === 'string'
        ? redactSensitiveText(rawMessage)
        : error !== undefined
          ? redactSensitiveText(error.message)
          : 'Structured log';

    const record: Record<string, unknown> = {
      timestamp: this.now().toISOString(),
      level,
      service: this.options.service,
      message,
    };

    if (this.options.environment !== undefined) {
      record['environment'] = this.options.environment;
    }

    if (requestContext !== undefined) {
      record['requestId'] = requestContext.requestId;
      record['correlationSource'] = requestContext.correlationSource;
    }

    if (context !== undefined) {
      record['context'] = context;
    }

    if (error !== undefined) {
      record['error'] = error;
    } else if (typeof rawMessage !== 'string') {
      record['data'] = rawMessage;
    }

    if (optionalParams.length === 1) {
      record['details'] = optionalParams[0];
    } else if (optionalParams.length > 1) {
      record['details'] = optionalParams;
    }

    this.write(`${JSON.stringify(redactSensitiveData(record))}\n`);
  }
}
