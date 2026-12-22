import {
  Body, Controller, Header, HttpCode, HttpException, Inject, InternalServerErrorException, Param, Post, Req, Res, ServiceUnavailableException, UnauthorizedException,
} from '@nestjs/common';
import { AccessError } from '@samud/engine';
import type { Request, Response } from 'express';
import { AuthService, type EnrollmentProof, type IssuedToken } from './auth.service';
import { acceptInvitationRequest, confirmRequest, createInvitationRequest, enrollRequest, invitationIdRequest, loginRequest, manageInvitationRequest, parseAuthRequest, recoverRequest, verifyRequest } from './auth-requests';

const client = (request: Request) => request.socket.remoteAddress ?? 'unknown';
const sessionResult = (result: IssuedToken) => ({ tokenType: 'Bearer', accessToken: result.token, expiresAt: result.expiresAt });

@Controller('api/auth')
export class AuthController {
  constructor(@Inject(AuthService) private readonly auth: AuthService) {}

  @Post('login')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async login(@Body() body: unknown, @Req() request: Request, @Res({ passthrough: true }) response: Response) {
    const input = parseAuthRequest(loginRequest, body);
    return safeAuth(async () => {
      const result = await this.auth.login(input.tenant, input.login, input.password, client(request));
      if ('challengeToken' in result) {
        response.status(202);
        return result;
      }
      return sessionResult(result);
    });
  }

  @Post('login/verify')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async verify(@Body() body: unknown, @Req() request: Request) {
    const input = parseAuthRequest(verifyRequest, body);
    return safeAuth(async () => sessionResult(await this.auth.verifyChallenge(input.challengeToken, input.code, client(request))));
  }

  @Post('login/recover')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async recover(@Body() body: unknown, @Req() request: Request) {
    const input = parseAuthRequest(recoverRequest, body);
    return safeAuth(() => this.auth.recover(input.challengeToken, input.recoveryCode, client(request)));
  }

  @Post('mfa/enroll')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async enroll(@Body() body: unknown, @Req() request: Request) {
    const input = parseAuthRequest(enrollRequest, body);
    return safeAuth(async () => this.auth.enrollMfa(await this.enrollmentProof(input, request), client(request)));
  }

  @Post('mfa/confirm')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async confirm(@Body() body: unknown, @Req() request: Request) {
    const input = parseAuthRequest(confirmRequest, body);
    return safeAuth(async () => this.auth.confirmMfa(await this.enrollmentProof(input, request), input.enrollmentId, input.code, client(request)));
  }

  @Post('invitations')
  @HttpCode(202)
  @Header('Cache-Control', 'no-store')
  async invite(@Body() body: unknown, @Req() request: Request) {
    const input = parseAuthRequest(createInvitationRequest, body);
    return safeAuth(async () => this.auth.createInvitation(await this.session(request), input, client(request)));
  }

  @Post('invitations/:id/resend')
  @HttpCode(202)
  @Header('Cache-Control', 'no-store')
  async resend(@Param('id') id: string, @Body() body: unknown, @Req() request: Request) {
    const input = parseAuthRequest(manageInvitationRequest, body);
    const invitationId = parseAuthRequest(invitationIdRequest, id);
    return safeAuth(async () => this.auth.resendInvitation(await this.session(request), invitationId, input, client(request)));
  }

  @Post('invitations/:id/revoke')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async revoke(@Param('id') id: string, @Body() body: unknown, @Req() request: Request) {
    const input = parseAuthRequest(manageInvitationRequest, body);
    const invitationId = parseAuthRequest(invitationIdRequest, id);
    return safeAuth(async () => this.auth.revokeInvitation(await this.session(request), invitationId, input, client(request)));
  }

  @Post('invitations/accept')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async accept(@Body() body: unknown, @Req() request: Request) {
    const input = parseAuthRequest(acceptInvitationRequest, body);
    return safeAuth(() => this.auth.acceptInvitation(input, client(request)));
  }

  private async session(request: Request) {
    const header = request.header('authorization');
    const bearer = header && /^Bearer (nx1\.[a-z0-9][a-z0-9_-]{0,62}\.[A-Za-z0-9_-]{43})$/i.exec(header);
    if (!bearer || bearer[0] !== header) throw new UnauthorizedException('A login session is required');
    const token = await this.auth.authenticate(bearer[1]);
    if (token.kind !== 'session') throw new UnauthorizedException('A login session is required');
    return token;
  }

  private async enrollmentProof(input: { recoveryToken: string } | { password: string }, request: Request): Promise<EnrollmentProof> {
    const header = request.header('authorization');
    if ('recoveryToken' in input && header === undefined) return input;
    if (!('password' in input)) throw new UnauthorizedException('A login session or recovery credential is required');
    return { token: await this.session(request), password: input.password };
  }
}

/** SQL/crypto failures can contain implementation details. Keep them out of both responses and the global error logger. */
async function safeAuth<T>(work: () => Promise<T>): Promise<T> {
  try { return await work(); } catch (error) {
    if (error instanceof AccessError) throw error;
    if (error instanceof HttpException && error.getStatus() < 500) throw error;
    if (error instanceof ServiceUnavailableException) throw new ServiceUnavailableException('Authentication unavailable');
    throw new InternalServerErrorException('Authentication unavailable');
  }
}
