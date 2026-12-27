import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import { AppConfig } from '../../config/app-config.service';

/**
 * Platform-admin guard for tenant management endpoints.
 * Constant-time comparison; the key never appears in logs (logger redacts the header).
 */
@Injectable()
export class AdminKeyGuard implements CanActivate {
  constructor(private readonly config: AppConfig) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request>();
    const provided = req.header('x-admin-key');
    if (!provided) throw new UnauthorizedException({ code: 'ADMIN_KEY_REQUIRED', message: 'x-admin-key header required' });

    const expected = Buffer.from(this.config.adminApiKey);
    const actual = Buffer.from(provided);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      throw new UnauthorizedException({ code: 'ADMIN_KEY_INVALID', message: 'Invalid admin key' });
    }
    return true;
  }
}
