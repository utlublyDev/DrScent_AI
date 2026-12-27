import type { Request } from 'express';
import type { Tenant } from '@drscent/database';

export interface TenantContext {
  tenantId: string;
  tenantSlug: string;
  tenantName: string;
  defaultLanguage: string;
}

export interface AuthenticatedRequest extends Request {
  tenant?: TenantContext;
  tenantEntity?: Tenant;
}
