import { Repository, IsNull, LessThan } from 'typeorm';
import { PasswordResetService } from './password-reset.service';
import { BaseVerificationToken } from '../entities';
import { EmailProvider, SMSProvider } from '../interfaces/provider.interface';
import { StorageAdapter } from '../interfaces/storage-adapter.interface';
import { NAuthConfig } from '../interfaces/config.interface';
import { ClientInfoService } from './client-info.service';
import { NAuthLogger } from '../utils/nauth-logger';
import { InternalAuthAuditService as AuthAuditService } from './auth-audit.service';
import { IUser } from '../interfaces/entities.interface';
import { NAuthException } from '../exceptions/nauth.exception';
import { AuthErrorCode } from '../enums/error-codes.enum';

describe('PasswordResetService', () => {
  let service: PasswordResetService;
  let mockVerificationTokenRepo: jest.Mocked<Repository<BaseVerificationToken>>;
  let mockEmailProvider: jest.Mocked<EmailProvider>;
  let mockSmsProvider: jest.Mocked<SMSProvider>;
  let mockStorageAdapter: jest.Mocked<StorageAdapter>;
  let mockClientInfoService: jest.Mocked<ClientInfoService>;
  let mockLogger: jest.Mocked<NAuthLogger>;
  let mockAuditService: jest.Mocked<AuthAuditService>;
  let mockConfig: NAuthConfig;

  const mockUser: IUser = {
    id: 1,
    sub: 'user-123',
    email: 'test@example.com',
    username: 'testuser',
    phone: '+1234567890',
    firstName: null,
    lastName: null,
    passwordHash: 'hash',
    passwordChangedAt: null,
    passwordHistory: [],
    isEmailVerified: true,
    isPhoneVerified: true,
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

  beforeEach(() => {
    mockVerificationTokenRepo = {
      create: jest.fn(),
      save: jest.fn(),
      // Consuming a code is a conditional update; one row affected means it was still unused
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      // Counting an attempt is a conditional increment; one row affected means an attempt was left
      increment: jest.fn().mockResolvedValue({ affected: 1 }),
      decrement: jest.fn().mockResolvedValue({ affected: 1 }),
      findOne: jest.fn(),
    } as any;

    mockEmailProvider = {
      sendVerificationEmail: jest.fn().mockResolvedValue(undefined),
      sendMFAEmailCode: jest.fn().mockResolvedValue(undefined),
      sendPasswordResetEmail: jest.fn().mockResolvedValue(undefined),
      sendWelcomeEmail: jest.fn().mockResolvedValue(undefined),
      sendAdminPasswordResetEmail: jest.fn().mockResolvedValue(undefined),
      sendPasswordChangedEmail: jest.fn().mockResolvedValue(undefined),
      sendMFADeviceRemovedEmail: jest.fn().mockResolvedValue(undefined),
      sendAdaptiveMFARiskAlertEmail: jest.fn().mockResolvedValue(undefined),
      sendAccountDisabledEmail: jest.fn().mockResolvedValue(undefined),
      sendAccountEnabledEmail: jest.fn().mockResolvedValue(undefined),
      sendEmailChangedAlertEmail: jest.fn().mockResolvedValue(undefined),
      sendEmailChangedConfirmationEmail: jest.fn().mockResolvedValue(undefined),
      sendSessionsRevokedEmail: jest.fn().mockResolvedValue(undefined),
      sendMFAFirstEnabledEmail: jest.fn().mockResolvedValue(undefined),
    };

    mockSmsProvider = {
      sendOTP: jest.fn().mockResolvedValue(undefined),
    };

    mockStorageAdapter = {
      initialize: jest.fn(),
      isHealthy: jest.fn(),
      get: jest.fn(),
      set: jest.fn(),
      del: jest.fn(),
      exists: jest.fn(),
      incr: jest.fn(),
      decr: jest.fn(),
      expire: jest.fn(),
      ttl: jest.fn(),
      hget: jest.fn(),
      hset: jest.fn(),
      hgetall: jest.fn(),
      hdel: jest.fn(),
      lpush: jest.fn(),
      lrange: jest.fn(),
      llen: jest.fn(),
      keys: jest.fn(),
      scan: jest.fn(),
      cleanup: jest.fn(),
      disconnect: jest.fn(),
    };

    mockClientInfoService = {
      get: jest.fn().mockReturnValue({ ipAddress: '1.2.3.4', userAgent: 'test-agent' }),
    } as any;

    mockLogger = {
      log: jest.fn(),
      debug: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      verbose: jest.fn(),
    } as any;

    mockAuditService = {
      recordEvent: jest.fn().mockResolvedValue(null),
    } as any;

    mockConfig = {
      jwt: {
        accessToken: { secret: 'test-secret', expiresIn: '15m' },
        refreshToken: { secret: 'test-refresh-secret', expiresIn: '7d' },
      },
      password: {
        passwordReset: {
          codeLength: 6,
          expiresIn: 900,
          rateLimitMax: 3,
          rateLimitWindow: 3600,
          maxAttempts: 3,
        },
      },
    };

    service = new PasswordResetService(
      mockVerificationTokenRepo,
      mockEmailProvider,
      mockStorageAdapter,
      mockConfig,
      mockClientInfoService,
      mockLogger,
      mockAuditService,
      mockSmsProvider,
    );
  });

  describe('requestReset()', () => {
    it('should rate limit when exceeding max requests', async () => {
      mockStorageAdapter.incr.mockResolvedValue(4);
      mockStorageAdapter.ttl.mockResolvedValue(120);

      await expect(service.requestReset(mockUser, 'email')).rejects.toMatchObject({
        code: AuthErrorCode.RATE_LIMIT_PASSWORD_RESET,
      });
    });

    it('should invalidate existing unused tokens and send email code', async () => {
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.ttl.mockResolvedValue(3600);

      const created = { id: 123 } as any;
      mockVerificationTokenRepo.create.mockReturnValue(created);
      mockVerificationTokenRepo.save.mockResolvedValue({ id: 123 } as unknown as BaseVerificationToken);

      const result = await service.requestReset(mockUser, 'email');

      expect(mockVerificationTokenRepo.update).toHaveBeenCalledWith(
        { userId: mockUser.id, type: 'password_reset', usedAt: IsNull() },
        { usedAt: expect.any(Date) },
      );
      expect(mockEmailProvider.sendPasswordResetEmail).toHaveBeenCalledWith(
        mockUser.email,
        expect.any(String), // token
        expect.any(String), // code
        undefined, // link (not provided)
        expect.any(Number), // expiryMinutes
      );
      expect(result.deliveryMedium).toBe('email');
      expect(result.destination).toContain('@');
    });

    it('should send SMS code when delivery is sms', async () => {
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.ttl.mockResolvedValue(3600);

      const created = { id: 1 } as any;
      mockVerificationTokenRepo.create.mockReturnValue(created);
      mockVerificationTokenRepo.save.mockResolvedValue({ id: 1 } as unknown as BaseVerificationToken);

      const result = await service.requestReset(mockUser, 'sms');

      expect(mockSmsProvider.sendOTP).toHaveBeenCalledWith(
        mockUser.phone!,
        expect.any(String),
        'passwordReset',
        expect.any(Object),
      );
      expect(result.deliveryMedium).toBe('sms');
    });

    it('should append code with & when baseUrl has query params', async () => {
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.ttl.mockResolvedValue(3600);

      const created = { id: 1 } as any;
      mockVerificationTokenRepo.create.mockReturnValue(created);
      mockVerificationTokenRepo.save.mockResolvedValue({ id: 1 } as unknown as BaseVerificationToken);

      const baseUrl = 'https://app.example.com/reset?from=admin';
      await service.requestReset(mockUser, 'email', { baseUrl });

      const link = mockEmailProvider.sendPasswordResetEmail.mock.calls[0][3] as string;
      expect(link).toContain('from=admin&code=');
    });

    it('should preserve hash fragments when building reset link', async () => {
      mockStorageAdapter.incr.mockResolvedValue(1);
      mockStorageAdapter.ttl.mockResolvedValue(3600);

      const created = { id: 1 } as any;
      mockVerificationTokenRepo.create.mockReturnValue(created);
      mockVerificationTokenRepo.save.mockResolvedValue({ id: 1 } as unknown as BaseVerificationToken);

      const baseUrl = 'https://app.example.com/reset?from=admin#section';
      await service.requestReset(mockUser, 'email', { baseUrl });

      const link = mockEmailProvider.sendPasswordResetEmail.mock.calls[0][3] as string;
      expect(link).toContain('from=admin&code=');
      expect(link.endsWith('#section')).toBe(true);
    });
  });

  describe('requestAdminReset()', () => {
    it('should append code with & when admin baseUrl has query params', async () => {
      const created = { id: 1 } as any;
      mockVerificationTokenRepo.create.mockReturnValue(created);
      mockVerificationTokenRepo.save.mockResolvedValue({ id: 1 } as unknown as BaseVerificationToken);

      const baseUrl = 'https://admin.example.com/reset?source=console';
      await service.requestAdminReset(mockUser, 'email', { expiresIn: 3600, baseUrl });

      const link = mockEmailProvider.sendAdminPasswordResetEmail.mock.calls[0][2] as string;
      expect(link).toContain('source=console&code=');
    });

    it('should always include the user email in the reset link', async () => {
      // Unlike the self-service flow, the admin already knows the target address (it's
      // right there on `user`), so the link includes it unconditionally to let the
      // consumer app prepopulate the identifier field on its reset-password page.
      const created = { id: 1 } as any;
      mockVerificationTokenRepo.create.mockReturnValue(created);
      mockVerificationTokenRepo.save.mockResolvedValue({ id: 1 } as unknown as BaseVerificationToken);

      const baseUrl = 'https://admin.example.com/reset';
      await service.requestAdminReset(mockUser, 'email', { expiresIn: 3600, baseUrl });

      const link = mockEmailProvider.sendAdminPasswordResetEmail.mock.calls[0][2] as string;
      expect(link).toContain(`email=${encodeURIComponent(mockUser.email as string)}`);
    });
  });

  describe('consumeValidCode()', () => {
    it('should throw PASSWORD_RESET_CODE_INVALID when no token', async () => {
      mockVerificationTokenRepo.findOne.mockResolvedValue(null);

      await expect(service.consumeValidCode(mockUser, '123456')).rejects.toMatchObject({
        code: AuthErrorCode.PASSWORD_RESET_CODE_INVALID,
      });
    });

    it('should throw PASSWORD_RESET_CODE_EXPIRED when token expired', async () => {
      const tokenEntity = {
        id: 1,
        userId: mockUser.id,
        type: 'password_reset',
        usedAt: null,
        code: '123456',
        attempts: 0,
        expiresAt: new Date(Date.now() - 1000),
      } as any;
      mockVerificationTokenRepo.findOne.mockResolvedValue(tokenEntity);

      await expect(service.consumeValidCode(mockUser, '123456')).rejects.toMatchObject({
        code: AuthErrorCode.PASSWORD_RESET_CODE_EXPIRED,
      });
    });

    const activeToken = (overrides: Record<string, unknown> = {}): any => ({
      id: 1,
      userId: mockUser.id,
      type: 'password_reset',
      usedAt: null,
      code: '123456',
      attempts: 0,
      expiresAt: new Date(Date.now() + 60_000),
      ...overrides,
    });

    it('should count a wrong code with a conditional increment and throw PASSWORD_RESET_CODE_INVALID', async () => {
      mockVerificationTokenRepo.findOne.mockResolvedValue(activeToken({ code: '999999', attempts: 1 }));

      await expect(service.consumeValidCode(mockUser, '123456')).rejects.toMatchObject({
        code: AuthErrorCode.PASSWORD_RESET_CODE_INVALID,
      });

      // attempts = attempts + 1 in the database, only while unused and below the limit.
      // Writing `attempts + 1` from a value read earlier lost updates under concurrency.
      const [criteria, column, amount] = (mockVerificationTokenRepo.increment as jest.Mock).mock.calls[0];
      expect(criteria.id).toBe(1);
      expect(criteria.attempts).toEqual(LessThan(3));
      expect(criteria.usedAt).toEqual(IsNull());
      expect(column).toBe('attempts');
      expect(amount).toBe(1);
      // The attempt stays counted, and the code is not consumed
      expect(mockVerificationTokenRepo.decrement).not.toHaveBeenCalled();
      expect(mockVerificationTokenRepo.update).not.toHaveBeenCalled();
    });

    it('should refuse even the correct code when no attempt is left', async () => {
      mockVerificationTokenRepo.findOne.mockResolvedValue(activeToken({ attempts: 3 }));
      // The conditional increment matches no row: three guesses are already counted or in flight
      (mockVerificationTokenRepo.increment as jest.Mock).mockResolvedValue({ affected: 0 });

      await expect(service.consumeValidCode(mockUser, '123456')).rejects.toMatchObject({
        code: AuthErrorCode.PASSWORD_RESET_MAX_ATTEMPTS,
      });
      expect(mockVerificationTokenRepo.update).not.toHaveBeenCalled();
    });

    it('should mark token used when code matches', async () => {
      mockVerificationTokenRepo.findOne.mockResolvedValue(activeToken());

      await service.consumeValidCode(mockUser, '123456');

      expect(mockVerificationTokenRepo.update).toHaveBeenCalledWith(
        { id: 1, usedAt: IsNull() },
        { usedAt: expect.any(Date) },
      );
    });

    it('should throw when another request consumed the code first', async () => {
      mockVerificationTokenRepo.findOne.mockResolvedValue(activeToken());
      (mockVerificationTokenRepo.update as jest.Mock).mockResolvedValue({ affected: 0 });

      await expect(service.consumeValidCode(mockUser, '123456')).rejects.toMatchObject({
        code: AuthErrorCode.PASSWORD_RESET_CODE_INVALID,
      });
    });
  });

  describe('hasConsumedCode()', () => {
    it('reads the used code under a shared lock, so it waits for a deletion in progress', async () => {
      mockVerificationTokenRepo.findOne.mockResolvedValue({ id: 5 } as any);

      expect(await service.hasConsumedCode(mockUser)).toBe(true);
      expect(mockVerificationTokenRepo.findOne).toHaveBeenCalledWith({
        where: { userId: mockUser.id, type: 'password_reset', usedAt: (expect as any).anything() },
        select: { id: true },
        loadEagerRelations: false,
        lock: { mode: 'pessimistic_read' },
      });
    });

    it('is false once the account has no used code left, as after an account claim', async () => {
      mockVerificationTokenRepo.findOne.mockResolvedValue(null);

      expect(await service.hasConsumedCode(mockUser)).toBe(false);
    });

    it('looks in the repository of the transaction it is given', async () => {
      const inTransaction = { findOne: jest.fn().mockResolvedValue({ id: 5 }) };

      await service.hasConsumedCode(mockUser, 'password_reset', (() => inTransaction) as any);

      expect(inTransaction.findOne).toHaveBeenCalledTimes(1);
      expect(mockVerificationTokenRepo.findOne).not.toHaveBeenCalled();
    });
  });

  describe('verifyValidCode()', () => {
    it('should not use up an attempt or consume the code when the code is correct', async () => {
      mockVerificationTokenRepo.findOne.mockResolvedValue({
        id: 1,
        userId: mockUser.id,
        type: 'password_reset',
        usedAt: null,
        code: '123456',
        attempts: 0,
        expiresAt: new Date(Date.now() + 60_000),
      } as any);

      await service.verifyValidCode(mockUser, '123456');

      // Counted first, then handed back
      expect(mockVerificationTokenRepo.increment).toHaveBeenCalledTimes(1);
      expect(mockVerificationTokenRepo.decrement).toHaveBeenCalledWith({ id: 1, usedAt: IsNull() }, 'attempts', 1);
      expect(mockVerificationTokenRepo.update).not.toHaveBeenCalled();
    });
  });
});
