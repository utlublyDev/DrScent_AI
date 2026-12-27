import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import type { Request } from 'express';
import { AppConfig } from '../../config/app-config.service';

/**
 * Origin allow-list for the public webchat API.
 *
 * Browsers always send `Origin` on a cross-site request; anything else (curl, the verify
 * scripts, a server-side render) sends none and has no browser context to abuse, so those pass.
 * A present-but-unknown Origin is refused: the widget is the only client that should ever mint
 * sessions or read a stream, and an attacker's page must not be able to open a victim's chat.
 */
@Injectable()
export class WebchatOriginGuard implements CanActivate {
  constructor(private readonly config: AppConfig) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request>();
    const origin = req.header('origin');
    if (!origin) return true;

    const allowed = this.config.webchatOrigins;
    if (allowed.includes(origin)) return true;

    throw new ForbiddenException({
      code: 'ORIGIN_NOT_ALLOWED',
      message: 'This origin may not use the website chat API',
    });
  }
}
