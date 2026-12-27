import { BadRequestException, CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import type { AuthenticatedRequest } from '../http/request.types';

// A malformed identifier must be rejected here, not handed to PostgreSQL:
// Prisma raises on a non-uuid value and that would surface as a 500.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLUG_RE = /^[a-z0-9][a-z0-9-]*[a-z0-9]$/;

/**
 * Resolves the tenant from the request (header) and verifies it exists and is active.
 *
 * Every tenant-scoped query downstream uses req.tenant.tenantId - the identifier
 * is therefore always backend-derived. The LLM never supplies a tenant id.
 */
@Injectable()
export class TenantGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const tenantId = req.header('x-tenant-id');
    const tenantSlug = req.header('x-tenant-slug');

    if (!tenantId && !tenantSlug) {
      throw new UnauthorizedException({ code: 'TENANT_REQUIRED', message: 'x-tenant-id or x-tenant-slug header required' });
    }
    if (tenantId && !UUID_RE.test(tenantId)) {
      throw new BadRequestException({ code: 'INVALID_TENANT_ID', message: 'x-tenant-id must be a UUID' });
    }
    if (!tenantId && tenantSlug && !SLUG_RE.test(tenantSlug)) {
      throw new BadRequestException({ code: 'INVALID_TENANT_SLUG', message: 'x-tenant-slug has an invalid format' });
    }

    const tenant = await this.prisma.db.tenant.findFirst({
      where: tenantId ? { id: tenantId, deletedAt: null } : { slug: tenantSlug, deletedAt: null },
      select: { id: true, slug: true, name: true, status: true, defaultLanguage: true },
    });

    if (!tenant) {
      throw new UnauthorizedException({ code: 'TENANT_NOT_FOUND', message: 'Unknown tenant' });
    }
    if (tenant.status !== 'ACTIVE') {
      throw new ForbiddenException({ code: 'TENANT_SUSPENDED', message: 'Tenant is not active' });
    }

    req.tenant = {
      tenantId: tenant.id,
      tenantSlug: tenant.slug,
      tenantName: tenant.name,
      defaultLanguage: tenant.defaultLanguage,
    };
    return true;
  }
}
