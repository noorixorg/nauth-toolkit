/**
 * CSRF Guard Unit Tests
 *
 * Tests CSRF protection guard functionality.
 */

import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { CsrfGuard } from './csrf.guard';
import { CsrfService } from '../services/csrf.service';
import { TokenDeliveryHttpService } from '../services/token-delivery-http.service';
import { NAuthConfig, NAuthException, AuthErrorCode } from '@nauth-toolkit/core';

describe('CsrfGuard', () => {
  let guard: CsrfGuard;
  let mockCsrfService: jest.Mocked<CsrfService>;
  let mockReflector: jest.Mocked<Reflector>;
  let mockConfig: NAuthConfig;
  let mockExecutionContext: ExecutionContext;
  let mockRequest: any;
  const mockResponse = { cookie: jest.fn() };

  function createHttpContext(requestOverrides: any = {}): ExecutionContext {
    mockRequest = {
      method: 'POST',
      headers: {},
      cookies: {},
      url: '/test',
      ...requestOverrides,
    };

    return {
      getType: () => 'http',
      switchToHttp: () => ({
        getRequest: () => mockRequest,
        getResponse: () => mockResponse,
      }),
      getHandler: () => ({}),
      getClass: () => ({}),
    } as any;
  }

  beforeEach(() => {
    mockCsrfService = {
      getCookieName: jest.fn().mockReturnValue('nauth_csrf_token'),
      getHeaderName: jest.fn().mockReturnValue('x-csrf-token'),
      validateToken: jest.fn().mockReturnValue(true),
      isEnabled: jest.fn().mockReturnValue(true),
    } as any;

    mockReflector = {
      getAllAndOverride: jest.fn().mockReturnValue(false),
      get: jest.fn().mockReturnValue(undefined),
    } as any;

    mockConfig = {
      jwt: {
        accessToken: { secret: 'test', expiresIn: 3600 },
        refreshToken: { secret: 'test', expiresIn: 86400 },
      },
      security: {
        csrf: {
          cookieName: 'nauth_csrf_token',
          headerName: 'x-csrf-token',
        },
      },
    } as NAuthConfig;

    mockExecutionContext = createHttpContext();
    guard = new CsrfGuard(mockConfig, mockCsrfService, mockReflector);
  });

  describe('canActivate', () => {
    it('should return true for non-HTTP context', () => {
      const rpcContext = {
        getType: () => 'rpc',
        switchToHttp: () => ({
          getRequest: () => ({}),
        }),
      } as any;
      expect(guard.canActivate(rpcContext)).toBe(true);
    });

    describe('an application with no security.csrf block', () => {
      // The block used to be what switched the guard on, so a cookie-mode application that
      // never wrote it had no CSRF check at all.
      const unconfigured = (): NAuthConfig =>
        ({ jwt: mockConfig.jwt, tokenDelivery: { method: 'cookies' } }) as NAuthConfig;

      it('refuses a cookie-authenticated write that carries no CSRF token', () => {
        const unconfiguredGuard = new CsrfGuard(unconfigured(), mockCsrfService, mockReflector);
        const ctx = createHttpContext({ method: 'POST', cookies: { nauth_access_token: 'access-token' } });

        let thrown: unknown;
        try {
          unconfiguredGuard.canActivate(ctx);
        } catch (error) {
          thrown = error;
        }

        expect(thrown).toBeInstanceOf(NAuthException);
        expect((thrown as NAuthException).code).toBe(AuthErrorCode.CSRF_TOKEN_MISSING);
      });

      it('accepts a write whose header matches the cookie', () => {
        const unconfiguredGuard = new CsrfGuard(unconfigured(), mockCsrfService, mockReflector);
        const ctx = createHttpContext({
          method: 'POST',
          headers: { 'x-csrf-token': 'token123' },
          cookies: { nauth_csrf_token: 'token123', nauth_access_token: 'access-token' },
        });

        expect(unconfiguredGuard.canActivate(ctx)).toBe(true);
      });

      it('still lets a request with no auth cookie through', () => {
        const unconfiguredGuard = new CsrfGuard(unconfigured(), mockCsrfService, mockReflector);

        expect(unconfiguredGuard.canActivate(createHttpContext({ method: 'POST' }))).toBe(true);
      });
    });

    it('lets everything through when CSRF is switched off with enabled: false', () => {
      mockCsrfService.isEnabled.mockReturnValue(false);
      const offGuard = new CsrfGuard(
        { jwt: mockConfig.jwt, tokenDelivery: { method: 'cookies' } } as NAuthConfig,
        mockCsrfService,
        mockReflector,
      );
      const ctx = createHttpContext({ method: 'POST', cookies: { nauth_access_token: 'access-token' } });

      expect(offGuard.canActivate(ctx)).toBe(true);
    });

    describe('issuing a CSRF cookie on a safe request', () => {
      const cookieConfig = (): NAuthConfig => ({ ...mockConfig, tokenDelivery: { method: 'cookies' as const } });

      it('asks for one on GET and HEAD, so a session from before enforcement can write again', () => {
        const tokenDelivery = { ensureCsrfCookie: jest.fn().mockReturnValue(true) };
        const issuingGuard = new CsrfGuard(cookieConfig(), mockCsrfService, mockReflector, tokenDelivery as any);

        for (const method of ['GET', 'HEAD']) {
          expect(issuingGuard.canActivate(createHttpContext({ method }))).toBe(true);
        }

        expect(tokenDelivery.ensureCsrfCookie).toHaveBeenCalledTimes(2);
        expect(tokenDelivery.ensureCsrfCookie).toHaveBeenLastCalledWith(mockRequest, mockResponse);
      });

      it('does not issue one on a preflight or on a write', () => {
        const tokenDelivery = { ensureCsrfCookie: jest.fn() };
        const issuingGuard = new CsrfGuard(cookieConfig(), mockCsrfService, mockReflector, tokenDelivery as any);

        issuingGuard.canActivate(createHttpContext({ method: 'OPTIONS' }));
        issuingGuard.canActivate(createHttpContext({ method: 'POST' }));

        expect(tokenDelivery.ensureCsrfCookie).not.toHaveBeenCalled();
      });

      it('never fails a read because the cookie could not be set', () => {
        const tokenDelivery = {
          ensureCsrfCookie: jest.fn(() => {
            throw new Error('Response does not support setting cookies');
          }),
        };
        const issuingGuard = new CsrfGuard(cookieConfig(), mockCsrfService, mockReflector, tokenDelivery as any);

        expect(issuingGuard.canActivate(createHttpContext({ method: 'GET' }))).toBe(true);
      });

      it('does not issue one when CSRF is switched off', () => {
        mockCsrfService.isEnabled.mockReturnValue(false);
        const tokenDelivery = { ensureCsrfCookie: jest.fn() };
        const offGuard = new CsrfGuard(cookieConfig(), mockCsrfService, mockReflector, tokenDelivery as any);

        offGuard.canActivate(createHttpContext({ method: 'GET' }));

        expect(tokenDelivery.ensureCsrfCookie).not.toHaveBeenCalled();
      });
    });

    it('should return true for safe HTTP methods', () => {
      const methods = ['GET', 'HEAD', 'OPTIONS'];
      for (const method of methods) {
        const ctx = createHttpContext({ method });
        expect(guard.canActivate(ctx)).toBe(true);
      }
    });

    it('should return true for public routes', () => {
      mockReflector.getAllAndOverride.mockReturnValue(true);
      expect(guard.canActivate(mockExecutionContext)).toBe(true);
    });

    it('should return true for excluded paths', () => {
      const configWithExclusions = {
        ...mockConfig,
        security: {
          ...mockConfig.security,
          csrf: {
            ...mockConfig.security!.csrf!,
            excludedPaths: ['/webhook'],
          },
        },
      };
      const guardWithExclusions = new CsrfGuard(configWithExclusions, mockCsrfService, mockReflector);
      const ctx = createHttpContext({ method: 'POST', url: '/webhook/test' });
      expect(guardWithExclusions.canActivate(ctx)).toBe(true);
    });

    it('should return true for JSON token delivery mode', () => {
      const jsonConfig: NAuthConfig = {
        ...mockConfig,
        tokenDelivery: { method: 'json' as const },
      };
      const jsonGuard = new CsrfGuard(jsonConfig, mockCsrfService, mockReflector);
      expect(jsonGuard.canActivate(mockExecutionContext)).toBe(true);
    });

    it('should enforce CSRF for cookie-based delivery', () => {
      const cookieConfig: NAuthConfig = {
        ...mockConfig,
        tokenDelivery: { method: 'cookies' as const },
      };
      const cookieGuard = new CsrfGuard(cookieConfig, mockCsrfService, mockReflector);
      const ctx = createHttpContext({
        method: 'POST',
        headers: { 'x-csrf-token': 'token123' },
        cookies: { nauth_csrf_token: 'token123', nauth_access_token: 'access-token' },
      });
      expect(cookieGuard.canActivate(ctx)).toBe(true);
    });

    it('should throw error when CSRF token missing in header', () => {
      const cookieConfig: NAuthConfig = {
        ...mockConfig,
        tokenDelivery: { method: 'cookies' as const },
      };
      const cookieGuard = new CsrfGuard(cookieConfig, mockCsrfService, mockReflector);
      const ctx = createHttpContext({
        method: 'POST',
        headers: {},
        cookies: { nauth_access_token: 'access-token' },
      });
      expect(() => cookieGuard.canActivate(ctx)).toThrow(NAuthException);
      try {
        cookieGuard.canActivate(ctx);
      } catch (error) {
        expect((error as NAuthException).code).toBe(AuthErrorCode.CSRF_TOKEN_MISSING);
      }
    });

    it('should throw error when CSRF token missing in cookie', () => {
      const cookieConfig: NAuthConfig = {
        ...mockConfig,
        tokenDelivery: { method: 'cookies' as const },
      };
      const cookieGuard = new CsrfGuard(cookieConfig, mockCsrfService, mockReflector);
      const ctx = createHttpContext({
        method: 'POST',
        headers: { 'x-csrf-token': 'token123' },
        cookies: { nauth_access_token: 'access-token' },
      });
      expect(() => cookieGuard.canActivate(ctx)).toThrow(NAuthException);
      try {
        cookieGuard.canActivate(ctx);
      } catch (error) {
        expect((error as NAuthException).code).toBe(AuthErrorCode.CSRF_TOKEN_MISSING);
      }
    });

    it('should throw error when CSRF tokens do not match', () => {
      const cookieConfig: NAuthConfig = {
        ...mockConfig,
        tokenDelivery: { method: 'cookies' as const },
      };
      const cookieGuard = new CsrfGuard(cookieConfig, mockCsrfService, mockReflector);
      const ctx = createHttpContext({
        method: 'POST',
        headers: { 'x-csrf-token': 'token123' },
        cookies: { nauth_csrf_token: 'token456', nauth_access_token: 'access-token' },
      });
      // The guard compares tokens directly, not using validateToken
      expect(() => cookieGuard.canActivate(ctx)).toThrow(NAuthException);
      try {
        cookieGuard.canActivate(ctx);
      } catch (error) {
        expect((error as NAuthException).code).toBe(AuthErrorCode.CSRF_TOKEN_INVALID);
      }
    });
  });

  describe('round trip for an application with no security.csrf block', () => {
    // Real CsrfService, TokenDeliveryHttpService and guard: only the HTTP objects are stand-ins.
    const config = {
      jwt: { accessToken: { secret: 'test', expiresIn: 900 }, refreshToken: { secret: 'test', expiresIn: 86400 } },
      tokenDelivery: { method: 'cookies', cookieOptions: { secure: false, sameSite: 'lax' } },
    } as unknown as NAuthConfig;

    const build = (): {
      jar: Record<string, string>;
      response: { cookie: jest.Mock };
      delivery: TokenDeliveryHttpService;
      request: (method: string, headers?: Record<string, string>) => boolean;
    } => {
      const csrfService = new CsrfService(config);
      const jwtService = {
        decodeToken: () => ({ exp: Math.floor(Date.now() / 1000) + 900 }),
      } as unknown as ConstructorParameters<typeof TokenDeliveryHttpService>[1];
      const delivery = new TokenDeliveryHttpService(config, jwtService, csrfService);
      const reflector = { getAllAndOverride: () => false, get: () => undefined } as unknown as Reflector;
      const realGuard = new CsrfGuard(config, csrfService, reflector, delivery);

      // The browser's cookie jar: it already holds the auth cookie
      const jar: Record<string, string> = { nauth_access_token: 'access-token' };
      const response = {
        cookie: jest.fn((name: string, value: string) => {
          jar[name] = value;
        }),
      };
      const request = (method: string, headers: Record<string, string> = {}): boolean =>
        realGuard.canActivate({
          getType: () => 'http',
          switchToHttp: () => ({
            getRequest: () => ({ method, url: '/api/things', headers, cookies: { ...jar } }),
            getResponse: () => response,
          }),
          getHandler: () => ({}),
          getClass: () => ({}),
        } as unknown as ExecutionContext);
      return { jar, response, delivery, request };
    };
    const codeOf = (work: () => unknown): string | undefined => {
      try {
        work();
        return undefined;
      } catch (error) {
        return (error as NAuthException).code;
      }
    };

    it('login issues the cookie; a write passes with the header and is refused without it', () => {
      const { jar, response, delivery, request } = build();

      delivery.setCsrfCookie(response, 'access-token');

      expect(jar.nauth_csrf_token).toMatch(/^[0-9a-f]{64}$/);
      expect(response.cookie.mock.calls[0][2]).toMatchObject({ httpOnly: false, secure: false, sameSite: 'lax' });
      expect(request('POST', { 'x-csrf-token': jar.nauth_csrf_token })).toBe(true);
      expect(codeOf(() => request('POST'))).toBe(AuthErrorCode.CSRF_TOKEN_MISSING);
      expect(codeOf(() => request('POST', { 'x-csrf-token': 'f'.repeat(64) }))).toBe(AuthErrorCode.CSRF_TOKEN_INVALID);
    });

    it('a browser that signed in before the upgrade gets its cookie on the next read, then writes normally', () => {
      const { jar, request } = build();

      // No CSRF cookie yet: a write is refused
      expect(codeOf(() => request('POST'))).toBe(AuthErrorCode.CSRF_TOKEN_MISSING);

      expect(request('GET')).toBe(true);
      const issued = jar.nauth_csrf_token;
      expect(issued).toMatch(/^[0-9a-f]{64}$/);

      expect(request('POST', { 'x-csrf-token': issued })).toBe(true);
      // A later read does not replace the token the browser now holds
      expect(request('GET')).toBe(true);
      expect(jar.nauth_csrf_token).toBe(issued);
    });

    it('a request without an auth cookie is neither given a cookie nor asked for a token', () => {
      const { jar, response, request } = build();
      delete jar.nauth_access_token;

      expect(request('GET')).toBe(true);
      expect(request('POST')).toBe(true);
      expect(response.cookie).not.toHaveBeenCalled();
    });
  });
});
