import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { CommerceService } from '../commerce/commerce.service';
import {
  normalizePhone,
  type CreateCustomerInput,
  type MergeCustomerInput,
  type VerifyCustomerInput,
} from '@drscent/shared';

export interface CustomerListItem {
  id: string;
  fullName: string | null;
  phone: string;
  preferredLanguage: string;
  status: string;
  tags: string[];
  lastInteractionAt: Date | null;
  createdAt: Date;
}

@Injectable()
export class CustomersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly commerce: CommerceService,
  ) {}

  /**
   * Every query is scoped by tenantId taken from the verified TenantContext.
   * There is no code path where a caller supplies a tenant id together with a
   * customer id - this is the cross-tenant isolation boundary.
   */
  async list(
    tenantId: string,
    params: { search?: string; limit: number; cursor?: string },
  ): Promise<{ items: CustomerListItem[]; nextCursor: string | null }> {
    const digits = params.search ? params.search.replace(/[^0-9]/g, '') : '';

    const rows = await this.prisma.db.customer.findMany({
      where: {
        tenantId,
        deletedAt: null,
        ...(params.search
          ? {
              OR: [
                { fullName: { contains: params.search, mode: 'insensitive' } },
                ...(digits ? [{ normalizedPhone: { contains: digits } }] : []),
                { email: { contains: params.search, mode: 'insensitive' } },
              ],
            }
          : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: params.limit + 1,
      ...(params.cursor ? { cursor: { id: params.cursor }, skip: 1 } : {}),
      select: {
        id: true,
        fullName: true,
        identityKey: true,
        normalizedPhone: true,
        preferredLanguage: true,
        status: true,
        tags: true,
        lastInteractionAt: true,
        createdAt: true,
      },
    });

    const hasMore = rows.length > params.limit;
    const page = hasMore ? rows.slice(0, params.limit) : rows;

    return {
      items: page.map((c) => ({
        id: c.id,
        fullName: c.fullName,
        phone: c.normalizedPhone ? `+${c.normalizedPhone}` : (c.identityKey ?? ''),
        preferredLanguage: c.preferredLanguage,
        status: c.status,
        tags: c.tags,
        lastInteractionAt: c.lastInteractionAt,
        createdAt: c.createdAt,
      })),
      nextCursor: hasMore ? (page[page.length - 1]?.id ?? null) : null,
    };
  }

  /**
   * Customer 360: everything the platform knows about one customer, assembled from
   * PostgreSQL only. Sections that are not wired yet (commerce) say so explicitly
   * instead of returning zeroes that look like real answers.
   */
  async getProfile(tenantId: string, customerId: string) {
    const customer = await this.prisma.db.customer.findFirst({
      where: { id: customerId, tenantId, deletedAt: null },
      include: {
        preferences: { orderBy: { updatedAt: 'desc' } },
        memories: { where: { deletedAt: null }, orderBy: { createdAt: 'desc' }, take: 15 },
        conversations: {
          orderBy: [{ lastMessageAt: 'desc' }, { createdAt: 'desc' }],
          take: 10,
          select: {
            id: true,
            status: true,
            language: true,
            lastMessageAt: true,
            createdAt: true,
            threadId: true,
            _count: { select: { messages: true } },
          },
        },
      },
    });

    // Same 404 for "does not exist" and "belongs to another tenant".
    if (!customer) {
      throw new NotFoundException({ code: 'CUSTOMER_NOT_FOUND', message: 'Customer not found' });
    }

    const [messageCount, openConversations] = await Promise.all([
      this.prisma.db.message.count({ where: { tenantId, conversationId: { in: customer.conversations.map((c) => c.id) } } }),
      this.prisma.db.conversation.count({
        where: { tenantId, customerId, status: { notIn: ['RESOLVED', 'CLOSED'] } },
      }),
    ]);

    return {
      customer: {
        id: customer.id,
        fullName: customer.fullName,
        identity: {
          kind: customer.identityKind,
          key: customer.identityKey,
          waIdentity: customer.waIdentity,
          phone: customer.normalizedPhone ? `+${customer.normalizedPhone}` : null,
          verified: customer.status === 'ACTIVE',
        },
        email: customer.email,
        preferredLanguage: customer.preferredLanguage,
        status: customer.status,
        tags: customer.tags,
        notes: customer.notes,
        registeredAt: customer.registeredAt,
        lastInteractionAt: customer.lastInteractionAt,
        createdAt: customer.createdAt,
      },
      stats: {
        conversations: customer.conversations.length,
        openConversations,
        messages: messageCount,
        preferences: customer.preferences.length,
        memories: customer.memories.length,
      },
      preferences: customer.preferences.map((p) => ({
        key: p.key,
        value: p.value,
        confidence: p.confidence,
        source: p.source,
        updatedAt: p.updatedAt,
      })),
      memories: customer.memories.map((m) => ({
        id: m.id,
        kind: m.kind,
        content: m.content,
        provenance: m.provenance,
        source: m.source,
        confidence: m.confidence,
        expiresAt: m.expiresAt,
        createdAt: m.createdAt,
      })),
      recentConversations: customer.conversations.map((c) => ({
        id: c.id,
        status: c.status,
        language: c.language,
        lastMessageAt: c.lastMessageAt,
        messageCount: c._count.messages,
        threadId: c.threadId,
      })),
      integrations: {
        commerce: {
          status: this.commerce.enabled ? 'connected' : 'not_connected',
          detail: this.commerce.enabled
            ? 'Products, prices, stock and order status are read live from the Medusa store (read-only). Refunds and returns still need a human.'
            : 'Orders, returns and refunds arrive in Phase 7 (mirrored from the Medusa store at :9100).',
        },
        knowledge: {
          status: 'not_connected',
          detail: 'Company knowledge / RAG arrives in Phase 6.',
        },
      },
    };
  }

  /**
   * Human verification of an identity. Until a customer is ACTIVE the AI refuses to
   * answer transactional questions (see InboundService: PENDING -> WAITING_FOR_HUMAN).
   */
  async verify(
    tenantId: string,
    customerId: string,
    input: VerifyCustomerInput,
    actor: { ip?: string; actorType?: string },
  ): Promise<{ id: string; status: string; alreadyVerified: boolean }> {
    const customer = await this.prisma.db.customer.findFirst({
      where: { id: customerId, tenantId, deletedAt: null },
      select: { id: true, status: true, normalizedPhone: true },
    });
    if (!customer) {
      throw new NotFoundException({ code: 'CUSTOMER_NOT_FOUND', message: 'Customer not found' });
    }
    if (customer.status === 'ACTIVE') {
      return { id: customer.id, status: customer.status, alreadyVerified: true };
    }

    let normalizedPhone: string | null = null;
    if (input.phoneNumber) {
      const normalized = normalizePhone(input.phoneNumber);
      if (!normalized) {
        throw new UnprocessableEntityException({ code: 'PHONE_UNVERIFIABLE', message: 'Phone number could not be normalized' });
      }
      const clash = await this.prisma.db.customer.findFirst({
        where: { tenantId, identityKey: normalized.digits, NOT: { id: customer.id }, deletedAt: null },
        select: { id: true },
      });
      if (clash) {
        throw new ConflictException({
          code: 'IDENTITY_ALREADY_VERIFIED',
          message: `Another customer already owns this number (${clash.id}). Merge the two instead.`,
        });
      }
      normalizedPhone = normalized.digits;
    }

    return this.prisma.db.$transaction(async (tx) => {
      const updated = await tx.customer.update({
        where: { id: customer.id },
        data: {
          status: 'ACTIVE',
          ...(normalizedPhone
            ? { normalizedPhone, identityKey: normalizedPhone, identityKind: 'PHONE' as const }
            : {}),
          tags: { push: 'human-verified' },
        },
        select: { id: true, status: true },
      });
      await tx.auditLog.create({
        data: {
          tenantId,
          actorType: actor.actorType ?? 'HUMAN_AGENT',
          action: 'customer.verified',
          resourceType: 'customer',
          resourceId: customer.id,
          metadata: { note: input.note ?? null, phoneBound: Boolean(normalizedPhone) },
          ipAddress: actor.ip ?? null,
        },
      });
      return { id: updated.id, status: updated.status, alreadyVerified: false };
    });
  }

  /**
   * Folds an unverified identity (usually an @lid privacy id) into a verified
   * customer. Conversations, messages, memories and preferences move across in one
   * transaction; the source row is deleted. The target must already be verified -
   * merging into another unverified identity would just move the guess.
   */
  async merge(
    tenantId: string,
    targetCustomerId: string,
    input: MergeCustomerInput,
    actor: { ip?: string },
  ): Promise<{ targetCustomerId: string; movedConversations: number; movedMemories: number; movedPreferences: number }> {
    if (targetCustomerId === input.sourceCustomerId) {
      throw new BadRequestException({ code: 'MERGE_SAME_CUSTOMER', message: 'Cannot merge a customer into itself' });
    }

    const [target, source] = await Promise.all([
      this.prisma.db.customer.findFirst({
        where: { id: targetCustomerId, tenantId, deletedAt: null },
        select: { id: true, status: true },
      }),
      this.prisma.db.customer.findFirst({
        where: { id: input.sourceCustomerId, tenantId, deletedAt: null },
        select: { id: true, identityKey: true, identityKind: true },
      }),
    ]);
    if (!target) throw new NotFoundException({ code: 'TARGET_NOT_FOUND', message: 'Target customer not found' });
    if (!source) throw new NotFoundException({ code: 'SOURCE_NOT_FOUND', message: 'Source customer not found' });
    if (target.status !== 'ACTIVE') {
      throw new ConflictException({
        code: 'TARGET_NOT_VERIFIED',
        message: 'Verify the target customer before merging another identity into it',
      });
    }

    return this.prisma.db.$transaction(async (tx) => {
      const conversations = await tx.conversation.updateMany({
        where: { tenantId, customerId: source.id },
        data: { customerId: target.id },
      });
      const memories = await tx.customerMemory.updateMany({
        where: { tenantId, customerId: source.id },
        data: { customerId: target.id },
      });

      // Preferences are unique per (customerId, key): keep the target's value on conflict.
      const sourcePrefs = await tx.customerPreference.findMany({ where: { tenantId, customerId: source.id } });
      const targetKeys = new Set(
        (await tx.customerPreference.findMany({ where: { tenantId, customerId: target.id }, select: { key: true } })).map((p) => p.key),
      );
      let movedPreferences = 0;
      for (const pref of sourcePrefs) {
        if (targetKeys.has(pref.key)) {
          await tx.customerPreference.delete({ where: { id: pref.id } });
          continue;
        }
        await tx.customerPreference.update({ where: { id: pref.id }, data: { customerId: target.id } });
        movedPreferences += 1;
      }

      await tx.auditLog.create({
        data: {
          tenantId,
          actorType: 'HUMAN_AGENT',
          action: 'customer.merged',
          resourceType: 'customer',
          resourceId: target.id,
          metadata: {
            sourceCustomerId: source.id,
            sourceIdentity: source.identityKey,
            sourceKind: source.identityKind,
            reason: input.reason ?? null,
            movedConversations: conversations.count,
          },
          ipAddress: actor.ip ?? null,
        },
      });

      await tx.customer.delete({ where: { id: source.id } });

      return {
        targetCustomerId: target.id,
        movedConversations: conversations.count,
        movedMemories: memories.count,
        movedPreferences,
      };
    });
  }

  async create(tenantId: string, input: CreateCustomerInput, actor: { ip?: string }): Promise<{ id: string; phone: string }> {
    const normalized = normalizePhone(input.phoneNumber);
    if (!normalized) {
      // Unverifiable identity is a hard stop, not a guess.
      throw new UnprocessableEntityException({
        code: 'PHONE_UNVERIFIABLE',
        message: 'Phone number could not be normalized to E.164',
      });
    }

    const duplicate = await this.prisma.db.customer.findFirst({
      where: { tenantId, identityKey: normalized.digits, deletedAt: null },
      select: { id: true },
    });
    if (duplicate) {
      throw new ConflictException({ code: 'CUSTOMER_EXISTS', message: 'Customer with this phone already exists in the tenant' });
    }

    // The pre-check above is advisory only: two concurrent requests can both pass
    // it, so the unique index is the real guard and P2002 must become a 409.
    try {
      return await this.prisma.db.$transaction(async (tx) => {
        const customer = await tx.customer.create({
          data: {
            tenantId,
            identityKey: normalized.digits,
            identityKind: 'PHONE',
            normalizedPhone: normalized.digits,
            waIdentity: normalized.chatId,
            fullName: input.fullName ?? null,
            email: input.email ?? null,
            preferredLanguage: input.preferredLanguage,
            tags: input.tags,
          },
          select: { id: true, normalizedPhone: true },
        });

        await tx.auditLog.create({
          data: {
            tenantId,
            actorType: 'PLATFORM_ADMIN',
            action: 'customer.created',
            resourceType: 'customer',
            resourceId: customer.id,
            ipAddress: actor.ip ?? null,
          },
        });

        return { id: customer.id, phone: `+${customer.normalizedPhone ?? normalized.digits}` };
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ConflictException({
          code: 'CUSTOMER_EXISTS',
          message: 'Customer with this phone already exists in the tenant',
        });
      }
      throw err;
    }
  }
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && (err as { code?: string }).code === 'P2002';
}
