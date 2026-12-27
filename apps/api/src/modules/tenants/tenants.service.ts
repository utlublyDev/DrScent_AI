import { ConflictException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import type { CreateTenantInput } from '@drscent/shared';

@Injectable()
export class TenantsService {
  constructor(private readonly prisma: PrismaService) {}

  async list(): Promise<
    Array<{ id: string; slug: string; name: string; status: string; createdAt: Date; counts: { customers: number; conversations: number } }>
  > {
    const tenants = await this.prisma.db.tenant.findMany({
      where: { deletedAt: null },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        slug: true,
        name: true,
        status: true,
        createdAt: true,
        _count: { select: { customers: true, conversations: true } },
      },
    });

    return tenants.map((t) => ({
      id: t.id,
      slug: t.slug,
      name: t.name,
      status: t.status,
      createdAt: t.createdAt,
      counts: { customers: t._count.customers, conversations: t._count.conversations },
    }));
  }

  async create(input: CreateTenantInput, actor: { ip?: string }): Promise<{ id: string; slug: string; name: string }> {
    const existing = await this.prisma.db.tenant.findUnique({ where: { slug: input.slug }, select: { id: true } });
    if (existing) throw new ConflictException({ code: 'TENANT_EXISTS', message: `Tenant slug '${input.slug}' already exists` });

    return this.prisma.db.$transaction(async (tx) => {
      const tenant = await tx.tenant.create({
        data: {
          slug: input.slug,
          name: input.name,
          defaultLanguage: input.defaultLanguage,
          timezone: input.timezone,
        },
        select: { id: true, slug: true, name: true },
      });

      await tx.auditLog.create({
        data: {
          tenantId: tenant.id,
          actorType: 'PLATFORM_ADMIN',
          action: 'tenant.created',
          resourceType: 'tenant',
          resourceId: tenant.id,
          metadata: { slug: tenant.slug },
          ipAddress: actor.ip ?? null,
        },
      });

      return tenant;
    });
  }
}
