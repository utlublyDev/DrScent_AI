/**
 * Phase 1 development seed.
 *
 * Everything written here is a real PostgreSQL row (no in-memory fixtures),
 * but it is DEV data: one tenant, one admin user, one demo customer and one
 * conversation, so the API and health checks can be verified end to end
 * before real WhatsApp traffic exists.
 *
 * Idempotent: re-running upserts by natural keys.
 */
import { createPrismaClient } from './index';
import { normalizePhone } from '@drscent/shared';

const TENANT_SLUG = 'dr-scent-dev';

async function main(): Promise<void> {
  const prisma = createPrismaClient(process.env.DATABASE_URL);

  const tenant = await prisma.tenant.upsert({
    where: { slug: TENANT_SLUG },
    update: {},
    create: {
      slug: TENANT_SLUG,
      name: 'Dr. Scent (development tenant)',
      defaultLanguage: 'ar',
      timezone: 'Asia/Dubai',
    },
  });
  console.log(`tenant      ${tenant.id}  ${tenant.slug}`);

  const user = await prisma.user.upsert({
    where: { tenantId_email: { tenantId: tenant.id, email: 'admin@drscent.local' } },
    update: {},
    create: {
      tenantId: tenant.id,
      email: 'admin@drscent.local',
      fullName: 'Platform Owner (dev)',
      role: 'OWNER',
      isActive: true,
    },
  });
  console.log(`user        ${user.id}  ${user.email}`);

  const phone = normalizePhone('971500000001');
  if (!phone) throw new Error('seed phone failed to normalize');

  const customer = await prisma.customer.upsert({
    where: { tenantId_identityKey: { tenantId: tenant.id, identityKey: phone.digits } },
    update: {},
    create: {
      tenantId: tenant.id,
      identityKey: phone.digits,
      identityKind: 'PHONE',
      normalizedPhone: phone.digits,
      waIdentity: phone.chatId,
      fullName: 'Demo Customer (dev seed)',
      preferredLanguage: 'ar',
      status: 'ACTIVE',
      tags: ['dev-seed'],
      notes: 'Seeded by packages/database/src/seed.ts for phase-1 verification. Safe to delete.',
    },
  });
  console.log(`customer    ${customer.id}  ${customer.identityKey}`);

  const threadId = `dev-thread-${customer.id}`;
  const conversation = await prisma.conversation.upsert({
    where: { tenantId_threadId: { tenantId: tenant.id, threadId } },
    update: {},
    create: {
      tenantId: tenant.id,
      customerId: customer.id,
      threadId,
      status: 'AI_ACTIVE',
      language: 'ar',
      subject: 'Phase 1 seed conversation',
      lastMessageAt: new Date(),
      messages: {
        create: [
          {
            tenantId: tenant.id,
            direction: 'INBOUND',
            senderType: 'CUSTOMER',
            type: 'TEXT',
            body: 'وين طلبي؟',
            externalId: `seed-in-${customer.id}`,
            status: 'DELIVERED',
            sentAt: new Date(),
          },
          {
            tenantId: tenant.id,
            direction: 'OUTBOUND',
            senderType: 'SYSTEM',
            type: 'TEXT',
            body: 'seed ack - the Phase 1 API created this row',
            externalId: `seed-out-${customer.id}`,
            status: 'SENT',
            sentAt: new Date(),
          },
        ],
      },
    },
  });
  console.log(`conversation ${conversation.id}  thread=${conversation.threadId}`);

  const counts = {
    tenants: await prisma.tenant.count(),
    users: await prisma.user.count(),
    customers: await prisma.customer.count(),
    conversations: await prisma.conversation.count(),
    messages: await prisma.message.count(),
  };
  console.log('counts     ', JSON.stringify(counts));

  await prisma.$disconnect();
}

main().catch((err: unknown) => {
  console.error('seed failed:', err);
  process.exit(1);
});
