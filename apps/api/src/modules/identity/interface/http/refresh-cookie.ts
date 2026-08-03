import { Injectable } from '@nestjs/common';
import type { CookieOptions, Response } from 'express';
import { AppConfig } from '../../../../shared/config/config.module';

export const REFRESH_COOKIE = 'synapseos_refresh';

/**
 * Must match the mounted route exactly, including the global `api` prefix set
 * in main.ts. A cookie scoped to `/v1/auth` when the route is `/api/v1/auth`
 * is never sent, and the failure looks like "refresh always returns 401" with
 * nothing in the logs to explain it.
 */
export const REFRESH_COOKIE_PATH = '/api/v1/auth';

/**
 * Refresh-token cookie handling (§2.5).
 *
 * The token pair is split deliberately:
 *
 *   access token  → memory, sent as `Authorization: Bearer`. Never persisted,
 *                   so an XSS payload has to be running at the moment of an
 *                   API call to steal one, and what it steals expires quickly.
 *   refresh token → httpOnly cookie. JavaScript cannot read it at all.
 *
 * The alternative — refresh token in localStorage — is readable by any script
 * on the page, which is the failure mode that turns a minor XSS into permanent
 * account access.
 */
@Injectable()
export class RefreshCookie {
  constructor(private readonly config: AppConfig) {}

  set(response: Response, token: string, expiresAt: Date): void {
    response.cookie(REFRESH_COOKIE, token, { ...this.options(), expires: expiresAt });
  }

  clear(response: Response): void {
    // Attributes must match the ones used to set it, or the browser treats it
    // as a different cookie and silently keeps the original.
    response.clearCookie(REFRESH_COOKIE, this.options());
  }

  private options(): CookieOptions {
    const sameSite = this.config.get('AUTH_COOKIE_SAMESITE');
    const domain = this.config.get('AUTH_COOKIE_DOMAIN');

    return {
      httpOnly: true,
      /**
       * `SameSite=None` is only honoured together with `Secure`, and the
       * cross-origin frontend requires `None`. Tying the two together here
       * means a misconfiguration cannot produce a cookie the browser silently
       * drops on every cross-site request.
       */
      secure: sameSite === 'none' || this.config.isProduction,
      sameSite,
      /**
       * Scoped to the auth routes. A cookie on `/` rides along with every
       * request to the API, which is a wider blast radius than refresh needs —
       * and the only endpoints that read it are here.
       */
      path: REFRESH_COOKIE_PATH,
      ...(domain === undefined ? {} : { domain }),
    };
  }
}
