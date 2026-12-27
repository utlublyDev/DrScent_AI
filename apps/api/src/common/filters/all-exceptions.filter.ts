import {
  ArgumentsHost,
  Catch,
  HttpException,
  HttpStatus,
  type ExceptionFilter,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { AppLogger } from '../logger/app-logger.service';

/** Central error handling: structured log + safe client response (no stack, no internals). */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  constructor(private readonly logger: AppLogger) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request>();
    const requestId = (req.headers['x-request-id'] as string | undefined) ?? randomUUID();

    const isHttp = exception instanceof HttpException;
    const status = isHttp ? exception.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR;
    const payload = isHttp ? exception.getResponse() : undefined;

    const STATUS_CODES: Record<number, string> = {
      400: 'BAD_REQUEST',
      401: 'UNAUTHORIZED',
      403: 'FORBIDDEN',
      404: 'NOT_FOUND',
      405: 'METHOD_NOT_ALLOWED',
      409: 'CONFLICT',
      413: 'PAYLOAD_TOO_LARGE',
      422: 'UNPROCESSABLE_ENTITY',
      429: 'TOO_MANY_REQUESTS',
      500: 'INTERNAL_ERROR',
      503: 'SERVICE_UNAVAILABLE',
    };

    let message = 'Internal server error';
    // Domain errors carry their own code; everything else gets a stable status code.
    let code = STATUS_CODES[status] ?? 'INTERNAL_ERROR';
    let issues: unknown;

    if (typeof payload === 'string') {
      message = payload;
    } else if (payload && typeof payload === 'object') {
      const p = payload as Record<string, unknown>;
      if (typeof p.message === 'string') message = p.message;
      else if (Array.isArray(p.message)) message = (p.message as string[]).join('; ');
      if (typeof p.code === 'string') code = p.code;
      if (p.issues) issues = p.issues;
    }

    this.logger.pino.error(
      {
        http: { method: req.method, path: req.originalUrl, status },
        requestId,
        err: exception instanceof Error ? { name: exception.name, message: exception.message } : exception,
      },
      'request failed',
    );

    const body: Record<string, unknown> = { error: { code, message, requestId } };
    if (issues) body.error = { ...(body.error as object), issues };

    res.status(status).json(body);
  }
}
