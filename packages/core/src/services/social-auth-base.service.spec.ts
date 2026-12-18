import { BaseSocialAuthProviderService } from './social-auth-base.service';
import { AuthService } from './auth.service';
import { SocialAuthService } from './social-auth.service';
import { JwtService } from './jwt.service';
import { SessionService } from './session.service';
import { AuthChallengeHelperService } from './auth-challenge-helper.service';
import { ClientInfoService } from './client-info.service';
import { PhoneVerificationService } from './phone-verification.service';
import { InternalAuthAuditService as AuthAuditService } from './auth-audit.service';
import { HookRegistryService } from './hook-registry.service';
import { NAuthConfig } from '../interfaces/config.interface';
import { NAuthLogger } from '../utils/nauth-logger';
import { OAuthUserProfile } from '../interfaces/oauth.interface';
import { NAuthException } from '../exceptions/nauth.exception';
import { AuthErrorCode } from '../enums/error-codes.enum';
import { IUser } from '../interfaces/entities.interface';
import { ISocialAuthStateStore } from '../interfaces/social-auth-state-store.interface';
import { ContextStorage } from '../utils/context-storage';
import { AuthAuditEventType } from '../enums/auth-audit-event-type.enum';
import * as accountClaim from './unverified-account-claim';
import type { Repository } from 'typeorm';
import type { BaseUser } from '../entities';

/**
 * Test implementation of BaseSocialAuthProviderService
 */
class TestSocialAuthProviderService extends BaseSocialAuthProviderService {
  readonly providerName = 'google';

  async getAuthUrl(state?: string): Promise<string> {
    return `https://test.com/auth?state=${state || 'generated-state'}`;
  }

  protected async getOAuthProfile(code: string, _state: string): Promise<OAuthUserProfile> {
    return {
      id: 'test-user-id',
      email: 'user@example.com',
      firstName: 'John',
      lastName: 'Doe',
      picture: null,
      verified: true,
      raw: {},
    };
  }

  protected async verifyNativeToken(
    idToken: string,
    _accessToken?: string,
    _profileData?: unknown,
  ): Promise<OAuthUserProfile> {
    return {
      id: 'test-user-id',
      email: 'user@example.com',
      firstName: 'John',
      lastName: 'Doe',
      picture: null,
      verified: true,
      raw: {},
    };
  }
}

/**
 * Base Social Auth Provider Service Unit Tests
 *
 * Tests shared functionality in BaseSocialAuthProviderService including
 * OAuth callback handling, token verification, and account linking.
 * Uses direct instantiation, no NestJS dependencies.
 */
describe('BaseSocialAuthProviderService', () => {
  let service: TestSocialAuthProviderService;
  let mockConfig: NAuthConfig;
  let mockLogger: NAuthLogger;
  type AuthServiceMockShape = {
    getUserById: (...args: unknown[]) => Promise<IUser | null>;
    getUserByEmail: (...args: unknown[]) => Promise<IUser | null>;
    createSocialUser: (...args: unknown[]) => Promise<IUser>;
    withdrawIssuedCredentials: (...args: unknown[]) => Promise<void>;
  };
  let mockAuthService: jest.Mocked<AuthServiceMockShape>;
  let mockSocialAuthService: jest.Mocked<SocialAuthService>;
  let mockJwtService: jest.Mocked<JwtService>;
  let mockSessionService: jest.Mocked<SessionService>;
  let mockChallengeHelper: jest.Mocked<AuthChallengeHelperService>;
  let mockClientInfoService: jest.Mocked<ClientInfoService>;
  let mockStateStore: jest.Mocked<ISocialAuthStateStore>;
  let mockUserRepository: jest.Mocked<Repository<BaseUser>>;
  let mockPhoneVerificationService: jest.Mocked<PhoneVerificationService>;
  let mockAuditService: jest.Mocked<AuthAuditService>;
  let mockHookRegistry: jest.Mocked<HookRegistryService>;
  let mockUser: IUser;

  beforeEach(() => {
    mockLogger = {
      log: jest.fn(),
      error: jest.fn(),
      warn: jest.fn(),
      debug: jest.fn(),
    } as any;

    mockConfig = {
      jwt: {
        accessToken: {
          secret: 'test-secret',
          expiresIn: 3600,
        },
        refreshToken: {
          secret: 'test-refresh-secret',
          expiresIn: 2592000,
        },
      },
      social: {
        google: {
          enabled: true,
          allowSignup: true,
          autoLink: false,
        },
      },
    } as NAuthConfig;

    mockAuthService = {
      getUserById: jest.fn(),
      getUserByEmail: jest.fn(),
      createSocialUser: jest.fn(),
      withdrawIssuedCredentials: jest.fn().mockResolvedValue(undefined),
    } as any;

    mockSocialAuthService = {
      findSocialAccountByProvider: jest.fn(),
      createOrUpdateSocialAccount: jest.fn(),
      touchSocialAccount: jest.fn().mockResolvedValue(true),
      isStillLinked: jest.fn().mockResolvedValue(true),
    } as any;

    mockJwtService = {
      generateTokens: jest.fn().mockResolvedValue({
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
      }),
      generateTokenPair: jest.fn().mockResolvedValue({
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
      }),
      hashToken: jest.fn((token: string) => `hashed-${token}`),
      decodeToken: jest.fn((token: string) => ({
        payload: { exp: Math.floor(Date.now() / 1000) + 3600 },
      })),
    } as any;

    mockSessionService = {
      createSession: jest.fn().mockResolvedValue({ id: 'session-id' }),
      revokeAllUserSessions: jest.fn().mockResolvedValue(0),
      updateTokens: jest.fn().mockResolvedValue(undefined),
    } as any;

    mockChallengeHelper = {
      determineAuthResponse: jest.fn().mockResolvedValue({
        user: {
          sub: 'user-123',
          email: 'user@example.com',
        },
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        accessTokenExpiresAt: Date.now() + 3600000,
        refreshTokenExpiresAt: Date.now() + 2592000000,
      }),
    } as any;
    mockClientInfoService = {
      getClientInfo: jest.fn().mockResolvedValue({
        ipAddress: '192.168.1.1',
        userAgent: 'test-agent',
      }),
      get: jest.fn().mockReturnValue({
        ipAddress: '192.168.1.1',
        userAgent: 'test-agent',
      }),
    } as any;

    mockStateStore = {
      createCsrfState: jest.fn().mockResolvedValue('generated-state'),
      validateAndConsumeCsrfState: jest.fn().mockResolvedValue(undefined),
      setRedirectContext: jest.fn().mockResolvedValue(undefined),
      consumeRedirectContext: jest.fn().mockResolvedValue(null),
    };
    mockUserRepository = {
      findOne: jest.fn(),
      create: jest.fn(),
      save: jest.fn(),
      update: jest.fn(),
    } as unknown as jest.Mocked<Repository<BaseUser>>;
    mockPhoneVerificationService = {} as any;
    mockAuditService = {
      recordEvent: jest.fn(),
    } as any;
    mockHookRegistry = {
      registerPreSignup: jest.fn(),
      registerAfterSignup: jest.fn(),
      executePreSignup: jest.fn().mockResolvedValue(undefined),
      executePostSignup: jest.fn().mockResolvedValue(undefined),
      executeUserProfileUpdated: jest.fn().mockResolvedValue(undefined),
    } as any;

    mockUser = {
      id: 1,
      sub: 'user-123',
      email: 'user@example.com',
      isEmailVerified: true,
    } as IUser;

    service = new TestSocialAuthProviderService(
      mockConfig,
      mockLogger,
      mockAuthService as unknown as AuthService,
      mockSocialAuthService,
      mockJwtService,
      mockSessionService,
      mockChallengeHelper,
      mockClientInfoService,
      mockStateStore,
      mockUserRepository,
      mockPhoneVerificationService,
      mockAuditService,
      undefined, // trustedDeviceService - not used in these tests
      mockHookRegistry,
    );
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('getProviderConfig', () => {
    it('should return provider config', () => {
      const config = (service as any).getProviderConfig();

      expect(config).toEqual({
        enabled: true,
        allowSignup: true,
        autoLink: false,
      });
    });

    it('should return null when social config is missing', () => {
      mockConfig.social = undefined;
      const newService = new TestSocialAuthProviderService(
        mockConfig,
        mockLogger,
        mockAuthService as unknown as AuthService,
        mockSocialAuthService,
        mockJwtService,
        mockSessionService,
        mockChallengeHelper,
        mockClientInfoService,
        mockStateStore,
        mockUserRepository,
        mockPhoneVerificationService,
        mockAuditService,
        undefined,
        mockHookRegistry,
      );

      const config = (newService as any).getProviderConfig();

      expect(config).toBeNull();
    });
  });

  describe('validateState', () => {
    it('should validate state via ISocialAuthStateStore', async () => {
      await (service as any).validateState('valid-state');
      expect(mockStateStore.validateAndConsumeCsrfState).toHaveBeenCalledWith('google', 'valid-state');
    });

    it('should propagate state validation errors', async () => {
      mockStateStore.validateAndConsumeCsrfState.mockRejectedValueOnce(
        new NAuthException(AuthErrorCode.VALIDATION_FAILED, 'Invalid state parameter', { field: 'state' }),
      );
      await expect((service as any).validateState('bad-state')).rejects.toBeInstanceOf(NAuthException);
    });
  });

  describe('generateState', () => {
    it('should generate state via ISocialAuthStateStore', async () => {
      const state = await (service as any).generateState();
      expect(state).toBe('generated-state');
      expect(mockStateStore.createCsrfState).toHaveBeenCalledWith('google');
    });
  });

  describe('handleCallback', () => {
    it('should handle OAuth callback and return auth response', async () => {
      mockSocialAuthService.findSocialAccountByProvider.mockResolvedValue(null);
      mockUserRepository.findOne.mockResolvedValue(null); // No existing user by email
      mockUserRepository.create.mockReturnValue(mockUser as any);
      mockUserRepository.save.mockResolvedValue(mockUser as any);
      mockSocialAuthService.createOrUpdateSocialAccount.mockResolvedValue(undefined);

      const result = await service.handleCallback({ code: 'code', state: 'valid-state' });

      expect(result).toBeDefined();
      expect(mockUserRepository.create).toHaveBeenCalled();
      expect(mockUserRepository.save).toHaveBeenCalled();
      expect(mockStateStore.validateAndConsumeCsrfState).toHaveBeenCalledWith('google', 'valid-state');
    });

    describe('preSignup hook', () => {
      beforeEach(() => {
        mockSocialAuthService.findSocialAccountByProvider.mockResolvedValue(null);
        mockUserRepository.findOne.mockResolvedValue(null);
        mockUserRepository.create.mockReturnValue(mockUser as any);
        mockUserRepository.save.mockResolvedValue(mockUser as any);
        mockSocialAuthService.createOrUpdateSocialAccount.mockResolvedValue(undefined);
      });

      it('should execute preSignup hook before user creation for social signup', async () => {
        mockHookRegistry.executePreSignup.mockResolvedValue(undefined);

        await service.handleCallback({ code: 'code', state: 'valid-state' });

        expect(mockHookRegistry.executePreSignup).toHaveBeenCalledTimes(1);
        expect(mockHookRegistry.executePreSignup).toHaveBeenCalledWith(
          expect.objectContaining({
            id: 'test-user-id',
            email: 'user@example.com',
            firstName: 'John',
            lastName: 'Doe',
            verified: true,
          }),
          'social',
          'google',
          false, // adminSignup flag
        );
        expect(mockUserRepository.save).toHaveBeenCalled();
      });

      it('should block social signup when preSignup hook throws PRESIGNUP_FAILED', async () => {
        const customMessage = 'Signups from this email domain are not allowed';
        mockHookRegistry.executePreSignup.mockRejectedValue(
          new NAuthException(AuthErrorCode.PRESIGNUP_FAILED, customMessage),
        );

        await expect(service.handleCallback({ code: 'code', state: 'valid-state' })).rejects.toThrow(NAuthException);
        await expect(service.handleCallback({ code: 'code', state: 'valid-state' })).rejects.toMatchObject({
          code: AuthErrorCode.PRESIGNUP_FAILED,
          message: customMessage,
        });

        expect(mockHookRegistry.executePreSignup).toHaveBeenCalled();
        expect(mockUserRepository.save).not.toHaveBeenCalled();
      });

      it('should wrap non-PRESIGNUP_FAILED errors in PRESIGNUP_FAILED for social signup', async () => {
        // Mock the HookRegistry to throw the wrapped exception (as the real HookRegistry would)
        mockHookRegistry.executePreSignup.mockRejectedValue(
          new NAuthException(AuthErrorCode.PRESIGNUP_FAILED, 'External validation service unavailable'),
        );

        await expect(service.handleCallback({ code: 'code', state: 'valid-state' })).rejects.toThrow(NAuthException);
        await expect(service.handleCallback({ code: 'code', state: 'valid-state' })).rejects.toMatchObject({
          code: AuthErrorCode.PRESIGNUP_FAILED,
          message: 'External validation service unavailable',
        });

        expect(mockHookRegistry.executePreSignup).toHaveBeenCalled();
        expect(mockUserRepository.save).not.toHaveBeenCalled();
      });
    });

    it('should throw error when provider config is missing', async () => {
      mockConfig.social = undefined;
      const newService = new TestSocialAuthProviderService(
        mockConfig,
        mockLogger,
        mockAuthService as unknown as AuthService,
        mockSocialAuthService,
        mockJwtService,
        mockSessionService,
        mockChallengeHelper,
        mockClientInfoService,
        mockStateStore,
        mockUserRepository,
        mockPhoneVerificationService,
        mockAuditService,
        undefined,
        mockHookRegistry,
      );

      try {
        await newService.handleCallback({ code: 'code', state: 'state' });
        fail('Should have thrown NAuthException');
      } catch (error) {
        expect(error).toBeInstanceOf(NAuthException);
        expect((error as NAuthException).code).toBe(AuthErrorCode.SOCIAL_CONFIG_MISSING);
      }
    });
  });

  describe('verifyToken', () => {
    it('should verify native token and return auth response', async () => {
      mockSocialAuthService.findSocialAccountByProvider.mockResolvedValue(null);
      mockUserRepository.findOne.mockResolvedValue(null); // No existing user by email
      mockUserRepository.create.mockReturnValue(mockUser as any);
      mockUserRepository.save.mockResolvedValue(mockUser as any);
      mockSocialAuthService.createOrUpdateSocialAccount.mockResolvedValue(undefined);

      const result = await service.verifyToken({ idToken: 'id-token', provider: 'google' });

      expect(result).toBeDefined();
      expect(mockUserRepository.create).toHaveBeenCalled();
      expect(mockUserRepository.save).toHaveBeenCalled();
    });

    describe('preSignup hook', () => {
      beforeEach(() => {
        mockSocialAuthService.findSocialAccountByProvider.mockResolvedValue(null);
        mockUserRepository.findOne.mockResolvedValue(null);
        mockUserRepository.create.mockReturnValue(mockUser as any);
        mockUserRepository.save.mockResolvedValue(mockUser as any);
        mockSocialAuthService.createOrUpdateSocialAccount.mockResolvedValue(undefined);
      });

      it('should execute preSignup hook before user creation for native token verification', async () => {
        mockHookRegistry.executePreSignup.mockResolvedValue(undefined);

        await service.verifyToken({ idToken: 'id-token', provider: 'google' });

        expect(mockHookRegistry.executePreSignup).toHaveBeenCalledTimes(1);
        expect(mockHookRegistry.executePreSignup).toHaveBeenCalledWith(
          expect.objectContaining({
            id: 'test-user-id',
            email: 'user@example.com',
            firstName: 'John',
            lastName: 'Doe',
            verified: true,
          }),
          'social',
          'google',
          false, // adminSignup flag
        );
        expect(mockUserRepository.save).toHaveBeenCalled();
      });

      it('should block native token signup when preSignup hook throws PRESIGNUP_FAILED', async () => {
        const customMessage = 'Signups from this email domain are not allowed';
        mockHookRegistry.executePreSignup.mockRejectedValue(
          new NAuthException(AuthErrorCode.PRESIGNUP_FAILED, customMessage),
        );

        try {
          await service.verifyToken({ idToken: 'id-token', provider: 'google' });
          fail('Should have thrown NAuthException');
        } catch (error: any) {
          expect(error).toBeInstanceOf(NAuthException);
          expect(error.code).toBe(AuthErrorCode.PRESIGNUP_FAILED);
          expect(error.message).toBe(customMessage);
        }

        expect(mockHookRegistry.executePreSignup).toHaveBeenCalled();
        expect(mockUserRepository.save).not.toHaveBeenCalled();
      });

      it('should wrap non-PRESIGNUP_FAILED errors in PRESIGNUP_FAILED for native token signup', async () => {
        // Mock the HookRegistry to throw the wrapped exception (as the real HookRegistry would)
        mockHookRegistry.executePreSignup.mockRejectedValue(
          new NAuthException(AuthErrorCode.PRESIGNUP_FAILED, 'External validation service unavailable'),
        );

        try {
          await service.verifyToken({ idToken: 'id-token', provider: 'google' });
          fail('Should have thrown NAuthException');
        } catch (error: any) {
          expect(error).toBeInstanceOf(NAuthException);
          expect(error.code).toBe(AuthErrorCode.PRESIGNUP_FAILED);
          expect(error.message).toBe('External validation service unavailable');
        }

        expect(mockHookRegistry.executePreSignup).toHaveBeenCalled();
        expect(mockUserRepository.save).not.toHaveBeenCalled();
      });
    });

    it('should throw error when provider is not enabled', async () => {
      (mockConfig.social as any).google.enabled = false;
      const newService = new TestSocialAuthProviderService(
        mockConfig,
        mockLogger,
        mockAuthService as unknown as AuthService,
        mockSocialAuthService,
        mockJwtService,
        mockSessionService,
        mockChallengeHelper,
        mockClientInfoService,
        mockStateStore,
        mockUserRepository,
        mockPhoneVerificationService,
        mockAuditService,
        undefined,
        mockHookRegistry,
      );

      try {
        await newService.verifyToken({ idToken: 'id-token', provider: 'google' });
        fail('Should have thrown NAuthException');
      } catch (error) {
        expect(error).toBeInstanceOf(NAuthException);
        expect((error as NAuthException).code).toBe(AuthErrorCode.SOCIAL_CONFIG_MISSING);
      }
    });
  });

  describe('linkAccount', () => {
    it('should link social account to existing user', async () => {
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockSocialAuthService.findSocialAccountByProvider.mockResolvedValue(null);
      mockSocialAuthService.createOrUpdateSocialAccount.mockResolvedValue(undefined);

      const result = await service.linkAccount('user-123', 'code', 'valid-state');

      expect(result.message).toContain('account linked successfully');
      expect(mockSocialAuthService.createOrUpdateSocialAccount).toHaveBeenCalled();
      expect(mockStateStore.validateAndConsumeCsrfState).toHaveBeenCalledWith('google', 'valid-state');
    });

    it('should throw error when account is already linked', async () => {
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      // The check happens after getOAuthProfile, so we need to mock the service to return an account
      // when called with the provider name and profile.id from getOAuthProfile
      mockSocialAuthService.findSocialAccountByProvider.mockImplementation((provider: string, providerId: string) => {
        if (provider === 'google' && providerId === 'test-user-id') {
          return Promise.resolve({
            id: 1,
            provider: 'google',
            providerId: 'test-user-id',
            user: { id: 2 }, // Different user
          } as any);
        }
        return Promise.resolve(null);
      });

      try {
        await service.linkAccount('user-123', 'code', 'valid-state');
        fail('Should have thrown NAuthException');
      } catch (error) {
        expect(error).toBeInstanceOf(NAuthException);
        expect((error as NAuthException).code).toBe(AuthErrorCode.SOCIAL_ACCOUNT_LINKED);
      }
    });
  });

  // ============================================================================
  // Email matching: providers return emails as typed, the toolkit stores them lowercased
  // ============================================================================
  describe('provider email casing', () => {
    const MIXED = 'John.Smith@Contoso.com';
    const LOWER = 'john.smith@contoso.com';
    let rows: Array<{ id: number; sub: string; email: string; isEmailVerified: boolean }>;

    const profileWith = (overrides: Partial<OAuthUserProfile> = {}): OAuthUserProfile => ({
      id: 'provider-id',
      email: MIXED,
      firstName: 'John',
      lastName: 'Smith',
      picture: null,
      verified: true,
      raw: { email: MIXED },
      ...overrides,
    });

    const useProfile = (profile: OAuthUserProfile): void => {
      const target = service as unknown as {
        getOAuthProfile: () => Promise<OAuthUserProfile>;
        verifyNativeToken: () => Promise<OAuthUserProfile>;
      };
      jest.spyOn(target, 'getOAuthProfile').mockResolvedValue(profile);
      jest.spyOn(target, 'verifyNativeToken').mockResolvedValue(profile);
    };

    const linkedUserId = (): unknown => mockSocialAuthService.createOrUpdateSocialAccount.mock.calls[0]?.[0];

    beforeEach(() => {
      rows = [];
      (mockConfig.social as { google: { autoLink: boolean } }).google.autoLink = true;
      mockSocialAuthService.findSocialAccountByProvider.mockResolvedValue(null);
      // Compares case-sensitively, as a Postgres varchar does.
      mockUserRepository.findOne.mockImplementation(
        (async (options: { where: { email: string } }) =>
          rows.find((row) => row.email === options.where.email) ?? null) as never,
      );
      mockUserRepository.create.mockImplementation(((data: object) => data) as never);
      mockUserRepository.save.mockImplementation((async (data: { email: string; isEmailVerified: boolean }) => {
        const saved = { ...data, id: rows.length + 1, sub: `sub-${rows.length + 1}` };
        rows.push(saved);
        return saved;
      }) as never);
    });

    it('links to the existing account when only the case differs', async () => {
      rows.push({ id: 1, sub: 'sub-1', email: LOWER, isEmailVerified: true });
      useProfile(profileWith());

      await service.handleCallback({ code: 'code', state: 'valid-state' });

      expect(rows).toHaveLength(1);
      expect(linkedUserId()).toBe(1);
    });

    it('links on the native token path too', async () => {
      rows.push({ id: 1, sub: 'sub-1', email: LOWER, isEmailVerified: true });
      useProfile(profileWith());

      await service.verifyToken({ idToken: 'id-token', provider: 'google' });

      expect(rows).toHaveLength(1);
      expect(linkedUserId()).toBe(1);
    });

    it('stores a new user with a trimmed, lowercased email and gives hooks the same value', async () => {
      useProfile(profileWith({ email: ` ${MIXED} ` }));

      await service.handleCallback({ code: 'code', state: 'valid-state' });

      expect(rows.map((row) => row.email)).toEqual([LOWER]);
      expect(mockHookRegistry.executePreSignup).toHaveBeenCalledWith(
        expect.objectContaining({ email: LOWER, raw: { email: MIXED } }),
        'social',
        'google',
        false,
      );
    });

    it('still matches a user stored unnormalized by an earlier release', async () => {
      rows.push({ id: 1, sub: 'sub-1', email: MIXED, isEmailVerified: true });
      useProfile(profileWith());

      await service.handleCallback({ code: 'code', state: 'valid-state' });

      expect(rows).toHaveLength(1);
      expect(linkedUserId()).toBe(1);
    });

    it('prefers the normalized account when an earlier release created a duplicate', async () => {
      rows.push({ id: 1, sub: 'sub-1', email: MIXED, isEmailVerified: true });
      rows.push({ id: 2, sub: 'sub-2', email: LOWER, isEmailVerified: true });
      useProfile(profileWith());

      await service.handleCallback({ code: 'code', state: 'valid-state' });

      expect(linkedUserId()).toBe(2);
    });

    it('does not link an unverified account to an unproven email that differs only in case', async () => {
      rows.push({ id: 1, sub: 'sub-1', email: LOWER, isEmailVerified: false });
      useProfile(profileWith({ verified: false }));

      await expect(service.handleCallback({ code: 'code', state: 'valid-state' })).rejects.toMatchObject({
        code: AuthErrorCode.EMAIL_EXISTS,
      });

      expect(rows).toEqual([{ id: 1, sub: 'sub-1', email: LOWER, isEmailVerified: false }]);
      expect(mockSocialAuthService.createOrUpdateSocialAccount).not.toHaveBeenCalled();
    });

    describe('when auto-link is off and the email is taken', () => {
      beforeEach(() => {
        (mockConfig.social as { google: { autoLink: boolean } }).google.autoLink = false;
        rows.push({ id: 1, sub: 'sub-1', email: LOWER, isEmailVerified: true });
        useProfile(profileWith());
      });

      it('reports EMAIL_EXISTS from the callback without creating a user or running preSignup', async () => {
        await expect(service.handleCallback({ code: 'code', state: 'valid-state' })).rejects.toMatchObject({
          code: AuthErrorCode.EMAIL_EXISTS,
        });

        expect(rows).toHaveLength(1);
        expect(mockHookRegistry.executePreSignup).not.toHaveBeenCalled();
        expect(mockSocialAuthService.createOrUpdateSocialAccount).not.toHaveBeenCalled();
      });

      it('reports EMAIL_EXISTS from the native path instead of SOCIAL_TOKEN_INVALID', async () => {
        await expect(service.verifyToken({ idToken: 'id-token', provider: 'google' })).rejects.toMatchObject({
          code: AuthErrorCode.EMAIL_EXISTS,
        });
      });

      it('still reports SIGNUP_DISABLED when signup is off', async () => {
        (mockConfig.social as { google: { allowSignup: boolean } }).google.allowSignup = false;

        await expect(service.handleCallback({ code: 'code', state: 'valid-state' })).rejects.toMatchObject({
          code: AuthErrorCode.SIGNUP_DISABLED,
        });
      });
    });
  });

  // ============================================================================
  // Auto-link security: an unproven account must not keep its old credentials
  // ============================================================================
  describe('auto-linking to an existing account', () => {
    const removed = {
      password: true,
      phone: true,
      sessions: 1,
      mfaDevices: 1,
      trustedDevices: 0,
      socialAccounts: 0,
      apiKeys: 0,
    };
    let claim: jest.SpyInstance;

    const setUp = (local: Partial<IUser>, after: Partial<IUser> | null = null, providerVerified = true): void => {
      const stored = { id: 1, sub: 'sub-1', email: 'user@example.com', ...local };
      mockUserRepository.findOne.mockImplementation((async (options: { where: { id?: number } }) =>
        options.where.id && after ? { ...stored, ...after } : stored) as never);
      jest
        .spyOn(service as unknown as { getOAuthProfile: () => Promise<OAuthUserProfile> }, 'getOAuthProfile')
        .mockResolvedValue({
          id: 'provider-id',
          email: 'user@example.com',
          firstName: null,
          lastName: null,
          picture: null,
          verified: providerVerified,
          raw: {},
        });
    };
    const callback = (): Promise<unknown> => service.handleCallback({ code: 'code', state: 'valid-state' });

    beforeEach(() => {
      (mockConfig.social as { google: { autoLink: boolean } }).google.autoLink = true;
      mockSocialAuthService.findSocialAccountByProvider.mockResolvedValue(null);
      claim = jest.spyOn(accountClaim, 'claimUnverifiedAccount').mockResolvedValue(removed);
    });

    afterEach(() => {
      claim.mockRestore();
    });

    it('removes old credentials when the local email was never verified', async () => {
      const after = { isEmailVerified: true, phone: null, isPhoneVerified: false, mfaEnabled: false };
      setUp({ isEmailVerified: false, phone: '+61400000666', isPhoneVerified: true, mfaEnabled: true }, after);

      await callback();

      expect(claim).toHaveBeenCalledTimes(1);
      expect(mockSocialAuthService.createOrUpdateSocialAccount.mock.calls[0][0]).toBe(1);
      expect(mockAuditService.recordEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: AuthAuditEventType.EMAIL_VERIFIED,
          reason: 'unverified_account_claimed',
          metadata: expect.objectContaining({ provider: 'google', removed }),
        }),
      );
      expect(mockHookRegistry.executeUserProfileUpdated).toHaveBeenCalledWith(
        expect.objectContaining({
          user: expect.objectContaining({ phone: null, isEmailVerified: true }),
          changedFields: [
            { fieldName: 'isEmailVerified', oldValue: false, newValue: true },
            { fieldName: 'phone', oldValue: '+61400000666', newValue: null },
            { fieldName: 'isPhoneVerified', oldValue: true, newValue: false },
            { fieldName: 'mfaEnabled', oldValue: true, newValue: false },
          ],
        }),
      );
    });

    it('leaves an account with a verified email untouched', async () => {
      setUp({ isEmailVerified: true, phone: '+61400000001' });

      await callback();

      expect(claim).not.toHaveBeenCalled();
      expect(mockUserRepository.update).not.toHaveBeenCalled();
      expect(mockSocialAuthService.createOrUpdateSocialAccount.mock.calls[0][0]).toBe(1);
    });

    it.each([true, false])(
      'never links an email the provider did not verify (local email verified: %p)',
      async (isEmailVerified) => {
        setUp({ isEmailVerified }, null, false);

        await expect(callback()).rejects.toMatchObject({ code: AuthErrorCode.EMAIL_EXISTS });

        expect(claim).not.toHaveBeenCalled();
        expect(mockSocialAuthService.createOrUpdateSocialAccount).not.toHaveBeenCalled();
      },
    );

    it('signs in when a parallel login by the same owner claimed the account first', async () => {
      claim.mockResolvedValue(null);
      setUp({ isEmailVerified: false }, { isEmailVerified: true });

      await callback();

      expect(mockSocialAuthService.createOrUpdateSocialAccount.mock.calls[0][0]).toBe(1);
      expect(mockHookRegistry.executeUserProfileUpdated).not.toHaveBeenCalled();
    });

    it('does not link when the email was moved off the account during the claim', async () => {
      claim.mockResolvedValue(null);
      setUp({ isEmailVerified: false }, { email: 'other@example.com', isEmailVerified: true });

      await expect(callback()).rejects.toMatchObject({ code: AuthErrorCode.EMAIL_EXISTS });

      expect(mockSocialAuthService.createOrUpdateSocialAccount).not.toHaveBeenCalled();
    });
  });

  // ============================================================================
  // MFA grace period: signup vs returning login
  // ============================================================================

  describe('a sign-in through an existing link that is overtaken by a change to the account', () => {
    // The account is claimed by the owner of its email (or the link is removed) after this
    // sign-in found the link and before it finished.
    const profile: OAuthUserProfile = {
      id: 'provider-id',
      email: 'user@example.com',
      firstName: null,
      lastName: null,
      picture: null,
      verified: false,
      raw: { sub: 'provider-id' },
    };
    const signIn = (): Promise<unknown> => {
      const user = { id: 1, sub: 'sub-1', email: 'user@example.com', isEmailVerified: false } as IUser;
      mockSocialAuthService.findSocialAccountByProvider.mockResolvedValue({ id: 9, user } as never);
      jest
        .spyOn(service as unknown as { getOAuthProfile: () => Promise<OAuthUserProfile> }, 'getOAuthProfile')
        .mockResolvedValue(profile);
      return service.handleCallback({ code: 'code', state: 'valid-state' });
    };

    beforeEach(() => {
      mockUserRepository.update.mockResolvedValue({ affected: 1 } as never);
    });

    it('refreshes the link it came in through and never creates one', async () => {
      await signIn();

      expect(mockSocialAuthService.touchSocialAccount).toHaveBeenCalledWith(
        1,
        'google',
        'provider-id',
        'user@example.com',
        profile.raw,
      );
      expect(mockSocialAuthService.createOrUpdateSocialAccount).not.toHaveBeenCalled();
    });

    it('stops, without issuing anything, when the link has gone by the time it is refreshed', async () => {
      mockSocialAuthService.touchSocialAccount.mockResolvedValue(false);

      await expect(signIn()).rejects.toMatchObject({ code: AuthErrorCode.EMAIL_EXISTS });

      expect(mockSocialAuthService.createOrUpdateSocialAccount).not.toHaveBeenCalled();
      expect(mockChallengeHelper.determineAuthResponse).not.toHaveBeenCalled();
    });

    it('checks the link again after the session exists, and withdraws the session if it has gone', async () => {
      mockSocialAuthService.isStillLinked.mockResolvedValue(false);

      await expect(signIn()).rejects.toMatchObject({ code: AuthErrorCode.EMAIL_EXISTS });

      expect(mockSocialAuthService.isStillLinked).toHaveBeenCalledWith(1, 'google', 'provider-id');
      expect(mockChallengeHelper.determineAuthResponse.mock.invocationCallOrder[0]).toBeLessThan(
        mockSocialAuthService.isStillLinked.mock.invocationCallOrder[0],
      );
      expect(mockAuthService.withdrawIssuedCredentials).toHaveBeenCalledWith(
        expect.objectContaining({ accessToken: expect.any(String) }),
        'Account changed during sign-in',
      );
    });

    it('signs in normally when nothing changed', async () => {
      const response = (await signIn()) as { accessToken?: string };

      expect(response.accessToken).toBeDefined();
      expect(mockAuthService.withdrawIssuedCredentials).not.toHaveBeenCalled();
    });

    it('does not run the check for a brand new user, whose link this sign-in creates itself', async () => {
      mockSocialAuthService.findSocialAccountByProvider.mockResolvedValue(null);
      mockUserRepository.findOne.mockResolvedValue(null);
      mockUserRepository.create.mockReturnValue(mockUser as never);
      mockUserRepository.save.mockResolvedValue(mockUser as never);
      jest
        .spyOn(service as unknown as { getOAuthProfile: () => Promise<OAuthUserProfile> }, 'getOAuthProfile')
        .mockResolvedValue({ ...profile, verified: true });

      await ContextStorage.run(async () => {
        await service.handleCallback({ code: 'code', state: 'valid-state' });
      });

      expect(mockSocialAuthService.createOrUpdateSocialAccount).toHaveBeenCalled();
      expect(mockSocialAuthService.touchSocialAccount).not.toHaveBeenCalled();
      expect(mockSocialAuthService.isStillLinked).not.toHaveBeenCalled();
    });
  });

  describe('a returning linked user whose email is still unverified', () => {
    const linked = (
      local: Partial<IUser>,
      profile: Partial<OAuthUserProfile>,
    ): { user: IUser; callback: () => Promise<unknown> } => {
      const user = { id: 1, sub: 'sub-1', email: 'user@example.com', isEmailVerified: false, ...local } as IUser;
      mockSocialAuthService.findSocialAccountByProvider.mockResolvedValue({ user } as never);
      jest
        .spyOn(service as unknown as { getOAuthProfile: () => Promise<OAuthUserProfile> }, 'getOAuthProfile')
        .mockResolvedValue({
          id: 'provider-id',
          email: 'user@example.com',
          firstName: null,
          lastName: null,
          picture: null,
          verified: true,
          raw: {},
          ...profile,
        });
      return { user, callback: () => service.handleCallback({ code: 'code', state: 'valid-state' }) };
    };

    beforeEach(() => {
      mockUserRepository.update.mockResolvedValue({ affected: 1 } as never);
    });

    it('is marked verified when the provider now vouches for the same address', async () => {
      const { callback } = linked({}, { email: 'User@Example.com', verified: true });

      await callback();

      // Only the flag, and only while the address is still this one and unverified
      expect(mockUserRepository.update).toHaveBeenCalledWith(
        { id: 1, email: 'user@example.com', isEmailVerified: false },
        { isEmailVerified: true },
      );
      expect(mockAuditService.recordEvent).toHaveBeenCalledWith(
        expect.objectContaining({ eventType: AuthAuditEventType.EMAIL_VERIFIED, authMethod: 'google' }),
      );
      expect(mockHookRegistry.executeUserProfileUpdated).toHaveBeenCalledWith(
        expect.objectContaining({
          changedFields: [{ fieldName: 'isEmailVerified', oldValue: false, newValue: true }],
        }),
      );
      // The response is built from the verified account, so no code is asked
      expect(mockChallengeHelper.determineAuthResponse).toHaveBeenCalledWith(
        expect.objectContaining({ user: expect.objectContaining({ isEmailVerified: true }) }),
      );
    });

    it('stays unverified when the provider still does not vouch for the address', async () => {
      const { callback } = linked({}, { verified: false });

      await callback();

      expect(mockUserRepository.update).not.toHaveBeenCalledWith(expect.anything(), { isEmailVerified: true });
      expect(mockChallengeHelper.determineAuthResponse).toHaveBeenCalledWith(
        expect.objectContaining({ user: expect.objectContaining({ isEmailVerified: false }) }),
      );
    });

    it('stays unverified when the provider vouches for a different address than the account has', async () => {
      // e.g. the account was moved to another address after it was linked
      const { callback } = linked({ email: 'victim@example.com' }, { email: 'user@example.com', verified: true });

      await callback();

      expect(mockUserRepository.update).not.toHaveBeenCalledWith(expect.anything(), { isEmailVerified: true });
    });

    it('stays unverified in the response when the address changed between the read and the update', async () => {
      mockUserRepository.update.mockResolvedValue({ affected: 0 } as never);
      const { callback } = linked({}, { verified: true });

      await callback();

      expect(mockChallengeHelper.determineAuthResponse).toHaveBeenCalledWith(
        expect.objectContaining({ user: expect.objectContaining({ isEmailVerified: false }) }),
      );
      expect(mockHookRegistry.executeUserProfileUpdated).not.toHaveBeenCalled();
    });

    it('leaves an already verified account alone', async () => {
      const { callback } = linked({ isEmailVerified: true }, { verified: true });

      await callback();

      expect(mockUserRepository.update).not.toHaveBeenCalledWith(expect.anything(), { isEmailVerified: true });
    });
  });

  describe('verifyToken: limits on the verification email reach the caller as they are', () => {
    it.each([AuthErrorCode.RATE_LIMIT_EMAIL, AuthErrorCode.RATE_LIMIT_RESEND])('rethrows %s', async (code) => {
      jest
        .spyOn(service as unknown as { verifyNativeToken: () => Promise<OAuthUserProfile> }, 'verifyNativeToken')
        .mockResolvedValue({
          id: 'provider-id',
          email: 'user@example.com',
          firstName: null,
          lastName: null,
          picture: null,
          verified: false,
          raw: {},
        });
      mockSocialAuthService.findSocialAccountByProvider.mockResolvedValue({
        user: { id: 1, sub: 'sub-1', email: 'user@example.com', isEmailVerified: false },
      } as never);
      mockChallengeHelper.determineAuthResponse.mockRejectedValue(new NAuthException(code, 'wait'));

      await expect(service.verifyToken({ provider: 'google', idToken: 'id-token' } as never)).rejects.toMatchObject({
        code,
      });
    });
  });

  describe('MFA grace period signup detection', () => {
    /**
     * Read the isSignup flag the service passed to the challenge helper
     */
    const capturedIsSignup = (): boolean | undefined =>
      (mockChallengeHelper.determineAuthResponse as jest.Mock).mock.calls[0][0].isSignup;

    beforeEach(() => {
      mockSocialAuthService.createOrUpdateSocialAccount.mockResolvedValue(undefined);
    });

    it('marks a first-time social user as a signup', async () => {
      // No linked social account and no matching email - the user is created in this request
      mockSocialAuthService.findSocialAccountByProvider.mockResolvedValue(null);
      mockUserRepository.findOne.mockResolvedValue(null);
      mockUserRepository.create.mockReturnValue(mockUser as any);
      mockUserRepository.save.mockResolvedValue(mockUser as any);

      await ContextStorage.run(async () => {
        await service.verifyToken({ idToken: 'id-token', provider: 'google' });
      });

      expect(capturedIsSignup()).toBe(true);
      expect(mockChallengeHelper.determineAuthResponse).toHaveBeenCalledWith(
        expect.objectContaining({ isSocialLogin: true, isSignup: true }),
      );
    });

    it('does not mark a returning social login as a signup', async () => {
      // Existing linked social account - no user is created
      mockSocialAuthService.findSocialAccountByProvider.mockResolvedValue({ user: mockUser } as any);

      await ContextStorage.run(async () => {
        await service.verifyToken({ idToken: 'id-token', provider: 'google' });
      });

      expect(capturedIsSignup()).toBe(false);
      expect(mockUserRepository.save).not.toHaveBeenCalled();
    });

    it('does not leak the signup flag to a different user in the same request', async () => {
      // A user was created earlier in this request, but the response is built for someone
      // else - the flag must not apply, or that user would skip enforced MFA setup.
      mockSocialAuthService.findSocialAccountByProvider.mockResolvedValue(null);
      mockUserRepository.findOne.mockResolvedValue(null);
      mockUserRepository.create.mockReturnValue(mockUser as any);
      mockUserRepository.save.mockResolvedValue({ ...mockUser, id: 99 } as any);

      await ContextStorage.run(async () => {
        await service.verifyToken({ idToken: 'id-token', provider: 'google' });

        (mockChallengeHelper.determineAuthResponse as jest.Mock).mockClear();
        // Different user id than the one created above
        await (
          service as unknown as { createAuthResponse: (u: IUser, d: 'web' | 'mobile') => Promise<unknown> }
        ).createAuthResponse({ ...mockUser, id: 1 } as IUser, 'mobile');
      });

      expect(capturedIsSignup()).toBe(false);
    });

    it('falls back to a non-signup flow when no request context is active', async () => {
      // Direct invocation outside ContextStorage.run() must not throw
      mockSocialAuthService.findSocialAccountByProvider.mockResolvedValue(null);
      mockUserRepository.findOne.mockResolvedValue(null);
      mockUserRepository.create.mockReturnValue(mockUser as any);
      mockUserRepository.save.mockResolvedValue(mockUser as any);

      await expect(service.verifyToken({ idToken: 'id-token', provider: 'google' })).resolves.toBeDefined();
      expect(capturedIsSignup()).toBe(false);
    });
  });
});
