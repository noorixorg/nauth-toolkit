/**
 * Email MFA Provider Service Unit Tests
 */

import 'reflect-metadata';
import { Repository } from 'typeorm';
import { EmailMFAProviderService } from './email-mfa-provider.service';
import {
  BaseMFADevice,
  BaseUser,
  NAuthConfig,
  NAuthLogger,
  MFAMethod,
  ClientInfoService,
  EmailVerificationService,
  NAuthException,
  AuthErrorCode,
  IUser,
} from '@nauth-toolkit/core';
import { ChallengeService, AuthAuditService } from '@nauth-toolkit/core/internal';
import { ContextStorage } from '@nauth-toolkit/core';

describe('EmailMFAProviderService', () => {
  let service: EmailMFAProviderService;
  let mockConfig: NAuthConfig;
  let mockLogger: jest.Mocked<NAuthLogger>;
  let mockMfaDeviceRepository: jest.Mocked<Repository<BaseMFADevice>>;
  let mockUserRepository: jest.Mocked<Repository<BaseUser>>;
  let mockEmailVerificationService: jest.Mocked<EmailVerificationService>;
  let mockChallengeService: jest.Mocked<ChallengeService>;
  let mockAuditService: jest.Mocked<AuthAuditService>;
  let mockClientInfoService: jest.Mocked<ClientInfoService>;
  let mockUser: IUser;

  beforeEach(() => {
    mockConfig = {
      jwt: {
        accessToken: { secret: 'test', expiresIn: 3600 },
        refreshToken: { secret: 'test', expiresIn: 86400 },
      },
      mfa: {
        enabled: true,
        allowedMethods: ['email'],
      },
    } as NAuthConfig;

    mockLogger = {
      log: jest.fn(),
      debug: jest.fn(),
      error: jest.fn(),
      warn: jest.fn(),
    } as any;

    mockMfaDeviceRepository = {
      create: jest.fn(),
      save: jest.fn(),
      findOne: jest.fn(),
      update: jest.fn(),
    } as any;

    mockUserRepository = {
      findOne: jest.fn(),
      save: jest.fn(),
      // MFA flags are written with a targeted update, not a save of the whole entity
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    } as any;

    mockEmailVerificationService = {
      sendVerificationEmail: jest.fn().mockResolvedValue(undefined),
      sendMFAEmailCode: jest.fn().mockResolvedValue(undefined),
      verifyEmailWithCode: jest.fn().mockResolvedValue(undefined),
    } as any;

    mockChallengeService = {} as any;
    mockAuditService = {} as any;
    mockClientInfoService = {} as any;

    mockUser = {
      id: 1,
      sub: 'user-123',
      email: 'user@example.com',
      mfaEnabled: false,
      isEmailVerified: false,
    } as IUser;

    service = new EmailMFAProviderService(
      mockMfaDeviceRepository,
      mockUserRepository,
      mockConfig,
      mockLogger,
      {},
      mockEmailVerificationService,
      mockChallengeService,
      mockAuditService,
      mockClientInfoService,
    );
  });

  describe('methodName', () => {
    it('should have correct method name', () => {
      expect(service.methodName).toBe(MFAMethod.EMAIL);
    });
  });

  describe('isMethodAllowed', () => {
    it('should return true when Email is enabled', () => {
      expect(service.isMethodAllowed()).toBe(true);
    });

    it('should return false when Email is not in allowedMethods', () => {
      mockConfig.mfa = { ...mockConfig.mfa!, allowedMethods: [] };
      expect(service.isMethodAllowed()).toBe(false);
    });
  });

  describe('setup', () => {
    it('should throw when Email MFA is not enabled', async () => {
      mockConfig.mfa!.allowedMethods = [];
      await ContextStorage.run(async () => {
        ContextStorage.set('CURRENT_USER', mockUser);
        await expect(service.setup()).rejects.toThrow(NAuthException);
        try {
          await service.setup();
        } catch (e) {
          expect((e as NAuthException).code).toBe(AuthErrorCode.VALIDATION_FAILED);
        }
      });
    });

    it('should throw when email is not provided', async () => {
      const userWithoutEmail = { ...mockUser, email: undefined };
      await ContextStorage.run(async () => {
        ContextStorage.set('CURRENT_USER', userWithoutEmail);
        await expect(service.setup()).rejects.toThrow(NAuthException);
      });
    });

    it('should NOT auto-complete when email is already verified: sends an MFA code with skipAlreadyVerifiedCheck and returns maskedEmail', async () => {
      const verifiedUser = { ...mockUser, isEmailVerified: true };
      (service as any).getCurrentUserOrThrow = jest.fn().mockReturnValue(verifiedUser);
      (service as any).maskEmail = jest.fn().mockReturnValue('u***r@example.com');
      const verifySetupSpy = jest.spyOn(service, 'verifySetup');

      await ContextStorage.run(async () => {
        ContextStorage.set('CURRENT_USER', verifiedUser);
        const result = await service.setup({ email: 'user@example.com' });

        expect(mockEmailVerificationService.sendMFAEmailCode).toHaveBeenCalledTimes(1);
        expect(mockEmailVerificationService.sendMFAEmailCode).toHaveBeenCalledWith(
          expect.objectContaining({ sub: 'user-123', skipAlreadyVerifiedCheck: true }),
        );
        // Regression guard: setup must NOT use the signup verification path, which sends the
        // "verify your email" template with a clickable ?code= link that would consume the token.
        expect(mockEmailVerificationService.sendVerificationEmail).not.toHaveBeenCalled();
        expect(result).toEqual({ maskedEmail: 'u***r@example.com' });
        expect(result).not.toHaveProperty('autoCompleted');
        expect(result).not.toHaveProperty('deviceId');
        expect(verifySetupSpy).not.toHaveBeenCalled();
      });
    });

    it('should forward challengeSessionId to sendMFAEmailCode', async () => {
      (service as any).getCurrentUserOrThrow = jest.fn().mockReturnValue(mockUser);
      (service as any).maskEmail = jest.fn().mockReturnValue('u***r@example.com');

      await ContextStorage.run(async () => {
        ContextStorage.set('CURRENT_USER', mockUser);
        await service.setup({ email: 'user@example.com', challengeSessionId: 42 });
        expect(mockEmailVerificationService.sendMFAEmailCode).toHaveBeenCalledWith(
          expect.objectContaining({ challengeSessionId: 42, skipAlreadyVerifiedCheck: true }),
        );
      });
    });

    it('should send an MFA code email when email is not verified', async () => {
      (service as any).getCurrentUserOrThrow = jest.fn().mockReturnValue(mockUser);
      (service as any).maskEmail = jest.fn().mockReturnValue('u***r@example.com');

      await ContextStorage.run(async () => {
        ContextStorage.set('CURRENT_USER', mockUser);
        const result = await service.setup({ email: 'user@example.com' });
        expect(mockEmailVerificationService.sendMFAEmailCode).toHaveBeenCalled();
        expect(mockEmailVerificationService.sendVerificationEmail).not.toHaveBeenCalled();
        expect(result).toEqual({ maskedEmail: 'u***r@example.com' });
      });
    });

    it('should throw when emailVerificationService is not available', async () => {
      const serviceWithoutEmailVerification = new EmailMFAProviderService(
        mockMfaDeviceRepository,
        mockUserRepository,
        mockConfig,
        mockLogger,
        {},
        undefined,
        mockChallengeService,
        mockAuditService,
        mockClientInfoService,
      );
      (serviceWithoutEmailVerification as any).getCurrentUserOrThrow = jest.fn().mockReturnValue(mockUser);

      await ContextStorage.run(async () => {
        ContextStorage.set('CURRENT_USER', mockUser);
        await expect(serviceWithoutEmailVerification.setup({ email: 'user@example.com' })).rejects.toThrow(
          NAuthException,
        );
      });
    });
  });

  describe('verifySetup', () => {
    it('should throw when email is not provided', async () => {
      const userWithoutEmail = { ...mockUser, email: undefined };
      (service as any).getCurrentUserOrThrow = jest.fn().mockReturnValue(userWithoutEmail);

      await ContextStorage.run(async () => {
        ContextStorage.set('CURRENT_USER', userWithoutEmail);
        await expect(service.verifySetup({ code: '123456' })).rejects.toThrow(NAuthException);
      });
    });

    it('should verify email code when email is not verified', async () => {
      (service as any).getCurrentUserOrThrow = jest.fn().mockReturnValue(mockUser);
      const mockDevice = { id: 123 } as BaseMFADevice;
      (service as any).createDevice = jest.fn().mockResolvedValue(mockDevice);
      (service as any).enableMFAForUser = jest.fn().mockResolvedValue(undefined);

      await ContextStorage.run(async () => {
        ContextStorage.set('CURRENT_USER', mockUser);
        const result = await service.verifySetup({ email: 'user@example.com', code: '123456' });
        expect(mockEmailVerificationService.verifyEmailWithCode).toHaveBeenCalled();
        expect(result).toBe(123);
      });
    });

    it('should throw when code is missing for unverified email', async () => {
      (service as any).getCurrentUserOrThrow = jest.fn().mockReturnValue(mockUser);

      await ContextStorage.run(async () => {
        ContextStorage.set('CURRENT_USER', mockUser);
        await expect(service.verifySetup({ email: 'user@example.com', code: '' })).rejects.toThrow(NAuthException);
      });
    });

    describe('MFA setup auth-bypass regression (verified email must not skip the code)', () => {
      let verifiedUser: IUser;
      let createDeviceMock: jest.Mock;
      let enableMFAMock: jest.Mock;

      beforeEach(() => {
        verifiedUser = { ...mockUser, isEmailVerified: true };
        createDeviceMock = jest.fn().mockResolvedValue({ id: 123 } as BaseMFADevice);
        enableMFAMock = jest.fn().mockResolvedValue(undefined);
        (service as any).getCurrentUserOrThrow = jest.fn().mockReturnValue(verifiedUser);
        (service as any).createDevice = createDeviceMock;
        (service as any).enableMFAForUser = enableMFAMock;
      });

      it('rejects a WRONG code with a verified email and creates no device / enables no MFA', async () => {
        mockEmailVerificationService.verifyEmailWithCode.mockRejectedValue(new Error('bad code'));

        await ContextStorage.run(async () => {
          ContextStorage.set('CURRENT_USER', verifiedUser);
          await expect(service.verifySetup({ email: 'user@example.com', code: '000000' })).rejects.toMatchObject({
            code: AuthErrorCode.VERIFICATION_CODE_INVALID,
          });
        });

        expect(mockEmailVerificationService.verifyEmailWithCode).toHaveBeenCalledTimes(1);
        expect(createDeviceMock).not.toHaveBeenCalled();
        expect(enableMFAMock).not.toHaveBeenCalled();
        expect(mockMfaDeviceRepository.save).not.toHaveBeenCalled();
      });

      it('accepts a CORRECT code with a verified email, creates the device and enables MFA', async () => {
        mockEmailVerificationService.verifyEmailWithCode.mockResolvedValue({ success: true } as never);

        await ContextStorage.run(async () => {
          ContextStorage.set('CURRENT_USER', verifiedUser);
          const result = await service.verifySetup({ email: 'user@example.com', code: '123456' });
          expect(result).toBe(123);
        });

        expect(mockEmailVerificationService.verifyEmailWithCode).toHaveBeenCalledWith(
          expect.objectContaining({ email: 'user@example.com', code: '123456' }),
        );
        expect(createDeviceMock).toHaveBeenCalledTimes(1);
        expect(enableMFAMock).toHaveBeenCalledTimes(1);
      });

      it.each([
        ['empty', ''],
        ['blank', '   '],
        ['undefined', undefined],
      ])('throws VALIDATION_FAILED for a %s code with a verified email (never auto-completes)', async (_label, code) => {
        await ContextStorage.run(async () => {
          ContextStorage.set('CURRENT_USER', verifiedUser);
          await expect(
            service.verifySetup({ email: 'user@example.com', code: code as unknown as string }),
          ).rejects.toMatchObject({ code: AuthErrorCode.VALIDATION_FAILED, message: 'Verification code is required' });
        });

        expect(mockEmailVerificationService.verifyEmailWithCode).not.toHaveBeenCalled();
        expect(createDeviceMock).not.toHaveBeenCalled();
        expect(enableMFAMock).not.toHaveBeenCalled();
      });

      it('re-throws an NAuthException from verifyEmailWithCode unchanged and creates no device', async () => {
        const original = new NAuthException(AuthErrorCode.VERIFICATION_TOO_MANY_ATTEMPTS, 'Too many attempts');
        mockEmailVerificationService.verifyEmailWithCode.mockRejectedValue(original);

        await ContextStorage.run(async () => {
          ContextStorage.set('CURRENT_USER', verifiedUser);
          await expect(service.verifySetup({ email: 'user@example.com', code: '123456' })).rejects.toBe(original);
        });

        expect(createDeviceMock).not.toHaveBeenCalled();
        expect(enableMFAMock).not.toHaveBeenCalled();
      });

      it('wraps a plain Error from verifyEmailWithCode as VERIFICATION_CODE_INVALID', async () => {
        mockEmailVerificationService.verifyEmailWithCode.mockRejectedValue(new Error('db exploded'));

        await ContextStorage.run(async () => {
          ContextStorage.set('CURRENT_USER', verifiedUser);
          await expect(service.verifySetup({ email: 'user@example.com', code: '123456' })).rejects.toMatchObject({
            code: AuthErrorCode.VERIFICATION_CODE_INVALID,
            message: 'Invalid Email code',
          });
        });

        expect(createDeviceMock).not.toHaveBeenCalled();
        expect(enableMFAMock).not.toHaveBeenCalled();
      });

      it('throws VALIDATION_FAILED when emailVerificationService is unavailable, even with a verified email', async () => {
        const noVerification = new EmailMFAProviderService(
          mockMfaDeviceRepository,
          mockUserRepository,
          mockConfig,
          mockLogger,
          {},
          undefined,
          mockChallengeService,
          mockAuditService,
          mockClientInfoService,
        );
        (noVerification as any).getCurrentUserOrThrow = jest.fn().mockReturnValue(verifiedUser);
        (noVerification as any).createDevice = createDeviceMock;
        (noVerification as any).enableMFAForUser = enableMFAMock;

        await ContextStorage.run(async () => {
          ContextStorage.set('CURRENT_USER', verifiedUser);
          await expect(noVerification.verifySetup({ email: 'user@example.com', code: '123456' })).rejects.toMatchObject({
            code: AuthErrorCode.VALIDATION_FAILED,
          });
        });

        expect(createDeviceMock).not.toHaveBeenCalled();
        expect(enableMFAMock).not.toHaveBeenCalled();
      });
    });
  });

  describe('verify', () => {
    it('should return false when emailVerificationService is not available', async () => {
      const serviceWithoutEmailVerification = new EmailMFAProviderService(
        mockMfaDeviceRepository,
        mockUserRepository,
        mockConfig,
        mockLogger,
        {},
        undefined,
        mockChallengeService,
        mockAuditService,
        mockClientInfoService,
      );
      (serviceWithoutEmailVerification as any).getCurrentUserOrThrow = jest.fn().mockReturnValue(mockUser);

      await ContextStorage.run(async () => {
        ContextStorage.set('CURRENT_USER', mockUser);
        const result = await serviceWithoutEmailVerification.verify('123456');
        expect(result).toBe(false);
      });
    });

    it('should return false when code is invalid format', async () => {
      (service as any).getCurrentUserOrThrow = jest.fn().mockReturnValue(mockUser);

      await ContextStorage.run(async () => {
        ContextStorage.set('CURRENT_USER', mockUser);
        const result = await service.verify(null);
        expect(result).toBe(false);
      });
    });

    it('should verify email code successfully', async () => {
      (service as any).getCurrentUserOrThrow = jest.fn().mockReturnValue(mockUser);
      (service as any).findDevice = jest.fn().mockResolvedValue({ id: 1 } as BaseMFADevice);
      (service as any).updateDeviceUsage = jest.fn().mockResolvedValue(undefined);

      await ContextStorage.run(async () => {
        ContextStorage.set('CURRENT_USER', mockUser);
        const result = await service.verify('123456');
        expect(mockEmailVerificationService.verifyEmailWithCode).toHaveBeenCalled();
        expect(result).toBe(true);
      });
    });

    it('should return false on verification failure', async () => {
      (service as any).getCurrentUserOrThrow = jest.fn().mockReturnValue(mockUser);
      mockEmailVerificationService.verifyEmailWithCode.mockRejectedValue(new Error('Invalid code'));

      await ContextStorage.run(async () => {
        ContextStorage.set('CURRENT_USER', mockUser);
        const result = await service.verify('123456');
        expect(result).toBe(false);
      });
    });

    it('should re-throw NAuthException on verification failure', async () => {
      (service as any).getCurrentUserOrThrow = jest.fn().mockReturnValue(mockUser);
      const error = new NAuthException(AuthErrorCode.VERIFICATION_CODE_INVALID, 'Invalid code');
      mockEmailVerificationService.verifyEmailWithCode.mockRejectedValue(error);

      await ContextStorage.run(async () => {
        ContextStorage.set('CURRENT_USER', mockUser);
        await expect(service.verify('123456')).rejects.toThrow(NAuthException);
      });
    });
  });

  describe('sendChallenge', () => {
    it('should throw when no Email device is found', async () => {
      (service as any).getCurrentUserOrThrow = jest.fn().mockReturnValue(mockUser);
      (service as any).findDevice = jest.fn().mockResolvedValue(null);

      await ContextStorage.run(async () => {
        ContextStorage.set('CURRENT_USER', mockUser);
        await expect(service.sendChallenge()).rejects.toThrow(NAuthException);
      });
    });

    it('should throw when email address is not found', async () => {
      const mockDevice = { id: 1, email: null } as BaseMFADevice;
      const userWithoutEmail = { ...mockUser, email: undefined };
      (service as any).getCurrentUserOrThrow = jest.fn().mockReturnValue(userWithoutEmail);
      (service as any).findDevice = jest.fn().mockResolvedValue(mockDevice);

      await ContextStorage.run(async () => {
        ContextStorage.set('CURRENT_USER', userWithoutEmail);
        await expect(service.sendChallenge()).rejects.toThrow(NAuthException);
      });
    });

    it('should send email code and return masked email', async () => {
      const mockDevice = { id: 1, email: 'user@example.com' } as BaseMFADevice;
      (service as any).getCurrentUserOrThrow = jest.fn().mockReturnValue(mockUser);
      (service as any).findDevice = jest.fn().mockResolvedValue(mockDevice);
      (service as any).maskEmail = jest.fn().mockReturnValue('u***r@example.com');

      await ContextStorage.run(async () => {
        ContextStorage.set('CURRENT_USER', mockUser);
        const result = await service.sendChallenge();
        expect(mockEmailVerificationService.sendMFAEmailCode).toHaveBeenCalled();
        expect(result).toBe('u***r@example.com');
      });
    });
  });

  describe('lifecycle hooks (hook registry wiring)', () => {
    let mockHookRegistry: { executeMFAFirstEnabled: jest.Mock; executeMFAMethodAdded: jest.Mock };
    let hookedClientInfoService: { get: jest.Mock };
    let hookedService: EmailMFAProviderService;

    /** Build a provider that receives the hook registry as its last constructor arg. */
    function buildProvider(withRegistry: boolean): EmailMFAProviderService {
      return new EmailMFAProviderService(
        (service as any).mfaDeviceRepository,
        (service as any).userRepository,
        (service as any).config,
        (service as any).logger,
        {},
        mockEmailVerificationService,
        undefined,
        undefined,
        hookedClientInfoService as any,
        withRegistry ? (mockHookRegistry as any) : undefined,
      );
    }

    beforeEach(() => {
      mockHookRegistry = {
        executeMFAFirstEnabled: jest.fn().mockResolvedValue(undefined),
        executeMFAMethodAdded: jest.fn().mockResolvedValue(undefined),
      };
      hookedClientInfoService = {
        get: jest.fn().mockReturnValue({ ipAddress: '10.0.0.1', userAgent: 'jest', ipCountry: 'US', ipCity: 'NYC' }),
      };
      hookedService = buildProvider(true);
    });

    /** Stub repositories so enableMFAForUser sees `previousMethods` and the given active devices. */
    function stubUserState(
      mfaEnabled: boolean,
      previousMethods: string[] | null,
      devices: Array<Record<string, unknown>>,
    ): void {
      const userRepository = (service as any).userRepository;
      const deviceRepository = (service as any).mfaDeviceRepository;
      userRepository.findOne = jest
        .fn()
        .mockResolvedValue({ id: 1, sub: 'user-123', mfaEnabled, mfaMethods: previousMethods });
      userRepository.save = jest.fn().mockResolvedValue(undefined);
      userRepository.update = jest.fn().mockResolvedValue({ affected: 1 });
      deviceRepository.find = jest.fn().mockResolvedValue(devices);
    }

    it('fires executeMFAFirstEnabled when the first device enables MFA', async () => {
      stubUserState(false, null, [{ type: 'email', isActive: true, isPrimary: true }]);

      await (hookedService as any).enableMFAForUser({ id: 1, sub: 'user-123' });

      expect(mockHookRegistry.executeMFAFirstEnabled).toHaveBeenCalledTimes(1);
      expect(mockHookRegistry.executeMFAFirstEnabled).toHaveBeenCalledWith(
        expect.objectContaining({
          firstMethod: 'email',
          clientInfo: expect.objectContaining({ ipAddress: '10.0.0.1', userAgent: 'jest' }),
        }),
      );
      expect(mockHookRegistry.executeMFAMethodAdded).not.toHaveBeenCalled();
    });

    it('fires executeMFAMethodAdded when a new method is added to an account that already has MFA', async () => {
      stubUserState(
        true,
        ['totp'],
        [
          { type: 'totp', isActive: true, isPrimary: true },
          { type: 'email', isActive: true, isPrimary: false },
        ],
      );

      await (hookedService as any).enableMFAForUser({ id: 1, sub: 'user-123' });

      expect(mockHookRegistry.executeMFAMethodAdded).toHaveBeenCalledWith(
        expect.objectContaining({ method: 'email', isFirstMethod: false }),
      );
      expect(mockHookRegistry.executeMFAFirstEnabled).not.toHaveBeenCalled();
    });

    it('does not throw or fire hooks when no hook registry was supplied', async () => {
      const unhooked = buildProvider(false);
      stubUserState(false, null, [{ type: 'email', isActive: true, isPrimary: true }]);

      await expect((unhooked as any).enableMFAForUser({ id: 1, sub: 'user-123' })).resolves.toBeUndefined();

      expect(mockHookRegistry.executeMFAFirstEnabled).not.toHaveBeenCalled();
    });

    it('does not fail setup when the mfaFirstEnabled hook throws', async () => {
      mockHookRegistry.executeMFAFirstEnabled.mockRejectedValueOnce(new Error('listener boom'));
      stubUserState(false, null, [{ type: 'email', isActive: true, isPrimary: true }]);

      await expect((hookedService as any).enableMFAForUser({ id: 1, sub: 'user-123' })).resolves.toBeUndefined();
    });
  });
});
