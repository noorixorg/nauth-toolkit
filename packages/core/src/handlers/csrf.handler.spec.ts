import { CsrfHandler } from './csrf.handler';
import { CsrfService } from '../services/csrf.service';
import { NAuthConfig } from '../interfaces/config.interface';
import { AuthErrorCode } from '../enums/error-codes.enum';
import { NAuthRequest, NAuthResponse } from '../platform/interfaces';

/**
 * Unit tests for CsrfHandler
 *
 * Ensures CSRF cookies are NOT generated on CORS preflight (OPTIONS),
 * which would otherwise rotate tokens between header-read and request-send.
 */
describe('CsrfHandler', () => {
  const createConfig = (): NAuthConfig =>
    ({
      tokenDelivery: {
        method: 'cookies',
        cookieOptions: {
          secure: true,
          sameSite: 'strict',
          domain: '.example.com',
        },
      },
      security: {
        csrf: {
          cookieName: 'nauth_csrf_token',
          headerName: 'x-csrf-token',
        },
      },
    }) as unknown as NAuthConfig;

  const createReq = (method: string, cookies?: Record<string, string>): NAuthRequest =>
    ({
      method,
      path: '/auth/profile',
      url: '/auth/profile',
      body: undefined,
      query: {},
      params: {},
      headers: {},
      cookies: cookies ?? {},
      ip: '127.0.0.1',
      raw: {},
      attributes: {},
      getHeader: (name: string): string | undefined => {
        const key = name.toLowerCase();
        const val = (Object.create(null) as Record<string, unknown>)[key];
        return typeof val === 'string' ? val : undefined;
      },
    }) as unknown as NAuthRequest;

  it('does not generate CSRF cookie on OPTIONS (preflight)', async () => {
    const csrfService = {
      getCookieName: () => 'nauth_csrf_token',
      getHeaderName: () => 'x-csrf-token',
      getCookieOptions: () => ({}),
      generateToken: jest.fn(() => 'token-abc'),
      validateToken: jest.fn(() => true),
    } as unknown as CsrfService;

    const config = createConfig();
    const handler = new CsrfHandler(csrfService, config);

    const req = createReq('OPTIONS', {}); // preflight generally has no cookies
    const res: NAuthResponse = {
      setCookie: jest.fn(),
      header: jest.fn(),
    } as unknown as NAuthResponse;

    const next = jest.fn(async () => undefined);
    await handler.handle(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect((res.setCookie as unknown as jest.Mock).mock.calls.length).toBe(0);
    expect((res.header as unknown as jest.Mock).mock.calls.length).toBe(0);
    expect((csrfService.generateToken as unknown as jest.Mock).mock.calls.length).toBe(0);
  });

  it('generates CSRF cookie on GET when missing', async () => {
    const csrfService = {
      getCookieName: () => 'nauth_csrf_token',
      getHeaderName: () => 'x-csrf-token',
      getCookieOptions: () => ({}),
      generateToken: jest.fn(() => 'token-abc'),
      validateToken: jest.fn(() => true),
    } as unknown as CsrfService;

    const config = createConfig();
    const handler = new CsrfHandler(csrfService, config);

    const req = createReq('GET', {});
    const res: NAuthResponse = {
      setCookie: jest.fn(),
      header: jest.fn(),
    } as unknown as NAuthResponse;

    const next = jest.fn(async () => undefined);
    await handler.handle(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(csrfService.generateToken).toHaveBeenCalledTimes(1);
    expect((res.setCookie as unknown as jest.Mock).mock.calls.length).toBe(1);
    expect((res.header as unknown as jest.Mock).mock.calls.length).toBe(1);
  });

  it('passes cookie priority from getCookieOptions to setCookie', async () => {
    const csrfService = {
      getCookieName: () => 'nauth_csrf_token',
      getHeaderName: () => 'x-csrf-token',
      getCookieOptions: () => ({ priority: 'low' as const }),
      generateToken: jest.fn(() => 'token-abc'),
      validateToken: jest.fn(() => true),
    } as unknown as CsrfService;

    const config = createConfig();
    const handler = new CsrfHandler(csrfService, config);

    const req = createReq('GET', {});
    const res: NAuthResponse = {
      setCookie: jest.fn(),
      header: jest.fn(),
    } as unknown as NAuthResponse;

    const next = jest.fn(async () => undefined);
    await handler.handle(req, res, next);

    expect((res.setCookie as unknown as jest.Mock).mock.calls[0][2]).toMatchObject({ priority: 'low' });
  });

  describe('security.csrf.enabled = false', () => {
    const disabledConfig = (): NAuthConfig => {
      const config = createConfig();
      config.security = { csrf: { enabled: false } };
      return config;
    };

    it('lets a write through without a token', async () => {
      const handler = new CsrfHandler(new CsrfService(disabledConfig()), disabledConfig());
      const req = createReq('POST', {});
      const res = { setCookie: jest.fn(), header: jest.fn() } as unknown as NAuthResponse;
      const next = jest.fn(async () => undefined);

      await handler.handle(req, res, next);

      expect(next).toHaveBeenCalledTimes(1);
      expect(req.attributes.nauthCsrfError).toBeUndefined();
    });

    it('does not hand out a CSRF cookie on a read', async () => {
      const handler = new CsrfHandler(new CsrfService(disabledConfig()), disabledConfig());
      const res = { setCookie: jest.fn(), header: jest.fn() } as unknown as NAuthResponse;

      await handler.handle(
        createReq('GET', {}),
        res,
        jest.fn(async () => undefined),
      );

      expect(res.setCookie).not.toHaveBeenCalled();
    });
  });

  it('is enforced with the default names when the application has no security.csrf block', async () => {
    const config = createConfig();
    delete config.security;
    const handler = new CsrfHandler(new CsrfService(config), config);
    const req = createReq('POST', {});
    const res = { setCookie: jest.fn(), header: jest.fn() } as unknown as NAuthResponse;

    await handler.handle(
      req,
      res,
      jest.fn(async () => undefined),
    );

    expect((req.attributes.nauthCsrfError as { code?: string } | undefined)?.code).toBe(
      AuthErrorCode.CSRF_TOKEN_MISSING,
    );
  });

  it('records a mismatch, rather than failing the request, when the two tokens differ in length', async () => {
    const config = createConfig();
    const handler = new CsrfHandler(new CsrfService(config), config);
    const req = createReq('POST', { nauth_csrf_token: 'a'.repeat(64) });
    (req as unknown as { getHeader: (name: string) => string | undefined }).getHeader = (name: string) =>
      name.toLowerCase() === 'x-csrf-token' ? 'short' : undefined;
    const res = { setCookie: jest.fn(), header: jest.fn() } as unknown as NAuthResponse;
    const next = jest.fn(async () => undefined);

    await handler.handle(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect((req.attributes.nauthCsrfError as { code?: string } | undefined)?.code).toBe(
      AuthErrorCode.CSRF_TOKEN_INVALID,
    );
  });
});
