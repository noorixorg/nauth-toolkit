/**
 * Mount registration tests
 *
 * Asserts what each framework mount actually registers: paths, methods, ordering, the
 * middleware chain, and that excluded routes are absent from the route table rather
 * than merely from the resolved manifest.
 */

import { registerNAuthExpressRoutes, ExpressMountInstance } from './express';
import { registerNAuthFastifyRoutes, FastifyMountInstance } from './fastify';
import { buildRouteInput, resolveRouteDelivery, runRoute } from './run-route';
import { NAuthConfig } from '../../interfaces/config.interface';
import { AUTH_ROUTES_MANIFEST } from '../auth-routes.manifest';
import { AnyNAuthRouteDefinition } from '../route-manifest.types';
import { NAuthRouteKey } from '../route-keys';

/** Records what a mount registers, standing in for an Express router. */
const createRouter = (): {
  router: Record<string, jest.Mock>;
  registered: Array<{ method: string; path: string; chainLength: number; chain: unknown[] }>;
} => {
  const registered: Array<{ method: string; path: string; chainLength: number; chain: unknown[] }> = [];
  const make =
    (method: string) =>
    (path: string, ...handlers: unknown[]): void => {
      registered.push({ method, path, chainLength: handlers.length, chain: handlers });
    };
  return {
    router: {
      get: jest.fn(make('GET')),
      post: jest.fn(make('POST')),
      put: jest.fn(make('PUT')),
      patch: jest.fn(make('PATCH')),
      delete: jest.fn(make('DELETE')),
    },
    registered,
  };
};

const helpers = {
  public: jest.fn(() => 'public'),
  requireAuth: jest.fn(() => 'requireAuth'),
  tokenDelivery: jest.fn(() => 'tokenDelivery'),
  denyApiKey: jest.fn(() => 'denyApiKey'),
  allowApiKey: jest.fn(() => 'allowApiKey'),
};

const instance = (over: Partial<ExpressMountInstance> = {}): ExpressMountInstance =>
  ({
    config: { tokenDelivery: { method: 'hybrid' } } as NAuthConfig,
    helpers,
    authService: {},
    adminAuthService: {},
    mfaService: {},
    socialAuthService: {},
    auditService: {},
    apiKeyService: {},
    socialRedirect: {},
    authorizationService: { isConfigured: () => true },
    ...over,
  }) as unknown as ExpressMountInstance;

describe('registerNAuthExpressRoutes', () => {
  it('registers every self-service route by default', () => {
    const { router, registered } = createRouter();

    registerNAuthExpressRoutes(router as never, instance());

    expect(registered).toHaveLength(AUTH_ROUTES_MANIFEST.length);
    expect(registered.some((r) => r.method === 'POST' && r.path === '/login')).toBe(true);
    expect(registered.some((r) => r.path.startsWith('/users'))).toBe(false);
  });

  it('omits an excluded route from the route table entirely', () => {
    const { router, registered } = createRouter();

    registerNAuthExpressRoutes(router as never, instance(), { exclude: ['login'] });

    // The point of exclude is that the endpoint is unreachable, not merely unlisted.
    expect(registered.some((r) => r.path === '/login')).toBe(false);
    expect(registered.some((r) => r.path === '/signup')).toBe(true);
  });

  it('preserves manifest order, so literal paths beat parametric siblings', () => {
    const { router, registered } = createRouter();

    registerNAuthExpressRoutes(router as never, instance(), { groups: ['social'] });

    const link = registered.findIndex((r) => r.path === '/social/link');
    const verify = registered.findIndex((r) => r.path === '/social/:provider/verify');
    expect(link).toBeGreaterThanOrEqual(0);
    expect(verify).toBeGreaterThan(link);
  });

  it('uses public() for public routes and requireAuth() otherwise', () => {
    const { router } = createRouter();
    helpers.public.mockClear();
    helpers.requireAuth.mockClear();

    registerNAuthExpressRoutes(router as never, instance(), { groups: ['core'] });

    const publicCount = AUTH_ROUTES_MANIFEST.filter((r) => r.group === 'core' && r.access === 'public').length;
    expect(helpers.public).toHaveBeenCalledTimes(publicCount);
    expect(helpers.requireAuth).toHaveBeenCalled();
  });

  it('applies forced delivery to every route in the bundle', () => {
    const { router } = createRouter();
    helpers.tokenDelivery.mockClear();

    registerNAuthExpressRoutes(router as never, instance(), { groups: ['core'], delivery: 'json' });

    expect(helpers.tokenDelivery).toHaveBeenCalledWith('json');
  });

  it('adds consumer guards to the chain', () => {
    const { router, registered } = createRouter();
    const withoutGuards = createRouter();

    registerNAuthExpressRoutes(withoutGuards.router as never, instance(), { groups: ['profile'] });
    registerNAuthExpressRoutes(router as never, instance(), { groups: ['profile'], guards: ['G1', 'G2'] });

    expect(registered[0].chainLength).toBe(withoutGuards.registered[0].chainLength + 2);
  });

  it('refuses to mount admin routes with no authorization provider', () => {
    const { router } = createRouter();

    expect(() =>
      registerNAuthExpressRoutes(router as never, instance({ authorizationService: { isConfigured: () => false } }), {
        groups: ['admin'],
      }),
    ).toThrow(/requires an authorization provider/);
  });

  it('rejects an unknown exclude key', () => {
    const { router } = createRouter();

    expect(() =>
      registerNAuthExpressRoutes(router as never, instance(), { exclude: ['nope' as NAuthRouteKey] }),
    ).toThrow(/Unknown route key/);
  });

  it('registers the API-key posture marker before requireAuth, so `apiKey: deny` is enforced', () => {
    const { router, registered } = createRouter();

    registerNAuthExpressRoutes(router as never, instance(), { groups: ['apiKeys'] });

    const denyRoutes = AUTH_ROUTES_MANIFEST.filter((r) => r.group === 'apiKeys' && r.apiKey === 'deny');
    expect(denyRoutes.length).toBeGreaterThan(0);

    for (const route of denyRoutes) {
      const entry = registered.find((r) => r.path === `/${route.path}` && r.method === route.method);
      expect(entry).toBeDefined();
      const deny = (entry as { chain: unknown[] }).chain.indexOf('denyApiKey');
      const auth = (entry as { chain: unknown[] }).chain.indexOf('requireAuth');
      expect(deny).toBeGreaterThanOrEqual(0);
      expect(auth).toBeGreaterThanOrEqual(0);
      // requireAuth() is what reads nauthDenyApiKey; registered after the marker it
      // reads undefined and the deny collapses to apiKeys.globalAllowlist.
      expect(deny).toBeLessThan(auth);
    }
  });
});

describe('registerNAuthFastifyRoutes', () => {
  it('registers routes with method and url', () => {
    const routes: Array<{ method: string; url: string }> = [];
    const fastify = { route: jest.fn((opts: { method: string; url: string }) => routes.push(opts)) };

    registerNAuthFastifyRoutes(fastify as never, instance() as unknown as FastifyMountInstance, {
      groups: ['core'],
    });

    expect(routes.some((r) => r.method === 'POST' && r.url === '/login')).toBe(true);
    expect(routes.some((r) => r.method === 'GET' && r.url === '/logout')).toBe(true);
  });

  it('honours exclude', () => {
    const routes: Array<{ url: string }> = [];
    const fastify = { route: jest.fn((opts: { url: string }) => routes.push(opts)) };

    registerNAuthFastifyRoutes(fastify as never, instance() as unknown as FastifyMountInstance, {
      groups: ['core'],
      exclude: ['login'],
    });

    expect(routes.some((r) => r.url === '/login')).toBe(false);
  });

  it('registers the API-key posture marker before requireAuth, so `apiKey: deny` is enforced', () => {
    const routes: Array<{ url: string; preHandler: unknown[] }> = [];
    const fastify = { route: jest.fn((opts: { url: string; preHandler: unknown[] }) => routes.push(opts)) };

    registerNAuthFastifyRoutes(fastify as never, instance() as unknown as FastifyMountInstance, {
      groups: ['apiKeys'],
    });

    const denyRoutes = AUTH_ROUTES_MANIFEST.filter((r) => r.group === 'apiKeys' && r.apiKey === 'deny');
    expect(denyRoutes.length).toBeGreaterThan(0);

    for (const route of denyRoutes) {
      const entry = routes.find((r) => r.url === `/${route.path}`);
      expect(entry).toBeDefined();
      const chain = (entry as { preHandler: unknown[] }).preHandler;
      expect(chain.indexOf('denyApiKey')).toBeGreaterThanOrEqual(0);
      expect(chain.indexOf('denyApiKey')).toBeLessThan(chain.indexOf('requireAuth'));
    }
  });
});

describe('buildRouteInput', () => {
  const route = (source: AnyNAuthRouteDefinition['source']): AnyNAuthRouteDefinition =>
    ({ source }) as AnyNAuthRouteDefinition;

  it('reads from the declared source only', () => {
    const request = { body: { a: 1 }, query: { b: 2 }, params: { c: '3' } };

    expect(buildRouteInput(route('body'), request)).toEqual({ a: 1 });
    expect(buildRouteInput(route('query'), request)).toEqual({ b: 2 });
    expect(buildRouteInput(route('params'), request)).toEqual({ c: '3' });
    expect(buildRouteInput(route('none'), request)).toEqual({});
  });

  it('merges params under body so an explicit body value wins', () => {
    const merged = buildRouteInput(route('params+body'), { params: { sub: 'from-path' }, body: { sub: 'from-body' } });
    expect(merged).toEqual({ sub: 'from-body' });
  });
});

describe('runRoute', () => {
  it('validates the DTO before invoking the handler', async () => {
    const handler = jest.fn().mockResolvedValue({ ok: true });
    const login = AUTH_ROUTES_MANIFEST.find((r) => r.key === 'login') as AnyNAuthRouteDefinition;

    await expect(
      runRoute({ ...login, handler } as AnyNAuthRouteDefinition, { body: {} }, {} as never, {} as NAuthConfig),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });

    expect(handler).not.toHaveBeenCalled();
  });

  it('falls back to the configured refresh cookie name, not a hardcoded one', async () => {
    const refresh = AUTH_ROUTES_MANIFEST.find((r) => r.key === 'refresh') as AnyNAuthRouteDefinition;
    const refreshToken = jest.fn().mockResolvedValue({ accessToken: 'a', refreshToken: 'b' });
    const config = { tokenDelivery: { method: 'cookies', cookieNamePrefix: 'myapp_' } } as NAuthConfig;

    await runRoute(
      refresh,
      { body: {}, cookies: { myapp_refresh_token: 'from-cookie' } },
      { authService: { refreshToken } } as never,
      config,
    );

    // Hardcoding 'nauth_refresh_token' is the bug this route exists to fix.
    expect(refreshToken).toHaveBeenCalledWith(expect.objectContaining({ refreshToken: 'from-cookie' }));
  });

  describe('refresh: the httpOnly cookie is only read when tokens go back as cookies', () => {
    const refresh = AUTH_ROUTES_MANIFEST.find((r) => r.key === 'refresh') as AnyNAuthRouteDefinition;
    const hybrid = {
      tokenDelivery: {
        method: 'hybrid',
        hybridPolicy: { webOrigins: ['https://app.example.com'], nativeOrigins: ['capacitor://localhost'] },
      },
    } as NAuthConfig;
    const run = async (config: NAuthConfig, request: Record<string, unknown>): Promise<jest.Mock> => {
      const refreshToken = jest.fn().mockResolvedValue({ accessToken: 'a', refreshToken: 'b' });
      await runRoute(
        refresh,
        { body: {}, cookies: { nauth_refresh_token: 'from-cookie' }, ...request },
        { authService: { refreshToken } } as never,
        config,
      );
      return refreshToken;
    };
    // The route refuses by itself and never reaches the service, whose failure path clears the
    // browser's auth cookies: a route that did not read them must not be able to wipe them.
    const expectRefusedBeforeTheService = async (
      config: NAuthConfig,
      request: Record<string, unknown>,
    ): Promise<void> => {
      const refreshToken = jest.fn();
      await expect(
        runRoute(
          refresh,
          { body: {}, cookies: { nauth_refresh_token: 'from-cookie' }, ...request },
          { authService: { refreshToken } } as never,
          config,
        ),
      ).rejects.toMatchObject({ code: 'AUTH_TOKEN_INVALID', message: 'Refresh token is required' });
      expect(refreshToken).not.toHaveBeenCalled();
    };

    it('ignores the cookie on a mount pinned to JSON delivery', async () => {
      // Otherwise script on the page could POST here with credentials and read the tokens
      await expectRefusedBeforeTheService(hybrid, { delivery: 'json', origin: 'https://app.example.com' });
    });

    it('still takes a refresh token sent in the body on a JSON mount', async () => {
      const refreshToken = await run(hybrid, { delivery: 'json', body: { refreshToken: 'from-body-token' } });

      expect(refreshToken).toHaveBeenCalledWith(expect.objectContaining({ refreshToken: 'from-body-token' }));
    });

    it('reads the cookie on a mount pinned to cookie delivery', async () => {
      const refreshToken = await run(hybrid, { delivery: 'cookies' });

      expect(refreshToken).toHaveBeenCalledWith(expect.objectContaining({ refreshToken: 'from-cookie' }));
    });

    it('reads the cookie for a web origin when the route is not pinned', async () => {
      const refreshToken = await run(hybrid, { origin: 'https://app.example.com' });

      expect(refreshToken).toHaveBeenCalledWith(expect.objectContaining({ refreshToken: 'from-cookie' }));
    });

    it('ignores the cookie for a native origin when the route is not pinned', async () => {
      await expectRefusedBeforeTheService(hybrid, { origin: 'capacitor://localhost' });
    });

    it('ignores the cookie when the app delivers tokens as JSON only', async () => {
      await expectRefusedBeforeTheService({ tokenDelivery: { method: 'json' } } as NAuthConfig, {});
    });
  });
});

describe('resolveRouteDelivery', () => {
  const hybrid = {
    tokenDelivery: { method: 'hybrid', hybridPolicy: { nativeOrigins: ['capacitor://localhost'] } },
  } as NAuthConfig;

  it('follows the configured method when nothing is pinned', () => {
    expect(resolveRouteDelivery({ tokenDelivery: { method: 'cookies' } } as NAuthConfig, {})).toBe('cookies');
    expect(resolveRouteDelivery({ tokenDelivery: { method: 'json' } } as NAuthConfig, {})).toBe('json');
    expect(resolveRouteDelivery({} as NAuthConfig, {})).toBe('json');
  });

  it('a pinned route wins even over a fixed method, as it does when the response is written', () => {
    // Express and Fastify honour such a pin with a warning unless strictOverrides is set, so
    // the tokens really do go out in the body and the cookie must not be read.
    const cookiesOnly = { tokenDelivery: { method: 'cookies' } } as NAuthConfig;

    expect(resolveRouteDelivery(cookiesOnly, { delivery: 'json' })).toBe('json');
  });

  it('in hybrid, a pinned route wins over the origin', () => {
    expect(resolveRouteDelivery(hybrid, { delivery: 'json', origin: 'https://app.example.com' })).toBe('json');
    expect(resolveRouteDelivery(hybrid, { delivery: 'cookies', origin: 'capacitor://localhost' })).toBe('cookies');
  });

  it('in hybrid without a pin, the origin decides and unknown origins are treated as web', () => {
    expect(resolveRouteDelivery(hybrid, { origin: 'capacitor://localhost' })).toBe('json');
    expect(resolveRouteDelivery(hybrid, { origin: 'https://anything.example' })).toBe('cookies');
    expect(resolveRouteDelivery(hybrid, {})).toBe('cookies');
  });
});
