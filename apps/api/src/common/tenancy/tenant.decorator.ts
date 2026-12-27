import { createParamDecorator, ExecutionContext, InternalServerErrorException } from '@nestjs/common';
import type { AuthenticatedRequest, TenantContext } from '../http/request.types';

/** Injects the verified tenant context. Requires TenantGuard on the route. */
export const Tenant = createParamDecorator((_data: unknown, ctx: ExecutionContext): TenantContext => {
  const req = ctx.switchToHttp().getRequest<AuthenticatedRequest>();
  if (!req.tenant) throw new InternalServerErrorException('Tenant context missing - is TenantGuard applied?');
  return req.tenant;
});
