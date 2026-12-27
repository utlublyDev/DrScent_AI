import { Controller, Headers, HttpCode, Post, Req, Res, type RawBodyRequest } from '@nestjs/common';
import type { Request, Response } from 'express';
import { WebhooksService } from './webhooks.service';

/**
 * Public provider webhook endpoint.
 *
 * It carries NO tenant guard on purpose: the tenant is derived from the verified
 * session, never from a client-supplied header. Authentication is the provider
 * signature (HMAC-SHA512 over the raw body).
 */
@Controller('api/v1/webhooks')
export class WebhooksController {
  constructor(private readonly webhooks: WebhooksService) {}

  @Post('waha')
  @HttpCode(202)
  async waha(
    @Req() req: RawBodyRequest<Request>,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Res({ passthrough: true }) res: Response,
  ) {
    const raw = req.rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}));
    const result = await this.webhooks.ingest(raw, headers);
    // Duplicates are answered 200 so the provider stops retrying the same event.
    res.status(result.status === 'duplicate' ? 200 : 202);
    return result;
  }
}
