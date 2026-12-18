/**
 * CSRF Protection Service
 *
 * Handles CSRF token generation and validation for cookie-based authentication.
 * Uses cryptographically secure random tokens.
 */

import * as crypto from 'crypto';
import { NAuthConfig } from '../index';
import { NAuthCookieOptions } from '../platform/interfaces';

export class CsrfService {
  private readonly cookieName: string;
  private readonly headerName: string;
  private readonly cookieOptions: NAuthCookieOptions;
  private readonly enabled: boolean;

  constructor(config: NAuthConfig) {
    this.enabled = config.security?.csrf?.enabled !== false;
    this.cookieName = config.security?.csrf?.cookieName || 'nauth_csrf_token';
    this.headerName = config.security?.csrf?.headerName || 'x-csrf-token';
    this.cookieOptions = config.security?.csrf?.cookieOptions || {};
  }

  /**
   * Generate a new CSRF token
   * @returns Random 32-byte token as hex string
   */
  generateToken(): string {
    return crypto.randomBytes(32).toString('hex');
  }

  /**
   * Validate CSRF token
   * Compares token from request header with token from cookie.
   * Uses constant-time comparison to prevent timing attacks.
   */
  validateToken(headerToken: string, cookieToken: string): boolean {
    if (!headerToken || !cookieToken) {
      return false;
    }
    const header = Buffer.from(headerToken);
    const cookie = Buffer.from(cookieToken);
    // timingSafeEqual throws on a length mismatch, which would turn a wrong token into a 500
    if (header.length !== cookie.length) {
      return false;
    }
    // Constant-time comparison
    return crypto.timingSafeEqual(header, cookie);
  }

  /**
   * Whether CSRF protection is on.
   *
   * @returns `false` only when `security.csrf.enabled` is explicitly `false`
   */
  isEnabled(): boolean {
    return this.enabled;
  }

  getCookieName(): string {
    return this.cookieName;
  }

  getHeaderName(): string {
    return this.headerName;
  }

  getCookieOptions(): NAuthCookieOptions {
    return this.cookieOptions;
  }
}
