import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/prisma/client';

export * from './generated/prisma/client';
export { Prisma } from './generated/prisma/client';

let shared: PrismaClient | undefined;

/**
 * Prisma 7 talks to PostgreSQL through a driver adapter (no Rust engine).
 * Business code never receives this object directly - it is injected into
 * repositories/services that always scope queries by tenantId.
 */
export function createPrismaClient(datasourceUrl?: string): PrismaClient {
  const connectionString = datasourceUrl ?? process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL is not set - cannot create PrismaClient');

  // Pool options matter for fail-fast behaviour: without connectionTimeoutMillis,
  // a wrong DATABASE_URL makes the client retry until the process is killed instead
  // of letting the API boot-fail with a clear error.
  const adapter = new PrismaPg({
    connectionString,
    max: 10,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    keepAlive: true,
  });
  return new PrismaClient({ adapter });
}

/** Process-wide singleton (Nest injects this; tests may override). */
export function getPrismaClient(): PrismaClient {
  if (!shared) shared = createPrismaClient(process.env.DATABASE_URL);
  return shared;
}

export async function disconnectPrisma(): Promise<void> {
  if (shared) {
    await shared.$disconnect();
    shared = undefined;
  }
}
