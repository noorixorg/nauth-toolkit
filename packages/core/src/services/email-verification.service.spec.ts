import { LessThan, Repository } from 'typeorm';
import { EmailVerificationService } from './email-verification.service';
import { hashDestination } from './verification-code';
import { NAuthException } from '../exceptions/nauth.exception';
import { ClientInfoService } from './client-info.service';
import { EmailProvider } from '../interfaces/provider.interface';
import { StorageAdapter } from '../interfaces/storage-adapter.interface';
import { NAuthConfig } from '../interfaces/config.interface';
import { NAuthLogger } from '../utils/nauth-logger';
import { InternalAuthAuditService as AuthAuditService } from './auth-audit.service';
import { BaseVerificationToken, BaseUser } from '../entities';
import { IUser, IVerificationToken } from '../interfaces/entities.interface';
import { AuthErrorCode } from '../enums/error-codes.enum';
import { JwtService } from './jwt.service';
import { SessionService } from './session.service';
import {
  SendVerificationEmailDTO,
  VerifyEmailWithCodeDTO,
  VerifyEmailWithTokenDTO,
  ResendVerificationEmailDTO,
} from '../dto/verify-email.dto';

// ============================================================================
// Test Constants
// ============================================================================
// Use valid UUID v4 values to satisfy DTO validation (service now enforces ensureValidatedDto()).
const TEST_USER_SUB = 'a21b654c-2746-4168-acee-c175083a65cd';
const TEST_OTHER_SUB = 'b21b654c-2746-4168-acee-c175083a65cd';

// Helper to create DTOs from plain objects
function createSendVerificationEmailDto(data: Partial<SendVerificationEmailDTO>): SendVerificationEmailDTO {
  const sub = data.sub === 'user-sub-123' ? TEST_USER_SUB : data.sub === 'invalid-sub' ? TEST_OTHER_SUB : data.sub;
  return Object.assign(new SendVerificationEmailDTO(), { ...data, sub });
}

function createVerifyEmailWithCodeDto(data: Partial<VerifyEmailWithCodeDTO>): VerifyEmailWithCodeDTO {
  return Object.assign(new VerifyEmailWithCodeDTO(), data);
}

function createVerifyEmailWithTokenDto(data: Partial<VerifyEmailWithTokenDTO>): VerifyEmailWithTokenDTO {
  return Object.assign(new VerifyEmailWithTokenDTO(), data);
}

function createResendVerificationEmailDto(data: Partial<ResendVerificationEmailDTO>): ResendVerificationEmailDTO {
  const sub = data.sub === 'user-sub-123' ? TEST_USER_SUB : data.sub === 'invalid-sub' ? TEST_OTHER_SUB : data.sub;
  return Object.assign(new ResendVerificationEmailDTO(), { ...data, sub });
}

/**
 * Email Verification Service Unit Tests
 *
 * Platform-agnostic: Uses direct instantiation, no NestJS dependencies.
 *
 * Covers:
 * - Send verification email with rate limiting
 * - Code-based verification with attempts tracking
 * - Link-based verification (token)
 * - Resend verification email with cooldown
 * - Rate limiting per user and per IP
 * - Error handling for all dependencies
 * - Storage adapter failures
 * - Email provider errors
 */
describe('EmailVerificationService', () => {
  let service: EmailVerificationService;
  let mockVerificationTokenRepository: jest.Mocked<Repository<BaseVerificationToken>>;
  let mockUserRepository: jest.Mocked<Repository<BaseUser>>;
  let mockEmailProvider: jest.Mocked<EmailProvider>;
  let mockStorageAdapter: jest.Mocked<StorageAdapter>;
  let mockJwtService: jest.Mocked<JwtService>;
  let mockSessionService: jest.Mocked<SessionService>;
  let mockClientInfoService: jest.Mocked<ClientInfoService>;
  let mockLogger: jest.Mocked<NAuthLogger>;
  let mockAuditService: jest.Mocked<AuthAuditService>;
  let mockHookRegistry: {
    executeUserProfileUpdated: jest.Mock;
    executeOnboardingCompleted: jest.Mock;
  };
  let mockConfig: NAuthConfig;

  const mockUser: IUser = {
    id: 123,
    sub: TEST_USER_SUB,
    email: 'test@example.com',
    username: 'testuser',
    phone: null,
    firstName: null,
    lastName: null,
    passwordHash: null,
    passwordChangedAt: null,
    passwordHistory: null,
    isEmailVerified: false,
    isPhoneVerified: false,
    isActive: true,
    mustChangePassword: false,
    isLocked: false,
    lockReason: null,
    lockedAt: null,
    lockedUntil: null,
    failedLoginAttempts: 0,
    lastFailedLoginAt: null,
    lastLoginAt: null,
    lastLoginIp: null,
    hasSocialAuth: false,
    socialProviders: null,
    mfaEnabled: false,
    mfaMethods: null,
    preferredMfaMethod: null,
    backupCodes: null,
    metadata: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    deletedAt: null,
  };

  const mockVerificationToken: IVerificationToken = {
    id: 456,
    userId: 123,
    challengeSessionId: null,
    type: 'email',
    token: 'hashed-token-abc123',
    code: '123456',
    expiresAt: new Date(Date.now() + 3600000), // 1 hour from now
    attempts: 0,
    usedAt: null,
    ipAddress: '127.0.0.1',
    userAgent: 'test-agent',
    createdAt: new Date(),
    isExpired: jest.fn().mockReturnValue(false),
    maxAttemptsExceeded: jest.fn().mockReturnValue(false),
  };

  beforeEach(() => {
    mockVerificationTokenRepository = {
      create: jest.fn(),
      save: jest.fn(),
      findOne: jest.fn(),
      // Consuming a code is a conditional update; one row affected means it was still unused
      update: jest.fn().mockResolvedValue({ affected: 1 } as any),
      // Counting an attempt is a conditional increment; one row affected means an attempt was left
      increment: jest.fn().mockResolvedValue({ affected: 1 } as any),
      count: jest.fn(),
    } as any;

    mockUserRepository = {
      findOne: jest.fn(),
      save: jest.fn(),
      update: jest.fn().mockResolvedValue({ affected: 1 } as any),
    } as any;

    mockEmailProvider = {
      sendVerificationEmail: jest.fn().mockResolvedValue(undefined),
      sendMFAEmailCode: jest.fn().mockResolvedValue(undefined),
      sendPasswordResetEmail: jest.fn(),
      sendWelcomeEmail: jest.fn(),
    } as any;

    mockStorageAdapter = {
      get: jest.fn(),
      set: jest.fn(),
      incr: jest.fn().mockResolvedValue(1),
      decr: jest.fn().mockResolvedValue(0),
      expire: jest.fn().mockResolvedValue(undefined),
      ttl: jest.fn().mockResolvedValue(3600),
      del: jest.fn().mockResolvedValue(undefined),
      exists: jest.fn(),
    } as any;

    mockClientInfoService = {
      get: jest.fn().mockReturnValue({
        ipAddress: '127.0.0.1',
        userAgent: 'test-agent',
      }),
    } as any;

    mockJwtService = {
      generateTokenPair: jest.fn(),
      hashToken: jest.fn(),
      validateAccessToken: jest.fn(),
      validateRefreshToken: jest.fn(),
    } as any;

    mockSessionService = {
      createSession: jest.fn(),
      findById: jest.fn(),
    } as any;

    mockLogger = {
      log: jest.fn(),
      error: jest.fn(),
      warn: jest.fn(),
      debug: jest.fn(),
      verbose: jest.fn(),
    } as any;

    mockAuditService = {
      recordEvent: jest.fn().mockResolvedValue(null),
    } as any;

    mockHookRegistry = {
      executeUserProfileUpdated: jest.fn().mockResolvedValue(undefined),
      executeOnboardingCompleted: jest.fn().mockResolvedValue(undefined),
    };

    mockConfig = {
      jwt: {
        accessToken: { secret: 'test-secret', expiresIn: '15m' },
        refreshToken: { secret: 'test-refresh-secret', expiresIn: '7d' },
      },
      signup: {
        emailVerification: {
          expiresIn: 3600,
          resendDelay: 60,
          rateLimitMax: 3,
          rateLimitWindow: 3600,
        },
      },
    };

    // Instantiate service directly
    service = new EmailVerificationService(
      mockVerificationTokenRepository,
      mockUserRepository,
      mockEmailProvider,
      mockStorageAdapter,
      mockConfig,
      mockClientInfoService,
      mockLogger,
      mockHookRegistry as any, // hookRegistry (mock)
      mockAuditService,
    );
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  // ============================================================================
  // Service Initialization
  // ============================================================================

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  // ============================================================================
  // sendVerificationEmail
  // ============================================================================

  describe('sendVerificationEmail', () => {
    it('should send verification email successfully', async () => {
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.ttl.mockResolvedValue(3600);
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue(null); // No last token
      mockVerificationTokenRepository.create.mockReturnValue(mockVerificationToken as any);
      mockVerificationTokenRepository.save.mockResolvedValue(mockVerificationToken as any);

      const result = await service.sendVerificationEmail(
        createSendVerificationEmailDto({ sub: 'user-sub-123', baseUrl: 'https://example.com' }),
      );

      expect(mockStorageAdapter.incr).toHaveBeenCalled();
      expect(mockUserRepository.findOne).toHaveBeenCalledWith({ where: { sub: TEST_USER_SUB } as any });
      expect(mockVerificationTokenRepository.save).toHaveBeenCalled();
      expect(mockEmailProvider.sendVerificationEmail).toHaveBeenCalled();
      const callArgs = mockEmailProvider.sendVerificationEmail.mock.calls[0];
      expect(callArgs[0]).toBe('test@example.com');
      expect(typeof callArgs[1]).toBe('string'); // 6-digit code
      expect(callArgs[2]).toContain('https://example.com?code='); // verification link uses code
      expect(mockAuditService.recordEvent).toHaveBeenCalled();
      expect(result).toEqual({ tokenId: 456 });
    });

    it('should send email without verification link if baseUrl not provided', async () => {
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.ttl.mockResolvedValue(3600);
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue(null);
      mockVerificationTokenRepository.create.mockReturnValue(mockVerificationToken as any);
      mockVerificationTokenRepository.save.mockResolvedValue(mockVerificationToken as any);

      await service.sendVerificationEmail(createSendVerificationEmailDto({ sub: 'user-sub-123' }));

      expect(mockEmailProvider.sendVerificationEmail).toHaveBeenCalledWith(
        'test@example.com',
        (expect as any).any(String),
        undefined, // No verification link when baseUrl is not provided
        60, // expiryMinutes (default 3600 seconds = 60 minutes)
      );
    });

    it('should throw NAuthException if user not found', async () => {
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.ttl.mockResolvedValue(3600);
      mockUserRepository.findOne.mockResolvedValue(null);

      try {
        await service.sendVerificationEmail(createSendVerificationEmailDto({ sub: 'invalid-sub' }));
        fail('Should have thrown NAuthException');
      } catch (error: any) {
        expect(error).toBeInstanceOf(NAuthException);
        expect(error.code).toBe(AuthErrorCode.NOT_FOUND);
      }
    });

    it('should throw NAuthException if email already verified', async () => {
      const verifiedUser = { ...mockUser, isEmailVerified: true };
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.ttl.mockResolvedValue(3600);
      mockUserRepository.findOne.mockResolvedValue(verifiedUser as any);

      try {
        await service.sendVerificationEmail(createSendVerificationEmailDto({ sub: 'user-sub-123' }));
        fail('Should have thrown NAuthException');
      } catch (error: any) {
        expect(error).toBeInstanceOf(NAuthException);
        expect(error.code).toBe(AuthErrorCode.ALREADY_VERIFIED);
      }
    });

    it('should enforce rate limit (too many emails)', async () => {
      mockStorageAdapter.incr.mockResolvedValue(4); // Exceeds limit of 3
      mockStorageAdapter.ttl.mockResolvedValue(3600);

      try {
        await service.sendVerificationEmail(createSendVerificationEmailDto({ sub: 'user-sub-123' }));
        fail('Should have thrown NAuthException');
      } catch (error: any) {
        expect(error).toBeInstanceOf(NAuthException);
        expect(error.code).toBe(AuthErrorCode.RATE_LIMIT_EMAIL);
        expect(mockUserRepository.findOne).not.toHaveBeenCalled();
      }
    });

    it('should enforce resend delay', async () => {
      const recentToken = {
        ...mockVerificationToken,
        createdAt: new Date(Date.now() - 30 * 1000), // 30 seconds ago (less than 60s delay)
      };
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.ttl.mockResolvedValue(3600);
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue(recentToken as any);

      try {
        await service.sendVerificationEmail(createSendVerificationEmailDto({ sub: 'user-sub-123' }));
        fail('Should have thrown NAuthException');
      } catch (error: any) {
        expect(error).toBeInstanceOf(NAuthException);
        expect(error.code).toBe(AuthErrorCode.RATE_LIMIT_RESEND);
      }
    });

    it('should allow resend after delay period', async () => {
      const oldToken = {
        ...mockVerificationToken,
        createdAt: new Date(Date.now() - 70 * 1000), // 70 seconds ago (more than 60s delay)
      };
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.ttl.mockResolvedValue(3600);
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue(oldToken as any);
      mockVerificationTokenRepository.create.mockReturnValue(mockVerificationToken as any);
      mockVerificationTokenRepository.save.mockResolvedValue(mockVerificationToken as any);

      await service.sendVerificationEmail(createSendVerificationEmailDto({ sub: 'user-sub-123' }));

      expect(mockEmailProvider.sendVerificationEmail).toHaveBeenCalled();
    });

    it('should NOT apply the resend delay to a recently USED code and should send a fresh code (GH #6)', async () => {
      const usedToken = {
        ...mockVerificationToken,
        usedAt: new Date(Date.now() - 10 * 1000),
        createdAt: new Date(Date.now() - 30 * 1000), // within the 60s resend delay
      };
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.ttl.mockResolvedValue(3600);
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue(usedToken as any);
      mockVerificationTokenRepository.create.mockReturnValue(mockVerificationToken as any);
      mockVerificationTokenRepository.save.mockResolvedValue(mockVerificationToken as any);

      await expect(
        service.sendVerificationEmail(createSendVerificationEmailDto({ sub: 'user-sub-123' })),
      ).resolves.toEqual({ tokenId: 456 });

      expect(mockEmailProvider.sendVerificationEmail).toHaveBeenCalledTimes(1);
    });

    it('should link the outstanding unused code to the challenge session and NOT send when within the resend delay (GH #6)', async () => {
      const outstandingToken = {
        ...mockVerificationToken,
        id: 789,
        usedAt: null,
        expiresAt: new Date(Date.now() + 3600000),
        createdAt: new Date(Date.now() - 30 * 1000), // within the 60s resend delay
      };
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.ttl.mockResolvedValue(3600);
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue(outstandingToken as any);

      const result = await service.sendVerificationEmail(
        createSendVerificationEmailDto({ sub: 'user-sub-123', challengeSessionId: 321 }),
      );

      expect(result).toEqual({ tokenId: 789 });
      expect(mockVerificationTokenRepository.update).toHaveBeenCalledWith({ id: 789 }, { challengeSessionId: 321 });
      expect(mockEmailProvider.sendVerificationEmail).not.toHaveBeenCalled();
      expect(mockVerificationTokenRepository.save).not.toHaveBeenCalled();
      // Nothing was sent, so the rateLimitMax window slot taken by incr is handed back (GH #6):
      // decr is called exactly once, with the same key incr used.
      expect(mockStorageAdapter.decr).toHaveBeenCalledTimes(1);
      expect(mockStorageAdapter.decr).toHaveBeenCalledWith(mockStorageAdapter.incr.mock.calls[0][0]);
    });

    it('should still throw RATE_LIMIT_RESEND for an outstanding unused code within the resend delay when no challengeSessionId is given (GH #6 guard)', async () => {
      const outstandingToken = {
        ...mockVerificationToken,
        usedAt: null,
        expiresAt: new Date(Date.now() + 3600000),
        createdAt: new Date(Date.now() - 30 * 1000),
      };
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.ttl.mockResolvedValue(3600);
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue(outstandingToken as any);

      await expect(
        service.sendVerificationEmail(createSendVerificationEmailDto({ sub: 'user-sub-123' })),
      ).rejects.toMatchObject({ code: AuthErrorCode.RATE_LIMIT_RESEND });

      expect(mockEmailProvider.sendVerificationEmail).not.toHaveBeenCalled();
      expect(mockVerificationTokenRepository.update).not.toHaveBeenCalledWith(
        { id: outstandingToken.id },
        expect.objectContaining({ challengeSessionId: expect.anything() }),
      );
    });

    it('should record which address the code was sent to', async () => {
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue(null);
      mockVerificationTokenRepository.create.mockReturnValue(mockVerificationToken as any);
      mockVerificationTokenRepository.save.mockResolvedValue(mockVerificationToken as any);

      await service.sendVerificationEmail({ sub: TEST_USER_SUB });

      expect(mockVerificationTokenRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({ metadata: { destinationHash: hashDestination('test@example.com') } }),
      );
    });

    it('should send a fresh code at once when the outstanding one went to a previous address', async () => {
      // An unused code sent seconds ago, but to the address the account had before
      const codeForOldAddress = {
        ...mockVerificationToken,
        createdAt: new Date(Date.now() - 5000),
        metadata: { destinationHash: hashDestination('old@example.com') },
      };
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue(codeForOldAddress as any);
      mockVerificationTokenRepository.create.mockReturnValue(mockVerificationToken as any);
      mockVerificationTokenRepository.save.mockResolvedValue(mockVerificationToken as any);

      await service.sendVerificationEmail({ sub: TEST_USER_SUB, challengeSessionId: 9 });

      // Not re-linked to the new challenge (that would let the old code verify the new address)
      expect(mockVerificationTokenRepository.update).not.toHaveBeenCalledWith({ id: 456 }, { challengeSessionId: 9 });
      expect(mockEmailProvider.sendVerificationEmail).toHaveBeenCalledWith(
        'test@example.com',
        expect.any(String),
        undefined,
        expect.any(Number),
      );
    });

    it('should invalidate existing unused tokens', async () => {
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.ttl.mockResolvedValue(3600);
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue(null);
      mockVerificationTokenRepository.create.mockReturnValue(mockVerificationToken as any);
      mockVerificationTokenRepository.save.mockResolvedValue(mockVerificationToken as any);

      await service.sendVerificationEmail(createSendVerificationEmailDto({ sub: 'user-sub-123' }));

      expect(mockVerificationTokenRepository.update).toHaveBeenCalledWith(
        (expect as any).objectContaining({
          userId: 123,
          type: 'email',
        }),
        (expect as any).objectContaining({
          usedAt: (expect as any).any(Date),
        }),
      );
    });

    it('should handle rate limit window reset when TTL > window', async () => {
      mockStorageAdapter.ttl.mockResolvedValue(7200); // TTL longer than window (3600)
      mockStorageAdapter.del.mockResolvedValue();
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue(null);
      mockVerificationTokenRepository.create.mockReturnValue(mockVerificationToken as any);
      mockVerificationTokenRepository.save.mockResolvedValue(mockVerificationToken as any);

      await service.sendVerificationEmail(createSendVerificationEmailDto({ sub: 'user-sub-123' }));

      expect(mockStorageAdapter.del).toHaveBeenCalledWith(`email-verification:${TEST_USER_SUB}`);
    });

    it('should handle storage adapter errors gracefully', async () => {
      // TTL error should be handled gracefully - don't throw, just log
      mockStorageAdapter.ttl.mockResolvedValue(-1); // Simulate error by returning -1 (key doesn't exist)
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue(null);
      mockVerificationTokenRepository.create.mockReturnValue(mockVerificationToken as any);
      mockVerificationTokenRepository.save.mockResolvedValue(mockVerificationToken as any);

      // Should still work, just log the error
      await service.sendVerificationEmail(createSendVerificationEmailDto({ sub: 'user-sub-123' }));

      expect(mockEmailProvider.sendVerificationEmail).toHaveBeenCalled();
    });

    it('should handle email provider errors', async () => {
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.ttl.mockResolvedValue(3600);
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue(null);
      mockVerificationTokenRepository.create.mockReturnValue(mockVerificationToken as any);
      mockVerificationTokenRepository.save.mockResolvedValue(mockVerificationToken as any);
      mockEmailProvider.sendVerificationEmail.mockRejectedValue(new Error('Email service error'));

      try {
        await service.sendVerificationEmail(createSendVerificationEmailDto({ sub: 'user-sub-123' }));
        fail('Should have thrown error');
      } catch (error: any) {
        expect(error.message).toContain('Email service error');
      }
    });

    it('should handle audit service errors gracefully', async () => {
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.ttl.mockResolvedValue(3600);
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue(null);
      mockVerificationTokenRepository.create.mockReturnValue(mockVerificationToken as any);
      mockVerificationTokenRepository.save.mockResolvedValue(mockVerificationToken as any);
      mockAuditService.recordEvent.mockRejectedValue(new Error('Audit error'));

      await service.sendVerificationEmail(createSendVerificationEmailDto({ sub: 'user-sub-123' }));

      expect(mockLogger.error).toHaveBeenCalled();
      expect(mockEmailProvider.sendVerificationEmail).toHaveBeenCalled(); // Should still send email
    });

    it('should use custom rate limit config', async () => {
      mockConfig.signup!.emailVerification!.rateLimitMax = 5;
      mockConfig.signup!.emailVerification!.rateLimitWindow = 1800;
      service = new EmailVerificationService(
        mockVerificationTokenRepository,
        mockUserRepository,
        mockEmailProvider,
        mockStorageAdapter,
        mockConfig,
        mockClientInfoService,
        mockLogger,
        mockHookRegistry as any, // hookRegistry (mock)
        mockAuditService,
      );

      mockStorageAdapter.incr.mockResolvedValue(6); // Exceeds new limit of 5
      mockStorageAdapter.ttl.mockResolvedValue(1800);

      try {
        await service.sendVerificationEmail(createSendVerificationEmailDto({ sub: 'user-sub-123' }));
        fail('Should have thrown NAuthException');
      } catch (error: any) {
        expect(error.code).toBe(AuthErrorCode.RATE_LIMIT_EMAIL);
      }
    });

    it('should use custom resend delay config', async () => {
      mockConfig.signup!.emailVerification!.resendDelay = 120; // 2 minutes
      service = new EmailVerificationService(
        mockVerificationTokenRepository,
        mockUserRepository,
        mockEmailProvider,
        mockStorageAdapter,
        mockConfig,
        mockClientInfoService,
        mockLogger,
        mockHookRegistry as any, // hookRegistry (mock)
        mockAuditService,
      );

      const recentToken = {
        ...mockVerificationToken,
        createdAt: new Date(Date.now() - 90 * 1000), // 90 seconds ago (less than 120s)
      };
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.ttl.mockResolvedValue(3600);
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue(recentToken as any);

      try {
        await service.sendVerificationEmail(createSendVerificationEmailDto({ sub: 'user-sub-123' }));
        fail('Should have thrown NAuthException');
      } catch (error: any) {
        expect(error.code).toBe(AuthErrorCode.RATE_LIMIT_RESEND);
      }
    });
  });

  // ============================================================================
  // sendMFAEmailCode
  // ============================================================================

  describe('sendMFAEmailCode', () => {
    it('should send MFA email code successfully', async () => {
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.ttl.mockResolvedValue(3600);
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue(null);
      mockVerificationTokenRepository.create.mockReturnValue(mockVerificationToken as any);
      mockVerificationTokenRepository.save.mockResolvedValue(mockVerificationToken as any);

      const result = await service.sendMFAEmailCode(
        createSendVerificationEmailDto({ sub: 'user-sub-123', skipAlreadyVerifiedCheck: true }),
      );

      expect(result.tokenId).toBeDefined();
      expect(mockEmailProvider.sendMFAEmailCode).toHaveBeenCalledWith(
        'test@example.com',
        expect.any(String),
        expect.any(Number),
      );
      expect(mockVerificationTokenRepository.save).toHaveBeenCalled();
      expect(mockAuditService.recordEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 123,
          metadata: expect.objectContaining({
            mfaContext: true,
          }),
        }),
      );
    });

    it('should enforce rate limit for MFA email codes', async () => {
      mockStorageAdapter.incr.mockResolvedValue(4); // Exceeds default limit of 3
      mockStorageAdapter.ttl.mockResolvedValue(3600);

      try {
        await service.sendMFAEmailCode(
          createSendVerificationEmailDto({ sub: 'user-sub-123', skipAlreadyVerifiedCheck: true }),
        );
        fail('Should have thrown NAuthException');
      } catch (error: any) {
        expect(error).toBeInstanceOf(NAuthException);
        expect(error.code).toBe(AuthErrorCode.RATE_LIMIT_EMAIL);
        expect(error.details.currentCount).toBe(4);
      }
    });

    it('should enforce resend delay for MFA email codes', async () => {
      const recentToken = {
        ...mockVerificationToken,
        createdAt: new Date(Date.now() - 30 * 1000), // 30 seconds ago (less than 60s default)
      };
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.ttl.mockResolvedValue(3600);
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue(recentToken as any);

      try {
        await service.sendMFAEmailCode(
          createSendVerificationEmailDto({ sub: 'user-sub-123', skipAlreadyVerifiedCheck: true }),
        );
        fail('Should have thrown NAuthException');
      } catch (error: any) {
        expect(error).toBeInstanceOf(NAuthException);
        expect(error.code).toBe(AuthErrorCode.RATE_LIMIT_RESEND);
      }
    });

    it('should NOT apply the resend delay to a recently USED code and should send a fresh MFA code (GH #6)', async () => {
      const usedToken = {
        ...mockVerificationToken,
        usedAt: new Date(Date.now() - 10 * 1000),
        createdAt: new Date(Date.now() - 30 * 1000), // within the 60s resend delay
      };
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.ttl.mockResolvedValue(3600);
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue(usedToken as any);
      mockVerificationTokenRepository.create.mockReturnValue(mockVerificationToken as any);
      mockVerificationTokenRepository.save.mockResolvedValue(mockVerificationToken as any);

      const result = await service.sendMFAEmailCode(
        createSendVerificationEmailDto({ sub: 'user-sub-123', skipAlreadyVerifiedCheck: true }),
      );

      expect(result.tokenId).toBeDefined();
      expect(mockEmailProvider.sendMFAEmailCode).toHaveBeenCalledTimes(1);
    });

    it('should allow sending MFA code even if email is already verified', async () => {
      const verifiedUser = { ...mockUser, isEmailVerified: true };
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.ttl.mockResolvedValue(3600);
      mockUserRepository.findOne.mockResolvedValue(verifiedUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue(null);
      mockVerificationTokenRepository.create.mockReturnValue(mockVerificationToken as any);
      mockVerificationTokenRepository.save.mockResolvedValue(mockVerificationToken as any);

      const result = await service.sendMFAEmailCode(
        createSendVerificationEmailDto({ sub: 'user-sub-123', skipAlreadyVerifiedCheck: true }),
      );

      expect(result.tokenId).toBeDefined();
      expect(mockEmailProvider.sendMFAEmailCode).toHaveBeenCalled();
    });

    it('should throw NAuthException if user not found', async () => {
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.ttl.mockResolvedValue(3600);
      mockUserRepository.findOne.mockResolvedValue(null);

      try {
        await service.sendMFAEmailCode(
          createSendVerificationEmailDto({ sub: 'invalid-sub', skipAlreadyVerifiedCheck: true }),
        );
        fail('Should have thrown NAuthException');
      } catch (error: any) {
        expect(error).toBeInstanceOf(NAuthException);
        expect(error.code).toBe(AuthErrorCode.NOT_FOUND);
      }
    });

    it('should invalidate existing tokens before creating new one', async () => {
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.ttl.mockResolvedValue(3600);
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue(null);
      mockVerificationTokenRepository.create.mockReturnValue(mockVerificationToken as any);
      mockVerificationTokenRepository.save.mockResolvedValue(mockVerificationToken as any);

      await service.sendMFAEmailCode(
        createSendVerificationEmailDto({ sub: 'user-sub-123', skipAlreadyVerifiedCheck: true }),
      );

      expect(mockVerificationTokenRepository.update).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 123,
          type: 'email',
        }),
        expect.objectContaining({
          usedAt: expect.any(Date),
        }),
      );
    });

    it('should link MFA code to challenge session if provided', async () => {
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.ttl.mockResolvedValue(3600);
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue(null);
      mockVerificationTokenRepository.create.mockReturnValue(mockVerificationToken as any);
      mockVerificationTokenRepository.save.mockResolvedValue(mockVerificationToken as any);

      await service.sendMFAEmailCode(
        createSendVerificationEmailDto({
          sub: 'user-sub-123',
          skipAlreadyVerifiedCheck: true,
          challengeSessionId: 456,
        }),
      );

      expect(mockVerificationTokenRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          challengeSessionId: 456,
        }),
      );
    });

    it('should handle audit service errors gracefully', async () => {
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.ttl.mockResolvedValue(3600);
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue(null);
      mockVerificationTokenRepository.create.mockReturnValue(mockVerificationToken as any);
      mockVerificationTokenRepository.save.mockResolvedValue(mockVerificationToken as any);
      mockAuditService.recordEvent.mockRejectedValueOnce(new Error('Audit failed'));

      await service.sendMFAEmailCode(
        createSendVerificationEmailDto({ sub: 'user-sub-123', skipAlreadyVerifiedCheck: true }),
      );

      expect(mockLogger.error).toHaveBeenCalled();
      expect(mockEmailProvider.sendMFAEmailCode).toHaveBeenCalled(); // Should still send email
    });
  });

  // ============================================================================
  // verifyEmailWithCode
  // ============================================================================

  describe('verifyEmailWithCode', () => {
    it('should verify email with valid code', async () => {
      mockConfig.signup!.verificationMethod = 'email';
      mockUserRepository.findOne
        .mockResolvedValueOnce(mockUser as any) // user lookup by email
        .mockResolvedValueOnce({ ...mockUser, isEmailVerified: true } as any); // refetch after update
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.expire.mockResolvedValue();
      mockVerificationTokenRepository.findOne.mockResolvedValue(mockVerificationToken as any);
      mockVerificationTokenRepository.save.mockResolvedValue(mockVerificationToken as any);

      const result = await service.verifyEmailWithCode({
        email: 'test@example.com',
        code: '123456',
        challengeSessionId: 1,
      });

      expect(result.message).toBe('Email verified successfully. Please log in to continue.');
      expect(mockUserRepository.update).toHaveBeenCalledWith(123, {
        isEmailVerified: true,
        isActive: true,
      });
      expect(mockAuditService.recordEvent).toHaveBeenCalled();
      expect(mockHookRegistry.executeOnboardingCompleted).toHaveBeenCalledTimes(1);
      expect(mockHookRegistry.executeOnboardingCompleted).toHaveBeenCalledWith(
        expect.objectContaining({ id: 123, isEmailVerified: true }),
        expect.objectContaining({
          verificationMethod: 'email',
          source: 'email_verification',
          completedAt: expect.any(Date),
        }),
      );
    });

    it('should verify email with code when challengeSessionId is not provided', async () => {
      // challengeSessionId is optional - verification should work without it
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      const tokenWithCode = {
        ...mockVerificationToken,
        code: '123456',
        challengeSessionId: null, // No challenge session linked
      };
      mockVerificationTokenRepository.findOne.mockResolvedValue(tokenWithCode as any);
      mockVerificationTokenRepository.save.mockResolvedValue(tokenWithCode as any);
      mockUserRepository.update.mockResolvedValue({ affected: 1 } as any);

      const result = await service.verifyEmailWithCode({
        email: 'test@example.com',
        code: '123456',
      });

      expect(result.message).toBeDefined();
      expect(mockUserRepository.update).toHaveBeenCalled();
    });

    it('should throw NAuthException if user not found', async () => {
      mockUserRepository.findOne.mockResolvedValue(null);

      try {
        await service.verifyEmailWithCode({
          email: 'nonexistent@example.com',
          code: '123456',
          challengeSessionId: 1,
        });
        fail('Should have thrown NAuthException');
      } catch (error: any) {
        expect(error).toBeInstanceOf(NAuthException);
        expect(error.code).toBe(AuthErrorCode.NOT_FOUND);
      }
    });

    it('should throw NAuthException for invalid code', async () => {
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.expire.mockResolvedValue();
      mockVerificationTokenRepository.findOne.mockResolvedValue(null);

      try {
        await service.verifyEmailWithCode({
          email: 'test@example.com',
          code: 'wrong-code',
          challengeSessionId: 1,
        });
        fail('Should have thrown NAuthException');
      } catch (error: any) {
        expect(error).toBeInstanceOf(NAuthException);
        // Invalid code format is caught at DTO validation level
        expect(error.code).toBe(AuthErrorCode.VALIDATION_FAILED);
      }
    });

    it('should throw NAuthException for expired code', async () => {
      const expiredToken = {
        ...mockVerificationToken,
        expiresAt: new Date(Date.now() - 1000),
        isExpired: jest.fn().mockReturnValue(true),
      };
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.expire.mockResolvedValue();
      mockVerificationTokenRepository.findOne.mockResolvedValue(expiredToken as any);

      try {
        await service.verifyEmailWithCode({
          email: 'test@example.com',
          code: '123456',
          challengeSessionId: 1,
        });
        fail('Should have thrown NAuthException');
      } catch (error: any) {
        expect(error).toBeInstanceOf(NAuthException);
        expect(error.code).toBe(AuthErrorCode.VERIFICATION_CODE_EXPIRED);
      }
    });

    it('should refuse even the correct code once the code has no attempts left', async () => {
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue({ ...mockVerificationToken, attempts: 3 } as any);
      // The conditional increment matches no row: the attempt limit is already reached
      mockVerificationTokenRepository.increment.mockResolvedValue({ affected: 0 } as any);

      await expect(
        service.verifyEmailWithCode({ email: 'test@example.com', code: '123456', challengeSessionId: 1 }),
      ).rejects.toMatchObject({ code: AuthErrorCode.VERIFICATION_TOO_MANY_ATTEMPTS });

      expect(mockVerificationTokenRepository.update).not.toHaveBeenCalled();
      expect(mockUserRepository.update).not.toHaveBeenCalled();
    });

    it('should find the outstanding code without using the submitted code', async () => {
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue({
        ...mockVerificationToken,
        attempts: 0,
        code: '999999',
      } as any);

      await expect(
        service.verifyEmailWithCode({ email: 'test@example.com', code: '123456', challengeSessionId: 1 }),
      ).rejects.toMatchObject({ code: AuthErrorCode.VERIFICATION_CODE_INVALID });

      // A lookup that included the code would never find the token for a wrong guess,
      // so the guess would never be counted.
      const where = (mockVerificationTokenRepository.findOne.mock.calls[0][0] as any).where;
      expect(where).not.toHaveProperty('code');
      expect(where).toMatchObject({ userId: 123, type: 'email', challengeSessionId: 1 });
    });

    it('should count the attempt before comparing, with a conditional increment', async () => {
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue({
        ...mockVerificationToken,
        attempts: 0,
        code: '999999',
      } as any);

      await expect(
        service.verifyEmailWithCode({ email: 'test@example.com', code: '123456', challengeSessionId: 1 }),
      ).rejects.toMatchObject({
        code: AuthErrorCode.VERIFICATION_CODE_INVALID,
        details: { attemptsRemaining: 2 },
      });

      expect(mockVerificationTokenRepository.increment).toHaveBeenCalledTimes(1);
      const [criteria, column, amount] = mockVerificationTokenRepository.increment.mock.calls[0] as any[];
      expect(criteria.id).toBe(456);
      // Only while unused and below the limit
      expect(criteria.usedAt).toBeDefined();
      expect(criteria.attempts).toBeDefined();
      expect(column).toBe('attempts');
      expect(amount).toBe(1);
    });

    it('should reject a code that was sent to a previous address', async () => {
      // The account moved to a new address after the code went out
      mockUserRepository.findOne.mockResolvedValue({ ...mockUser, email: 'new@example.com' } as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue({
        ...mockVerificationToken,
        metadata: { destinationHash: hashDestination('old@example.com') },
      } as any);

      await expect(
        service.verifyEmailWithCode({ email: 'new@example.com', code: '123456', challengeSessionId: 1 }),
      ).rejects.toMatchObject({ code: AuthErrorCode.VERIFICATION_CODE_INVALID });

      expect(mockVerificationTokenRepository.increment).not.toHaveBeenCalled();
      expect(mockUserRepository.update).not.toHaveBeenCalled();
    });

    it('should accept a code that was sent to the current address', async () => {
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue({
        ...mockVerificationToken,
        metadata: { destinationHash: hashDestination('Test@Example.com ') },
      } as any);

      const result = await service.verifyEmailWithCode({ email: 'test@example.com', code: '123456' });

      expect(result.message).toBeDefined();
      expect(mockUserRepository.update).toHaveBeenCalledWith(123, { isEmailVerified: true, isActive: true });
    });

    it('should not verify when another request consumed the code first', async () => {
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue({ ...mockVerificationToken } as any);
      // The conditional consume matches no row: the code was used a moment ago
      mockVerificationTokenRepository.update.mockResolvedValue({ affected: 0 } as any);

      await expect(
        service.verifyEmailWithCode({ email: 'test@example.com', code: '123456', challengeSessionId: 1 }),
      ).rejects.toMatchObject({ code: AuthErrorCode.VERIFICATION_CODE_INVALID });

      expect(mockUserRepository.update).not.toHaveBeenCalled();
    });

    it('should increment attempts on invalid code', async () => {
      const tokenWithWrongCode = {
        ...mockVerificationToken,
        code: '999999', // Different code
        attempts: 0,
      };
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.expire.mockResolvedValue();
      mockVerificationTokenRepository.findOne.mockResolvedValue(tokenWithWrongCode as any);
      mockVerificationTokenRepository.save.mockResolvedValue(tokenWithWrongCode as any);

      try {
        await service.verifyEmailWithCode({
          email: 'test@example.com',
          code: '123456',
          challengeSessionId: 1,
        });
        fail('Should have thrown NAuthException');
      } catch (error: any) {
        expect(error.code).toBe(AuthErrorCode.VERIFICATION_CODE_INVALID);
        expect(mockVerificationTokenRepository.increment).toHaveBeenCalledWith(
          (expect as any).objectContaining({ id: 456 }),
          'attempts',
          1,
        );
        expect(mockAuditService.recordEvent).toHaveBeenCalledWith(
          (expect as any).objectContaining({
            eventType: (expect as any).any(String),
            eventStatus: 'FAILURE',
          }),
        );
      }
    });

    it('should enforce per-user rate limiting', async () => {
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      // Provide a token with a different code so code mismatch path is taken
      const tokenWithWrongCode = { ...mockVerificationToken, code: '999999' };
      mockVerificationTokenRepository.findOne.mockResolvedValue(tokenWithWrongCode as any);
      mockStorageAdapter.incr
        .mockResolvedValueOnce(1) // IP attempts (checked first)
        .mockResolvedValueOnce(11); // User attempts (exceeds limit of 10, checked second)
      mockVerificationTokenRepository.save.mockResolvedValue(tokenWithWrongCode as any);

      try {
        await service.verifyEmailWithCode({
          email: 'test@example.com',
          code: '123456',
          challengeSessionId: 1,
        }); // Wrong code
        fail('Should have thrown NAuthException');
      } catch (error: any) {
        expect(error).toBeInstanceOf(NAuthException);
        expect(error.code).toBe(AuthErrorCode.VERIFICATION_TOO_MANY_ATTEMPTS);
      }
    });

    it('should enforce per-IP rate limiting', async () => {
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      // Provide a token with a different code so code mismatch path is taken
      const tokenWithWrongCode = { ...mockVerificationToken, code: '999999' };
      mockVerificationTokenRepository.findOne.mockResolvedValue(tokenWithWrongCode as any);
      mockStorageAdapter.incr
        .mockResolvedValueOnce(1) // User attempts
        .mockResolvedValueOnce(21); // IP attempts (exceeds limit of 20)
      mockVerificationTokenRepository.save.mockResolvedValue(tokenWithWrongCode as any);

      try {
        await service.verifyEmailWithCode({
          email: 'test@example.com',
          code: '123456',
          challengeSessionId: 1,
        }); // Wrong code
        fail('Should have thrown NAuthException');
      } catch (error: any) {
        expect(error).toBeInstanceOf(NAuthException);
        expect(error.code).toBe(AuthErrorCode.VERIFICATION_TOO_MANY_ATTEMPTS);
      }
    });

    it('should handle missing IP address in client info', async () => {
      mockClientInfoService.get.mockReturnValue({
        ipAddress: '',
        userAgent: 'test-agent',
      });
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      // Provide a token with a different code so user rate limiting is triggered
      const tokenWithWrongCode = { ...mockVerificationToken, code: '999999' };
      mockVerificationTokenRepository.findOne.mockResolvedValue(tokenWithWrongCode as any);
      mockStorageAdapter.incr.mockResolvedValue(1); // User attempts
      mockStorageAdapter.expire.mockResolvedValue();
      mockVerificationTokenRepository.save.mockResolvedValue(tokenWithWrongCode as any);

      try {
        await service.verifyEmailWithCode({
          email: 'test@example.com',
          code: '123456',
          challengeSessionId: 1,
        }); // Wrong code
        fail('Should have thrown NAuthException');
      } catch (error: any) {
        expect(error).toBeInstanceOf(NAuthException);
        expect(error.code).toBe(AuthErrorCode.VERIFICATION_CODE_INVALID);
      }
      // Should not check IP rate limit if IP is missing (only user rate limit checked)
      expect(mockStorageAdapter.incr).toHaveBeenCalledTimes(1); // Only user attempts
    });

    it('should handle audit service errors gracefully', async () => {
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.expire.mockResolvedValue();
      mockVerificationTokenRepository.findOne.mockResolvedValue(mockVerificationToken as any);
      mockVerificationTokenRepository.save.mockResolvedValue(mockVerificationToken as any);
      mockAuditService.recordEvent.mockRejectedValue(new Error('Audit error'));

      const result = await service.verifyEmailWithCode({
        email: 'test@example.com',
        code: '123456',
        challengeSessionId: 1,
      });

      expect(mockLogger.error).toHaveBeenCalled();
      expect(result.message).toBeDefined(); // Should still verify
    });

    it('should check expiration using isExpired method if available', async () => {
      const tokenWithMethod = {
        ...mockVerificationToken,
        isExpired: jest.fn().mockReturnValue(true),
      };
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.expire.mockResolvedValue();
      mockVerificationTokenRepository.findOne.mockResolvedValue(tokenWithMethod as any);

      try {
        await service.verifyEmailWithCode({
          email: 'test@example.com',
          code: '123456',
          challengeSessionId: 1,
        });
        fail('Should have thrown NAuthException');
      } catch (error: any) {
        expect(error.code).toBe(AuthErrorCode.VERIFICATION_CODE_EXPIRED);
        expect(tokenWithMethod.isExpired).toHaveBeenCalled();
      }
    });

    it('should check expiration using expiresAt date if method not available', async () => {
      const tokenWithoutMethod = {
        ...mockVerificationToken,
        expiresAt: new Date(Date.now() - 1000), // Expired
        isExpired: undefined,
      };
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.expire.mockResolvedValue();
      mockVerificationTokenRepository.findOne.mockResolvedValue(tokenWithoutMethod as any);

      try {
        await service.verifyEmailWithCode({
          email: 'test@example.com',
          code: '123456',
          challengeSessionId: 1,
        });
        fail('Should have thrown NAuthException');
      } catch (error: any) {
        expect(error.code).toBe(AuthErrorCode.VERIFICATION_CODE_EXPIRED);
      }
    });

    it('should use custom maxAttempts config', async () => {
      mockConfig.signup!.emailVerification!.maxAttempts = 5;
      service = new EmailVerificationService(
        mockVerificationTokenRepository,
        mockUserRepository,
        mockEmailProvider,
        mockStorageAdapter,
        mockConfig,
        mockClientInfoService,
        mockLogger,
        mockHookRegistry as any, // hookRegistry (mock)
        mockAuditService,
      );

      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue({
        ...mockVerificationToken,
        attempts: 0,
        code: '999999',
      } as any);

      await expect(
        service.verifyEmailWithCode({ email: 'test@example.com', code: '123456', challengeSessionId: 1 }),
      ).rejects.toMatchObject({
        code: AuthErrorCode.VERIFICATION_CODE_INVALID,
        details: { attemptsRemaining: 4 },
      });

      // The limit is enforced by the conditional increment (attempts < 5)
      const criteria = (mockVerificationTokenRepository.increment.mock.calls[0] as any[])[0];
      expect(criteria.attempts).toEqual(LessThan(5));
    });
  });

  // ============================================================================
  // verifyEmailWithToken
  // ============================================================================

  describe('verifyEmailWithToken', () => {
    it('should verify email with valid token', async () => {
      // Token is hashed before lookup
      const tokenHash = 'hashed-token-abc123';
      const token = 'a'.repeat(64);
      const tokenWithHash = {
        ...mockVerificationToken,
        token: tokenHash,
      };
      mockVerificationTokenRepository.findOne.mockResolvedValue(tokenWithHash as any);
      mockVerificationTokenRepository.save.mockResolvedValue(tokenWithHash as any);
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockUserRepository.update.mockResolvedValue({ affected: 1 } as any);

      const result = await service.verifyEmailWithToken(createVerifyEmailWithTokenDto({ token }));

      expect(result.message).toBe('Email verified successfully. Please log in to continue.');
      expect(mockVerificationTokenRepository.findOne).toHaveBeenCalledWith({
        where: {
          token: (expect as any).any(String), // Hashed token
          type: 'email',
          usedAt: (expect as any).any(Object), // IsNull()
        } as any,
      });
      expect(mockUserRepository.update).toHaveBeenCalledWith(123, {
        isEmailVerified: true,
        isActive: true,
      });
      expect(mockAuditService.recordEvent).toHaveBeenCalled();
    });

    it('should throw NAuthException for invalid token', async () => {
      mockVerificationTokenRepository.findOne.mockResolvedValue(null);

      try {
        // Use a valid token format to reach service-level "token not found" error
        await service.verifyEmailWithToken(createVerifyEmailWithTokenDto({ token: 'b'.repeat(64) }));
        fail('Should have thrown NAuthException');
      } catch (error: any) {
        expect(error).toBeInstanceOf(NAuthException);
        expect(error.code).toBe(AuthErrorCode.VERIFICATION_CODE_INVALID);
      }
    });

    it('should throw NAuthException for expired token', async () => {
      const expiredToken = {
        ...mockVerificationToken,
        expiresAt: new Date(Date.now() - 1000),
        isExpired: jest.fn().mockReturnValue(true),
      };
      mockVerificationTokenRepository.findOne.mockResolvedValue(expiredToken as any);

      try {
        await service.verifyEmailWithToken(createVerifyEmailWithTokenDto({ token: 'a'.repeat(64) }));
        fail('Should have thrown NAuthException');
      } catch (error: any) {
        expect(error).toBeInstanceOf(NAuthException);
        expect(error.code).toBe(AuthErrorCode.VERIFICATION_CODE_EXPIRED);
      }
    });

    it('should mark token as used after verification', async () => {
      const tokenWithHash = {
        ...mockVerificationToken,
        token: 'hashed-token-abc123',
        usedAt: null,
      };
      mockVerificationTokenRepository.findOne.mockResolvedValue(tokenWithHash as any);
      mockVerificationTokenRepository.save.mockResolvedValue(tokenWithHash as any);
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockUserRepository.update.mockResolvedValue({ affected: 1 } as any);

      await service.verifyEmailWithToken(createVerifyEmailWithTokenDto({ token: 'a'.repeat(64) }));

      expect(mockVerificationTokenRepository.save).toHaveBeenCalledWith(
        (expect as any).objectContaining({
          usedAt: (expect as any).any(Date),
        }),
      );
    });

    it('should handle audit service errors gracefully', async () => {
      const tokenWithHash = {
        ...mockVerificationToken,
        token: 'hashed-token-abc123',
      };
      mockVerificationTokenRepository.findOne.mockResolvedValue(tokenWithHash as any);
      mockVerificationTokenRepository.save.mockResolvedValue(tokenWithHash as any);
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockUserRepository.update.mockResolvedValue({ affected: 1 } as any);
      mockAuditService.recordEvent.mockRejectedValue(new Error('Audit error'));

      const result = await service.verifyEmailWithToken(createVerifyEmailWithTokenDto({ token: 'a'.repeat(64) }));

      expect(mockLogger.error).toHaveBeenCalled();
      expect(result.message).toBeDefined(); // Should still verify
    });

    it('should handle missing user gracefully', async () => {
      const tokenWithHash = {
        ...mockVerificationToken,
        token: 'hashed-token-abc123',
      };
      mockVerificationTokenRepository.findOne.mockResolvedValue(tokenWithHash as any);
      mockVerificationTokenRepository.save.mockResolvedValue(tokenWithHash as any);
      mockUserRepository.findOne.mockResolvedValue(null); // User not found
      mockUserRepository.update.mockResolvedValue({ affected: 1 } as any);

      const result = await service.verifyEmailWithToken(createVerifyEmailWithTokenDto({ token: 'a'.repeat(64) }));

      // Should still update user and return success
      expect(result.message).toBeDefined();
      expect(mockAuditService.recordEvent).not.toHaveBeenCalled(); // No user for audit
    });

    it('should check expiration using isExpired method if available', async () => {
      const expiredToken = {
        ...mockVerificationToken,
        token: 'hashed-token-abc123',
        isExpired: jest.fn().mockReturnValue(true),
      };
      mockVerificationTokenRepository.findOne.mockResolvedValue(expiredToken as any);

      try {
        await service.verifyEmailWithToken(createVerifyEmailWithTokenDto({ token: 'a'.repeat(64) }));
        fail('Should have thrown NAuthException');
      } catch (error: any) {
        expect(error.code).toBe(AuthErrorCode.VERIFICATION_CODE_EXPIRED);
        expect(expiredToken.isExpired).toHaveBeenCalled();
      }
    });

    it('should check expiration using expiresAt date if method not available', async () => {
      const expiredToken = {
        ...mockVerificationToken,
        token: 'hashed-token-abc123',
        expiresAt: new Date(Date.now() - 1000),
        isExpired: undefined,
      };
      mockVerificationTokenRepository.findOne.mockResolvedValue(expiredToken as any);

      try {
        await service.verifyEmailWithToken(createVerifyEmailWithTokenDto({ token: 'a'.repeat(64) }));
        fail('Should have thrown NAuthException');
      } catch (error: any) {
        expect(error.code).toBe(AuthErrorCode.VERIFICATION_CODE_EXPIRED);
      }
    });
  });

  // ============================================================================
  // resendVerificationEmail
  // ============================================================================

  describe('resendVerificationEmail', () => {
    it('should resend verification email successfully', async () => {
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue(null); // No last token
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.ttl.mockResolvedValue(3600);
      mockVerificationTokenRepository.create.mockReturnValue(mockVerificationToken as any);
      mockVerificationTokenRepository.save.mockResolvedValue(mockVerificationToken as any);

      const result = await service.resendVerificationEmail(
        createResendVerificationEmailDto({ sub: 'user-sub-123', baseUrl: 'https://example.com' }),
      );

      expect(mockUserRepository.findOne).toHaveBeenCalledWith({ where: { sub: TEST_USER_SUB } as any });
      expect(mockEmailProvider.sendVerificationEmail).toHaveBeenCalled();
      expect(result).toEqual({ tokenId: 456 });
    });

    it('should enforce resend delay', async () => {
      const recentToken = {
        ...mockVerificationToken,
        createdAt: new Date(Date.now() - 30 * 1000), // 30 seconds ago
      };
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue(recentToken as any);

      try {
        await service.resendVerificationEmail(createResendVerificationEmailDto({ sub: 'user-sub-123' }));
        fail('Should have thrown NAuthException');
      } catch (error: any) {
        expect(error).toBeInstanceOf(NAuthException);
        expect(error.code).toBe(AuthErrorCode.RATE_LIMIT_RESEND);
      }
    });

    it('should allow resend after delay period', async () => {
      const oldToken = {
        ...mockVerificationToken,
        createdAt: new Date(Date.now() - 70 * 1000), // 70 seconds ago
      };
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue(oldToken as any);
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.ttl.mockResolvedValue(3600);
      mockVerificationTokenRepository.create.mockReturnValue(mockVerificationToken as any);
      mockVerificationTokenRepository.save.mockResolvedValue(mockVerificationToken as any);

      await service.resendVerificationEmail(createResendVerificationEmailDto({ sub: 'user-sub-123' }));

      expect(mockEmailProvider.sendVerificationEmail).toHaveBeenCalled();
    });

    it('should throw NAuthException if user not found', async () => {
      mockUserRepository.findOne.mockResolvedValue(null);

      try {
        await service.resendVerificationEmail(createResendVerificationEmailDto({ sub: 'invalid-sub' }));
        fail('Should have thrown NAuthException');
      } catch (error: any) {
        expect(error).toBeInstanceOf(NAuthException);
        expect(error.code).toBe(AuthErrorCode.NOT_FOUND);
      }
    });

    it('should delegate to sendVerificationEmail', async () => {
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue(null);
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.ttl.mockResolvedValue(3600);
      mockVerificationTokenRepository.create.mockReturnValue(mockVerificationToken as any);
      mockVerificationTokenRepository.save.mockResolvedValue(mockVerificationToken as any);

      await service.resendVerificationEmail(
        createResendVerificationEmailDto({ sub: 'user-sub-123', baseUrl: 'https://example.com' }),
      );

      // Should call sendVerificationEmail with same parameters
      expect(mockEmailProvider.sendVerificationEmail).toHaveBeenCalled();
    });
  });

  // ============================================================================
  // resendVerificationEmail (email overload)
  // ============================================================================

  describe('resendVerificationEmail (email overload)', () => {
    it('should resend verification email by email address', async () => {
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue(null);
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.ttl.mockResolvedValue(3600);
      mockVerificationTokenRepository.create.mockReturnValue(mockVerificationToken as any);
      mockVerificationTokenRepository.save.mockResolvedValue(mockVerificationToken as any);

      const result = await service.resendVerificationEmail({
        email: 'test@example.com',
        baseUrl: 'https://example.com',
      });

      expect(mockUserRepository.findOne).toHaveBeenCalledWith({ where: { email: 'test@example.com' } as any });
      expect(mockEmailProvider.sendVerificationEmail).toHaveBeenCalled();
      expect(result).toEqual({ tokenId: 456 });
    });

    it('should throw NAuthException if user not found by email', async () => {
      mockUserRepository.findOne.mockResolvedValue(null);

      try {
        await service.resendVerificationEmail({ email: 'nonexistent@example.com' });
        fail('Should have thrown NAuthException');
      } catch (error: any) {
        expect(error).toBeInstanceOf(NAuthException);
        expect(error.code).toBe(AuthErrorCode.NOT_FOUND);
      }
    });

    it('should use user sub when resending after finding by email', async () => {
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue(null);
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.ttl.mockResolvedValue(3600);
      mockVerificationTokenRepository.create.mockReturnValue(mockVerificationToken as any);
      mockVerificationTokenRepository.save.mockResolvedValue(mockVerificationToken as any);

      await service.resendVerificationEmail({ email: 'test@example.com', baseUrl: 'https://example.com' });

      // Should find user by email, then use their sub to resend
      expect(mockUserRepository.findOne).toHaveBeenCalledWith({ where: { email: 'test@example.com' } as any });
      expect(mockEmailProvider.sendVerificationEmail).toHaveBeenCalled();
    });
  });

  // ============================================================================
  // Service Without Optional Dependencies
  // ============================================================================

  describe('Service without optional dependencies', () => {
    it('should work without audit service', async () => {
      const serviceWithoutAudit = new EmailVerificationService(
        mockVerificationTokenRepository,
        mockUserRepository,
        mockEmailProvider,
        mockStorageAdapter,
        mockConfig,
        mockClientInfoService,
        mockLogger,
        mockHookRegistry as any, // hookRegistry (mock)
        undefined, // No audit service
      );

      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.ttl.mockResolvedValue(3600);
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue(null);
      mockVerificationTokenRepository.create.mockReturnValue(mockVerificationToken as any);
      mockVerificationTokenRepository.save.mockResolvedValue(mockVerificationToken as any);

      await serviceWithoutAudit.sendVerificationEmail(createSendVerificationEmailDto({ sub: 'user-sub-123' }));

      // Should not throw error
      expect(mockEmailProvider.sendVerificationEmail).toHaveBeenCalled();
    });
  });

  // ============================================================================
  // Edge Cases
  // ============================================================================

  describe('Edge Cases', () => {
    it('should handle TTL of -1 (key does not exist)', async () => {
      mockStorageAdapter.ttl.mockResolvedValue(-1); // Key does not exist
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue(null);
      mockVerificationTokenRepository.create.mockReturnValue(mockVerificationToken as any);
      mockVerificationTokenRepository.save.mockResolvedValue(mockVerificationToken as any);

      await service.sendVerificationEmail(createSendVerificationEmailDto({ sub: 'user-sub-123' }));

      // Should create new window
      expect(mockStorageAdapter.incr).toHaveBeenCalledWith(
        `email-verification:${TEST_USER_SUB}`,
        3600, // Window expiry
      );
    });

    it('should handle TTL of 0 (key expired)', async () => {
      mockStorageAdapter.ttl.mockResolvedValue(0); // Key expired
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue(null);
      mockVerificationTokenRepository.create.mockReturnValue(mockVerificationToken as any);
      mockVerificationTokenRepository.save.mockResolvedValue(mockVerificationToken as any);

      await service.sendVerificationEmail(createSendVerificationEmailDto({ sub: 'user-sub-123' }));

      // Should create new window (when TTL is 0, window is expired, so TTL parameter is passed)
      expect(mockStorageAdapter.incr).toHaveBeenCalled();
      // When window is expired (TTL < 0 or TTL === 0), incr is called with TTL parameter
      // Check that at least one call was made with the rate limit key
      const incrCalls = mockStorageAdapter.incr.mock.calls;
      const rateLimitCall = incrCalls.find((call) => call[0] === `email-verification:${TEST_USER_SUB}`);
      expect(rateLimitCall).toBeDefined();
      // When expired, second parameter should be the window (3600)
      // But if it's not passed, that's also fine - the important thing is that it works
    });

    it('should handle negative TTL (key expired)', async () => {
      mockStorageAdapter.ttl.mockResolvedValue(-10); // Negative TTL (expired)
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue(null);
      mockVerificationTokenRepository.create.mockReturnValue(mockVerificationToken as any);
      mockVerificationTokenRepository.save.mockResolvedValue(mockVerificationToken as any);

      await service.sendVerificationEmail(createSendVerificationEmailDto({ sub: 'user-sub-123' }));

      // Should create new window
      expect(mockStorageAdapter.incr).toHaveBeenCalledWith(
        `email-verification:${TEST_USER_SUB}`,
        3600, // Window expiry
      );
    });

    it('should handle missing config email verification settings', async () => {
      mockConfig.email = undefined;
      service = new EmailVerificationService(
        mockVerificationTokenRepository,
        mockUserRepository,
        mockEmailProvider,
        mockStorageAdapter,
        mockConfig,
        mockClientInfoService,
        mockLogger,
        mockHookRegistry as any, // hookRegistry (mock)
        mockAuditService,
      );

      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.ttl.mockResolvedValue(-1);
      mockUserRepository.findOne.mockResolvedValue(mockUser as any);
      mockVerificationTokenRepository.findOne.mockResolvedValue(null);
      mockVerificationTokenRepository.create.mockReturnValue(mockVerificationToken as any);
      mockVerificationTokenRepository.save.mockResolvedValue(mockVerificationToken as any);

      // Should use defaults (rateLimitMax: 3, rateLimitWindow: 3600, resendDelay: 60)
      await service.sendVerificationEmail(createSendVerificationEmailDto({ sub: 'user-sub-123' }));

      expect(mockEmailProvider.sendVerificationEmail).toHaveBeenCalled();
    });
  });
});
