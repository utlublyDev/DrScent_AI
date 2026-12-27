import { z } from 'zod';

export const tenantSlugSchema = z
  .string()
  .min(2)
  .max(48)
  .regex(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/, 'slug must be lowercase alphanumeric with hyphens');

export const createTenantSchema = z.object({
  slug: tenantSlugSchema,
  name: z.string().min(2).max(120),
  defaultLanguage: z.enum(['ar', 'en']).default('ar'),
  timezone: z.string().min(1).max(64).default('Asia/Dubai'),
});

export type CreateTenantInput = z.infer<typeof createTenantSchema>;

export const tenantIdParamSchema = z.object({
  tenantId: z.uuid(),
});
