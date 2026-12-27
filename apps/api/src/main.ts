import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { IncomingMessage, ServerResponse } from 'node:http';
import express from 'express';
import { AppModule } from './app.module';
import { AppLogger } from './common/logger/app-logger.service';
import { AppConfig } from './config/app-config.service';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';

async function bootstrap(): Promise<void> {
  // bodyParser is registered manually for two reasons: the raw body must be kept
  // for HMAC webhook verification, and provider payloads must not be rejected at
  // the 100kb default. `verify` stashes the untouched bytes on the request.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bufferLogs: true,
    bodyParser: false,
  });
  // Nest's useBodyParser() deliberately drops body-parser's `verify`, so register
  // express's JSON parser directly: it keeps the untouched bytes for HMAC checks.
  app.use(
    express.json({
      limit: '2mb',
      verify: (req: IncomingMessage, _res: ServerResponse, buf: Buffer) => {
        (req as IncomingMessage & { rawBody?: Buffer }).rawBody = buf;
      },
    }),
  );

  const logger = app.get(AppLogger);
  app.useLogger(logger);
  app.enableShutdownHooks();
  app.useGlobalFilters(new AllExceptionsFilter(logger));

  const expressInstance = app.getHttpAdapter().getInstance() as { disable?: (k: string) => void };
  expressInstance.disable?.('x-powered-by');

  const config = app.get(AppConfig);
  // The public widget is a browser client of its own: its allow-list must be honoured by CORS
  // too, not just by the webchat origin guard (Phase 12).
  const origins = [...new Set([...config.corsOrigins, ...config.webchatOrigins])];
  if (origins.length > 0) {
    app.enableCors({ origin: origins, credentials: true });
  }

  // Bind to loopback by default: the API is never exposed publicly without a proxy.
  await app.listen(config.port, config.host);

  logger.event('api.started', {
    url: `http://${config.host}:${config.port}`,
    env: config.env,
    agentAutoReply: config.agentAutoReplyEnabled,
    llm: `${config.llmProvider}:${config.llmModel}`,
    routes: [
      'GET /health',
      'GET /health/live',
      'GET /api/v1/tenants',
      'POST /api/v1/tenants',
      'GET /api/v1/customers',
      'POST /api/v1/customers',
      'POST /api/v1/webhooks/waha',
      'GET /api/v1/whatsapp/sessions',
      'POST /api/v1/whatsapp/messages',
      'POST /api/v1/whatsapp/webhooks/wire',
      'POST /api/v1/webchat/session',
      'POST /api/v1/webchat/messages',
      'GET /api/v1/webchat/stream',
      'POST /api/v1/conversations/:id/reply',
    ],
  });
}

bootstrap().catch((err: unknown) => {
  console.error('Fatal: API failed to start ->', err instanceof Error ? err.message : err);
  process.exit(1);
});
