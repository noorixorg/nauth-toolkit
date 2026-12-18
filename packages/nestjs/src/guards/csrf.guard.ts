import { Injectable, CanActivate, ExecutionContext, Inject, Logger, Optional } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  NAuthConfig,
  NAuthException,
  AuthErrorCode,
  resolveDeliveryForRequest,
  getAccessTokenCookieName,
  getRefreshTokenCookieName,
} from '@nauth-toolkit/core';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import { TOKEN_DELIVERY_KEY, RouteDelivery } from '../decorators/token-delivery.decorator';
import { CsrfService } from '../services/csrf.service';
import { TokenDeliveryHttpService } from '../services/token-delivery-http.service';

/**
 * CSRF Guard
 *
 * Validates CSRF tokens for state-changing requests when using cookie-based token delivery.
 * CSRF protection prevents Cross-Site Request Forgery attacks.
 *
 * Security Rules:
 * - On by default: enforced with the default cookie and header names even when the application
 *   has no `security.csrf` block. Off only when `security.csrf.enabled` is `false`
 * - Only enforces for cookie-based token delivery (cookies or hybrid with web origins)
 * - Skips safe HTTP methods (GET, HEAD, OPTIONS)
 * - Skips excluded paths from configuration
 * - Validates CSRF token from header matches cookie value
 *
 * @example
 * ```typescript
 * // Applied globally via AuthModule when tokenDelivery.method === 'cookies' or 'hybrid'
 * // Or applied per-route:
 * @UseGuards(CsrfGuard)
 * @Post('sensitive-action')
 * async sensitiveAction() { ... }
 * ```
 */
@Injectable()
export class CsrfGuard implements CanActivate {
  private readonly logger = new Logger(CsrfGuard.name);

  constructor(
    @Inject('NAUTH_CONFIG')
    private readonly config: NAuthConfig,
    private readonly csrfService: CsrfService,
    private readonly reflector: Reflector,
    @Optional()
    private readonly tokenDelivery?: TokenDeliveryHttpService,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    // Only operate in HTTP context
    if (context.getType() !== 'http') {
      return true;
    }

    const request = context.switchToHttp().getRequest();
    const csrfConfig = this.config.security?.csrf;

    // Protection is on by default. A missing `security.csrf` block means "use the defaults",
    // not "off": skipping here left every cookie-mode application that never wrote the block
    // with no CSRF check at all. Only an explicit `enabled: false` turns it off.
    if (!this.csrfService.isEnabled()) {
      return true;
    }

    // Skip for safe HTTP methods (GET, HEAD, OPTIONS)
    if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
      if (request.method !== 'OPTIONS') {
        this.issueTokenIfMissing(context);
      }
      return true;
    }

    // Skip if route is marked as public
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) {
      return true;
    }

    // Skip excluded paths
    if (csrfConfig?.excludedPaths?.some((path) => request.url.startsWith(path))) {
      return true;
    }

    // Determine token delivery method
    const deliveryConfig = this.config.tokenDelivery;
    const routeMode = this.reflector.get<RouteDelivery>(TOKEN_DELIVERY_KEY, context.getHandler());
    const method = deliveryConfig?.method || 'json';
    let effective: 'cookies' | 'json' = 'json';

    if (routeMode) {
      effective = routeMode;
    } else if (method === 'hybrid') {
      // ============================================================================
      // HYBRID MODE: Prefer the credential that is actually present
      // ============================================================================
      // Match AuthGuard logic: if client sends Bearer token, treat as JSON mode
      // This prevents CSRF enforcement for mobile apps using Bearer tokens
      // Handle case-insensitive header lookup (Express uses lowercase, Fastify may use original case)
      const authHeader: string | undefined =
        (request.headers?.authorization as string | undefined) ||
        (request.headers?.Authorization as string | undefined);
      const headerToken = authHeader?.startsWith('Bearer ') ? authHeader.substring(7) : null;
      const accessTokenCookieName = getAccessTokenCookieName(this.config);
      const cookieToken: string | undefined = request.cookies?.[accessTokenCookieName];

      if (headerToken && !cookieToken) {
        effective = 'json';
      } else if (cookieToken && !headerToken) {
        effective = 'cookies';
      } else {
        // Both present, neither present, or edge case - fall back to origin-based
        effective = resolveDeliveryForRequest(request, deliveryConfig?.hybridPolicy);
      }
    } else if (method === 'cookies') {
      effective = 'cookies';
    } else {
      effective = 'json';
    }

    // Only enforce CSRF for cookie-based token delivery
    if (effective !== 'cookies') {
      return true; // JSON mode doesn't need CSRF (Bearer tokens are CSRF-safe)
    }

    // ============================================================================
    // CSRF ENFORCEMENT CONDITION (SECURITY-CRITICAL)
    // ============================================================================
    // CSRF protection is only meaningful when a request is authenticated via cookies.
    // In hybrid deployments, non-browser clients (mobile/M2M/webhooks) may have no Origin
    // header; delivery resolution safely defaults to 'cookies' to avoid leaking tokens to
    // browsers. Enforcing CSRF purely based on that fallback would block legitimate
    // non-cookie requests while adding no security.
    //
    // Therefore, enforce CSRF only when an auth cookie is actually present.
    const accessTokenCookieName = getAccessTokenCookieName(this.config);
    const refreshTokenCookieName = getRefreshTokenCookieName(this.config);
    const hasAuthCookie = Boolean(
      request.cookies?.[accessTokenCookieName] || request.cookies?.[refreshTokenCookieName],
    );

    if (!hasAuthCookie) {
      return true;
    }

    // Validate CSRF token
    const cookieName = this.csrfService.getCookieName();
    const headerName = this.csrfService.getHeaderName();
    const csrfToken = request.headers[headerName.toLowerCase()] as string | undefined;
    const csrfCookie = request.cookies?.[cookieName] as string | undefined;

    if (!csrfToken) {
      throw new NAuthException(AuthErrorCode.CSRF_TOKEN_MISSING, `CSRF token missing in header: ${headerName}`);
    }

    if (!csrfCookie) {
      throw new NAuthException(AuthErrorCode.CSRF_TOKEN_MISSING, `CSRF token missing in cookie: ${cookieName}`);
    }

    if (csrfToken !== csrfCookie) {
      throw new NAuthException(AuthErrorCode.CSRF_TOKEN_INVALID, 'CSRF token mismatch');
    }

    return true;
  }

  /**
   * Hand a cookie-authenticated browser a CSRF cookie on a safe request when it has none.
   *
   * Login and refresh are what normally issue it. Without this, a browser that signed in before
   * CSRF was enforced would have its writes refused until the access token expired and it
   * refreshed. Best effort: a response that cannot set cookies must not fail a read.
   *
   * @param context - The current execution context
   */
  private issueTokenIfMissing(context: ExecutionContext): void {
    if (!this.tokenDelivery) {
      return;
    }
    try {
      const http = context.switchToHttp();
      this.tokenDelivery.ensureCsrfCookie(http.getRequest(), http.getResponse());
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.debug(`Could not issue a CSRF cookie on a safe request: ${message}`);
    }
  }
}
