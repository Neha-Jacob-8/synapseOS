import { RateLimit } from '../../../../shared/rate-limit/rate-limit';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import {
  AccessPolicy,
  NotFoundError,
  UnauthorizedError,
  type AuthenticatedActor,
} from '../../../../shared/kernel';
import {
  AllowDuringPasswordRotation,
  CurrentActor,
  Public,
  type AuthenticatedRequest,
} from '../../../../shared/auth';
import type { Identity } from '../../domain/identity.entity';
import { IdentityRepository } from '../../application/ports/identity.repository';
import type { IssuedSession } from '../../application/services/session-issuer.service';
import { ChangePasswordUseCase } from '../../application/use-cases/change-password.use-case';
import { LogInUseCase } from '../../application/use-cases/log-in.use-case';
import { LogOutUseCase } from '../../application/use-cases/log-out.use-case';
import { RefreshSessionUseCase } from '../../application/use-cases/refresh-session.use-case';
import {
  ChangePasswordDto,
  LogInDto,
  LogOutDto,
  SessionResponse,
  type ActorResponse,
} from './dto/auth.dto';
import { REFRESH_COOKIE, RefreshCookie } from './refresh-cookie';

@ApiTags('auth')
@Controller({ path: 'auth', version: '1' })
export class AuthController {
  constructor(
    private readonly logIn: LogInUseCase,
    private readonly refreshSession: RefreshSessionUseCase,
    private readonly logOut: LogOutUseCase,
    private readonly changePassword: ChangePasswordUseCase,
    private readonly identities: IdentityRepository,
    private readonly policy: AccessPolicy,
    private readonly cookie: RefreshCookie,
  ) {}

  @Public()
  @RateLimit('login')
  @Post('login')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Exchange credentials for a session',
    description:
      'Returns an access token in the body and sets an httpOnly refresh cookie. A user with ' +
      'an outstanding temporary password still receives a session — `mustChangePassword` is ' +
      'true and every other endpoint returns 412 until the password is rotated.',
  })
  @ApiResponse({ status: 200, type: SessionResponse })
  @ApiResponse({ status: 401, description: 'Invalid credentials. Identical for every cause.' })
  async login(
    @Body() body: LogInDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<SessionResponse> {
    const result = await this.logIn.execute({
      method: 'password',
      email: body.email,
      password: body.password,
    });

    if (result.isErr()) throw result.unwrapErr();

    const { identity, session, mustChangePassword } = result.unwrap();
    this.cookie.set(response, session.refreshToken, session.refreshTokenExpiresAt);

    return this.toSessionResponse(identity, session, mustChangePassword);
  }

  /**
   * Public because the caller's access token has, by definition, expired — that
   * is why they are refreshing. The refresh COOKIE is the credential here, and
   * it is verified by the use case.
   */
  @Public()
  @RateLimit('session')
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Rotate the session',
    description:
      'Consumes the refresh cookie and issues a new pair. Refresh tokens are single-use: ' +
      'presenting one twice is treated as a leak and revokes every session in that lineage.',
  })
  @ApiResponse({ status: 200, type: SessionResponse })
  async refresh(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<SessionResponse> {
    const token = readRefreshCookie(request);
    if (token === null) {
      throw new UnauthorizedError('Session is no longer valid', 'auth.session_invalid');
    }

    const result = await this.refreshSession.execute(token);

    if (result.isErr()) {
      // Clear the cookie on failure. Leaving a dead cookie in place makes the
      // client retry the same doomed refresh on every page load.
      this.cookie.clear(response);
      throw result.unwrapErr();
    }

    const { identity, session, mustChangePassword } = result.unwrap();
    this.cookie.set(response, session.refreshToken, session.refreshTokenExpiresAt);

    return this.toSessionResponse(identity, session, mustChangePassword);
  }

  @ApiBearerAuth('access-token')
  @AllowDuringPasswordRotation()
  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'End the session',
    description: 'Revokes the refresh lineage and denylists the access token. Always succeeds.',
  })
  @ApiResponse({ status: 204, description: 'Signed out.' })
  async logout(
    @Body() body: LogOutDto,
    @Req() request: AuthenticatedRequest,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    const claims = request.claims;
    if (claims === undefined) return;

    await this.logOut.execute({
      userId: claims.userId,
      sessionFamilyId: claims.sessionFamilyId,
      tokenId: claims.tokenId,
      refreshToken: readRefreshCookie(request) ?? undefined,
      everywhere: body.everywhere === true,
    });

    this.cookie.clear(response);
  }

  @ApiBearerAuth('access-token')
  @AllowDuringPasswordRotation()
  @Post('password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Change your own password',
    description:
      'Completes a forced rotation, or is used voluntarily. Every existing session is ' +
      'revoked and a fresh pair is returned, so the caller stays signed in here and nowhere else.',
  })
  @ApiResponse({ status: 200, type: SessionResponse })
  @ApiResponse({ status: 401, description: 'Current password is incorrect.' })
  @ApiResponse({ status: 400, description: 'New password fails the strength policy.' })
  async password(
    @CurrentActor() actor: AuthenticatedActor,
    @Body() body: ChangePasswordDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<SessionResponse> {
    const result = await this.changePassword.execute({
      userId: actor.userId,
      currentPassword: body.currentPassword,
      newPassword: body.newPassword,
    });

    if (result.isErr()) throw result.unwrapErr();

    const session = result.unwrap();
    this.cookie.set(response, session.refreshToken, session.refreshTokenExpiresAt);

    const identity = await this.identities.findById(actor.userId);
    if (identity === null) throw new NotFoundError('Account', 'identity.not_found');

    return this.toSessionResponse(identity, session, false);
  }

  @ApiBearerAuth('access-token')
  @Get('me')
  @ApiOperation({
    summary: 'The current user and their capabilities',
    description:
      'Capabilities are returned explicitly so the frontend never has to infer permissions ' +
      'from the role name — Admin and HR hold disjoint sets, not nested ones (§1.2).',
  })
  @ApiResponse({ status: 200 })
  async me(@CurrentActor() actor: AuthenticatedActor): Promise<ActorResponse> {
    const identity = await this.identities.findById(actor.userId);
    if (identity === null) throw new NotFoundError('Account', 'identity.not_found');
    return this.toActor(identity);
  }

  private toSessionResponse(
    identity: Identity,
    session: IssuedSession,
    mustChangePassword: boolean,
  ): SessionResponse {
    return {
      accessToken: session.accessToken,
      accessTokenExpiresAt: session.accessTokenExpiresAt.toISOString(),
      mustChangePassword,
      user: this.toActor(identity),
    };
  }

  private toActor(identity: Identity): ActorResponse {
    return {
      id: identity.id,
      email: identity.email.value,
      displayName: identity.displayName,
      role: identity.role,
      status: identity.status,
      capabilities: [...this.policy.capabilitiesOf(identity.role)],
    };
  }
}

/** The refresh token never appears in a body or a header — only this cookie. */
const readRefreshCookie = (request: Request): string | null => {
  const cookies = (request as Request & { cookies?: Record<string, string> }).cookies;
  const token = cookies?.[REFRESH_COOKIE];
  return typeof token === 'string' && token.length > 0 ? token : null;
};
