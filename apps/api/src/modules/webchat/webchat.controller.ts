import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Post,
  Query,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  webchatCodeSchema,
  webchatEmailStartSchema,
  webchatMessageSchema,
  webchatPhoneStartSchema,
  webchatSessionSchema,
  webchatStreamQuerySchema,
  type WebchatCodeInput,
  type WebchatEmailStartInput,
  type WebchatMessageInput,
  type WebchatPhoneStartInput,
  type WebchatSessionInput,
} from '@drscent/shared';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { WebchatService } from './webchat.service';
import { WebchatOriginGuard } from './webchat.guard';

/**
 * The public website chat API.
 *
 * Thin by design: every rule (tenant, session, rate limit, identity) lives in WebchatService.
 * Nothing here accepts a tenant id, a customer id or a conversation id - the bearer token is
 * the only credential, so a browser cannot address anyone else's data even by guessing ids.
 */
@Controller('api/v1/webchat')
@UseGuards(WebchatOriginGuard)
export class WebchatController {
  constructor(private readonly webchat: WebchatService) {}

  /** Create a session, or resume one by passing its token back. */
  @Post('session')
  @HttpCode(201)
  create(
    @Body(new ZodValidationPipe(webchatSessionSchema)) body: WebchatSessionInput,
    @Req() req: Request,
  ) {
    return this.webchat.createOrResume(body, {
      ip: req.ip,
      userAgent: req.header('user-agent') ?? undefined,
    });
  }

  /**
   * History + identity state for a live session (the widget calls this on reload).
   * Header only: a session token in a URL ends up in logs, proxies and Referer headers, so the
   * query form is reserved for the one endpoint that physically cannot send a header (/stream).
   */
  @Get('session')
  session(@Headers('authorization') auth?: string) {
    return this.webchat.history(bearerToken(auth));
  }

  /** Store a visitor message and queue the shared agent. 202: the reply arrives on the stream. */
  @Post('messages')
  @HttpCode(202)
  async post(
    @Body(new ZodValidationPipe(webchatMessageSchema)) body: WebchatMessageInput,
    @Req() req: Request,
    @Headers('authorization') auth?: string,
  ) {
    return this.webchat.postMessage(bearerToken(auth), body, { ip: req.ip });
  }

  /**
   * Server-sent events. EventSource cannot set an Authorization header, so the token is a
   * query parameter here (it is a bearer credential either way, and the stream is read-only).
   */
  @Get('stream')
  async stream(
    @Query(new ZodValidationPipe(webchatStreamQuerySchema)) q: { token: string; after?: string },
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    await this.webchat.stream(q.token, q.after, res, (stop) => req.on('close', stop));
  }

  // ------------------------------------------------------------- identity

  /** Start the email OTP that unlocks order data for this visitor. */
  @Post('verify/email')
  @HttpCode(202)
  startEmail(
    @Body(new ZodValidationPipe(webchatEmailStartSchema)) body: WebchatEmailStartInput,
    @Headers('authorization') auth: string | undefined,
    @Req() req: Request,
  ) {
    return this.webchat.startEmailVerification(bearerToken(auth), body.email, { ip: req.ip });
  }

  /** Confirm the emailed code. Only the backend decides whether it is valid. */
  @Post('verify/email/confirm')
  @HttpCode(200)
  confirmEmail(
    @Body(new ZodValidationPipe(webchatCodeSchema)) body: WebchatCodeInput,
    @Headers('authorization') auth: string | undefined,
    @Req() req: Request,
  ) {
    return this.webchat.confirmEmailVerification(bearerToken(auth), body.code, { ip: req.ip });
  }

  /** Send a code over WhatsApp to the number this visitor claims. */
  @Post('link/phone')
  @HttpCode(202)
  startPhone(
    @Body(new ZodValidationPipe(webchatPhoneStartSchema)) body: WebchatPhoneStartInput,
    @Headers('authorization') auth: string | undefined,
    @Req() req: Request,
  ) {
    return this.webchat.startPhoneLink(bearerToken(auth), body.phoneNumber, { ip: req.ip });
  }

  /** Confirm the WhatsApp code: proves the number and folds this web identity into it. */
  @Post('link/phone/confirm')
  @HttpCode(200)
  confirmPhone(
    @Body(new ZodValidationPipe(webchatCodeSchema)) body: WebchatCodeInput,
    @Headers('authorization') auth: string | undefined,
    @Req() req: Request,
  ) {
    return this.webchat.confirmPhoneLink(bearerToken(auth), body.code, { ip: req.ip });
  }
}

/**
 * `Authorization: Bearer <token>`, and nothing else.
 *
 * The query-string form exists on exactly one route - GET /stream - because EventSource cannot
 * set headers. Everywhere else a token in the URL is a token in a log file, so a missing header
 * is a 401 rather than a silent fall-back.
 */
function bearerToken(auth: string | undefined): string {
  const header = (auth ?? '').trim();
  if (!header.toLowerCase().startsWith('bearer ')) {
    throw new UnauthorizedException({
      code: 'SESSION_TOKEN_REQUIRED',
      message: 'Authorization: Bearer <session token> header required',
    });
  }
  const token = header.slice(7).trim();
  if (!token) {
    throw new UnauthorizedException({
      code: 'SESSION_TOKEN_REQUIRED',
      message: 'Authorization: Bearer <session token> header required',
    });
  }
  return token;
}
