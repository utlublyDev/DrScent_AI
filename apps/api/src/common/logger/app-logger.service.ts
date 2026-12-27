import { Injectable, LoggerService, Scope } from '@nestjs/common';
import pino, { type Logger } from 'pino';
import { AppConfig } from '../../config/app-config.service';

const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers["x-api-key"]',
  'req.headers["x-admin-key"]',
  'req.headers.cookie',
  'apiKey',
  'password',
  'phoneNumber',
  'normalizedPhone',
  'email',
  'body.phoneNumber',
  'body.email',
  'err.stack',
];

/** Structured JSON logging with PII redaction. */
@Injectable({ scope: Scope.DEFAULT })
export class AppLogger implements LoggerService {
  readonly pino: Logger;

  constructor(config: AppConfig) {
    this.pino = pino({
      level: config.logLevel,
      base: { service: 'drscent-ai-api', env: config.env },
      redact: { paths: REDACT_PATHS, censor: '[redacted]' },
      timestamp: pino.stdTimeFunctions.isoTime,
      transport: config.isProduction
        ? undefined
        : { target: 'pino/file', options: { destination: 1 } },
    });
  }

  log(message: unknown, context?: string): void {
    this.pino.info({ context }, String(message));
  }
  error(message: unknown, trace?: string, context?: string): void {
    this.pino.error({ context, trace }, String(message));
  }
  warn(message: unknown, context?: string): void {
    this.pino.warn({ context }, String(message));
  }
  debug(message: unknown, context?: string): void {
    this.pino.debug({ context }, String(message));
  }
  verbose(message: unknown, context?: string): void {
    this.pino.trace({ context }, String(message));
  }

  /** Structured event log (preferred over string interpolation). */
  event(name: string, fields: Record<string, unknown> = {}): void {
    this.pino.info({ event: name, ...fields }, name);
  }
}
