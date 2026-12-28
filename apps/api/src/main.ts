import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { IncomingMessage, ServerResponse } from 'node:http';
import express from 'express';
import { AppModule } from './app.module';
import { AppLogger } from './common/logger/app-logger.service';
import { AppConfig } from './config/app-config.service';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';

/**
 * True when our own API is already serving on host:port.
 *
 * Checked *before* Nest is created: a duplicate start would otherwise initialise Prisma,
 * BullMQ workers and the presence loop only to die on bind - which can steal a queued job
 * from the live worker for a second. On a supervised host (launchd com.drscent.api, KeepAlive)
 * the already-bound process IS the API, so a second start is a no-op.
 */
async function alreadyServing(host: string, port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://${host}:${port}/health`, { signal: AbortSignal.timeout(1_500) });
    const body = (await res.json().catch(() => null)) as { meta?: { service?: string } } | null;
    return body?.meta?.service === 'drscent-ai-api';
  } catch {
    return false;
  }
}

function restartHint(host: string, port: number): string {
  return (
    `API already running on http://${host}:${port} - nothing to start. ` +
    `Restart it with \`make restart\` (launchctl kickstart -k gui/${process.getuid?.() ?? 501}/com.drscent.api).`
  );
}

async function bootstrap(): Promise<void> {
  const watchHost = process.env.API_HOST || '127.0.0.1';
  const watchPort = Number(process.env.API_PORT || 9200);
  if (await alreadyServing(watchHost, watchPort)) {
    console.error(restartHint(watchHost, watchPort));
    process.exit(0);
  }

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

bootstrap().catch(async (err: unknown) => {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  const message = err instanceof Error ? err.message : String(err);

  if (code === 'EADDRINUSE') {
    // A duplicate start is a no-op, not a failure: on a supervised host (com.drscent.api,
    // KeepAlive) the already-bound process IS the API. Tell the operator instead of dying.
    const port = Number(process.env.API_PORT || 9200);
    const host = process.env.API_HOST || '127.0.0.1';
    let healthy = false;
    try {
      const res = await fetch(`http://${host}:${port}/health/live`, { signal: AbortSignal.timeout(2_000) });
      healthy = res.ok;
    } catch {
      healthy = false;
    }
    if (healthy) {
      console.error(
        `API already running on http://${host}:${port} - nothing to start. ` +
          'Restart it with `make restart` (launchctl kickstart -k gui/' + process.getuid?.() + '/com.drscent.api).',
      );
      process.exit(0);
    }
    console.error(
      `Fatal: API failed to start -> ${message}. ` +
        'The port is held by something else; stop it first (make stop).',
    );
  } else {
    console.error('Fatal: API failed to start ->', message);
  }
  process.exit(1);
});
