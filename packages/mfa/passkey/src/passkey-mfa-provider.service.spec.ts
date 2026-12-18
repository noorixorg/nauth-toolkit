import 'reflect-metadata';
import { Repository } from 'typeorm';
import { PasskeyMFAProviderService } from './passkey-mfa-provider.service';
import { PasskeyService } from './passkey.service';
import {
  BaseMFADevice,
  BaseUser,
  IUser,
  ContextStorage,
  NAuthConfig,
  NAuthLogger,
  NAuthException,
  AuthErrorCode,
  MFAMethod,
  IMFADevice,
} from '@nauth-toolkit/core';
import { SetupPasskeyResponseDTO, VerifyPasskeySetupDTO, GetPasskeyChallengeResponseDTO } from './dto/mfa.dto';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/types';

/**
 * Execute a provider call with a CURRENT_USER bound into request context.
 *
 * Providers no longer accept `IUser` parameters; they derive the user from ContextStorage.
 */
async function runAs<T>(user: IUser, callback: () => Promise<T>): Promise<T> {
  return await ContextStorage.run(async () => {
    ContextStorage.set('CURRENT_USER', user);
    return await callback();
  });
}

/**
 * Passkey MFA Provider Service Unit Tests
 *
 * Tests Passkey MFA provider implementation including setup, verification,
 * challenge generation, and device management. Uses direct instantiation, no NestJS dependencies.
 */
describe('PasskeyMFAProviderService', () => {
  let service: PasskeyMFAProviderService;
  let mockMfaDeviceRepository: jest.Mocked<Repository<BaseMFADevice>>;
  let mockUserRepository: jest.Mocked<Repository<BaseUser>>;
  let mockConfig: NAuthConfig;
  let mockLogger: NAuthLogger;
  let mockPasswordService: unknown;
  let mockPasskeyService: jest.Mocked<PasskeyService>;
  let mockUser: IUser;

  beforeEach(() => {
    // Create mock repositories
    mockMfaDeviceRepository = {
      create: jest.fn(),
      save: jest.fn(),
      find: jest.fn(),
      findOne: jest.fn(),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      increment: jest.fn().mockResolvedValue({ affected: 1 }),
    } as any;

    // Create mock transactional entity manager factory
    const createMockTransactionalEntityManager = () => {
      const mockDeviceRepo = {
        create: jest.fn((data) => ({ id: 1, userId: 1, type: MFAMethod.PASSKEY, ...data })),
        save: jest.fn((data) => Promise.resolve({ id: 1, userId: 1, type: MFAMethod.PASSKEY, ...data })),
        createQueryBuilder: jest.fn(() => ({
          where: jest.fn().mockReturnThis(),
          andWhere: jest.fn().mockReturnThis(),
          getOne: jest.fn().mockResolvedValue(null), // No existing device
        })),
      };

      return {
        findOne: jest.fn(),
        save: jest.fn(),
        create: jest.fn(),
        createQueryBuilder: jest.fn(() => ({
          select: jest.fn().mockReturnThis(),
          from: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnThis(),
          andWhere: jest.fn().mockReturnThis(),
          setLock: jest.fn().mockReturnThis(),
          getOne: jest.fn().mockResolvedValue({ id: 1 }), // User exists
        })),
        getRepository: jest.fn(() => mockDeviceRepo),
      };
    };

    mockUserRepository = {
      save: jest.fn(),
      // MFA flags are written with a targeted update, not a save of the whole entity
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      findOne: jest.fn(),
      target: BaseUser,
      manager: {
        transaction: jest.fn(async (callback) => {
          // Create fresh mock transactional entity manager for each transaction
          const mockTransactionalEntityManager = createMockTransactionalEntityManager();
          return await callback(mockTransactionalEntityManager);
        }),
      },
    } as any;

    // Create mock logger
    mockLogger = {
      log: jest.fn(),
      error: jest.fn(),
      warn: jest.fn(),
      debug: jest.fn(),
    } as any;

    // Create mock config
    mockConfig = {
      mfa: {
        enabled: true,
        allowedMethods: [MFAMethod.PASSKEY as any],
      },
    } as NAuthConfig;

    // Create mock password service
    mockPasswordService = {
      hashPassword: jest.fn(),
      verifyPassword: jest.fn(),
    };

    // Create mock passkey service
    mockPasskeyService = {
      generateRegistrationOptions: jest.fn(),
      verifyRegistration: jest.fn(),
      generateAuthenticationOptions: jest.fn(),
      verifyAuthentication: jest.fn(),
    } as any;

    // Create mock user
    mockUser = {
      id: 1,
      sub: 'user-123',
      email: 'user@example.com',
      firstName: 'John',
      lastName: 'Doe',
      mfaEnabled: false,
    } as IUser;

    // Instantiate service directly
    service = new PasskeyMFAProviderService(
      mockMfaDeviceRepository,
      mockUserRepository,
      mockConfig,
      mockLogger,
      mockPasswordService,
      mockPasskeyService,
      undefined, // challengeService (optional)
      undefined, // auditService (optional)
      undefined, // clientInfoService (optional)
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
    expect(service.methodName).toBe(MFAMethod.PASSKEY);
  });

  // ============================================================================
  // isMethodAllowed() Method
  // ============================================================================

  describe('isMethodAllowed', () => {
    it('should return true when Passkey is in allowed methods', () => {
      const result = service.isMethodAllowed();
      expect(result).toBe(true);
    });

    it('should return false when Passkey is not in allowed methods', () => {
      mockConfig.mfa!.allowedMethods = [MFAMethod.TOTP as any];
      const result = service.isMethodAllowed();
      expect(result).toBe(false);
    });
  });

  // ============================================================================
  // setup() Method
  // ============================================================================

  describe('setup', () => {
    it('should generate registration options', async () => {
      const mockOptions: SetupPasskeyResponseDTO = {
        options: {
          challenge: 'base64-challenge',
          rp: { name: 'TestApp', id: 'testapp.com' },
          user: { id: 'user-id', name: 'user@example.com', displayName: 'John Doe' },
          pubKeyCredParams: [],
          timeout: 60000,
          attestation: 'none',
        },
      };

      mockMfaDeviceRepository.find.mockResolvedValue([]);
      mockPasskeyService.generateRegistrationOptions.mockResolvedValue(mockOptions);

      const result = await runAs(mockUser, async () => await service.setup());

      expect(result).toEqual(mockOptions);
      expect(mockPasskeyService.generateRegistrationOptions).toHaveBeenCalledWith(
        'user-123',
        'user@example.com',
        'John Doe',
        [],
      );
      const logCalls = (mockLogger.log as jest.Mock).mock.calls;
      const hasSetupCall = logCalls.some(
        (call: any[]) => call[0] && typeof call[0] === 'string' && call[0].includes('Setting up passkey'),
      );
      expect(hasSetupCall).toBe(true);
    });

    it('should exclude existing passkey devices', async () => {
      const existingDevices = [
        {
          id: 1,
          userId: 1,
          type: MFAMethod.PASSKEY,
          name: 'Existing Device',
          credentialId: 'existing-cred-id',
          isActive: true,
        },
      ];

      const mockOptions: SetupPasskeyResponseDTO = {
        options: {
          challenge: 'base64-challenge',
          rp: { name: 'TestApp', id: 'testapp.com' },
          user: { id: 'user-id', name: 'user@example.com', displayName: 'John Doe' },
          pubKeyCredParams: [],
          timeout: 60000,
          attestation: 'none',
        },
      };

      mockMfaDeviceRepository.find.mockResolvedValue(existingDevices as any);
      mockPasskeyService.generateRegistrationOptions.mockResolvedValue(mockOptions);

      await runAs(mockUser, async () => await service.setup());

      expect(mockPasskeyService.generateRegistrationOptions).toHaveBeenCalledWith(
        'user-123',
        'user@example.com',
        'John Doe',
        existingDevices as any,
      );
    });

    it('should throw error when Passkey is not enabled', async () => {
      mockConfig.mfa!.allowedMethods = [MFAMethod.TOTP as any];

      try {
        await runAs(mockUser, async () => await service.setup());
        fail('Should have thrown NAuthException');
      } catch (error) {
        expect(error).toBeInstanceOf(NAuthException);
        expect((error as NAuthException).code).toBe(AuthErrorCode.VALIDATION_FAILED);
        expect((error as NAuthException).message).toContain('Passkey is not enabled');
      }
    });
  });

  // ============================================================================
  // verifySetup() Method
  // ============================================================================

  describe('verifySetup', () => {
    const mockCredential: RegistrationResponseJSON = {
      id: 'credential-id',
      rawId: 'base64-raw-id',
      response: {
        clientDataJSON: 'base64-client-data',
        attestationObject: 'base64-attestation',
        clientExtensionResults: {},
      },
      type: 'public-key',
      clientExtensionResults: {},
    } as RegistrationResponseJSON;

    const verifyDto: VerifyPasskeySetupDTO = {
      credential: mockCredential,
      deviceName: 'iPhone 15 Pro',
    };

    it('should verify passkey registration and create device', async () => {
      const mockVerification = {
        verified: true,
        credentialId: 'credential-id',
        publicKey: 'public-key-base64url',
        counter: 0,
        transports: ['usb'],
      };

      const mockDevice = {
        id: 1,
        userId: 1,
        type: MFAMethod.PASSKEY,
        name: 'iPhone 15 Pro',
        credentialId: 'credential-id',
        publicKey: 'public-key-base64url',
        counter: 0,
        transports: ['usb'],
        isActive: true,
        isPrimary: true,
      };

      // Mock getUserDevices to return empty array (no existing devices)
      mockMfaDeviceRepository.find.mockResolvedValue([]);
      mockPasskeyService.verifyRegistration.mockResolvedValue(mockVerification);
      mockMfaDeviceRepository.create.mockReturnValue(mockDevice as any);
      mockMfaDeviceRepository.save.mockResolvedValue(mockDevice as any);
      // Mock findOne for enableMFAForUser to reload user
      mockUserRepository.findOne.mockResolvedValue({ ...mockUser, mfaEnabled: false } as any);
      mockUserRepository.save.mockResolvedValue({ ...mockUser, mfaEnabled: true } as any);

      const verificationData = {
        credential: verifyDto,
        expectedChallenge: 'expected-challenge',
        transports: ['usb'],
      };

      const result = await runAs(mockUser, async () => await service.verifySetup(verificationData));

      expect(result).toBe(1);
      expect(mockPasskeyService.verifyRegistration).toHaveBeenCalledWith(mockCredential, 'expected-challenge', ['usb']);
      // Device is created via transaction manager's getRepository
      expect(mockUserRepository.manager.transaction).toHaveBeenCalled();
      expect(mockUserRepository.update).toHaveBeenCalledWith(
        { id: expect.any(Number) },
        expect.objectContaining({ mfaEnabled: true }),
      );
    });

    it('should throw error when expectedChallenge is missing', async () => {
      const verificationData = {
        credential: verifyDto,
      } as any;

      try {
        await runAs(mockUser, async () => await service.verifySetup(verificationData as any));
        fail('Should have thrown NAuthException');
      } catch (error) {
        expect(error).toBeInstanceOf(NAuthException);
        expect((error as NAuthException).code).toBe(AuthErrorCode.VALIDATION_FAILED);
        expect((error as NAuthException).message).toContain('Passkey verification requires');
      }
    });

    it('should throw error when credential structure is invalid', async () => {
      const invalidCredential = {
        credential: {
          id: 'credential-id',
          // Missing rawId and response
        },
        expectedChallenge: 'expected-challenge',
      };

      try {
        await runAs(mockUser, async () => await service.verifySetup(invalidCredential as any));
        fail('Should have thrown NAuthException');
      } catch (error) {
        expect(error).toBeInstanceOf(NAuthException);
        expect((error as NAuthException).code).toBe(AuthErrorCode.VALIDATION_FAILED);
        expect((error as NAuthException).message).toContain('Credential is required');
      }
    });

    it('should throw error when verification fails', async () => {
      const mockVerification = {
        verified: false,
        credentialId: 'credential-id',
        publicKey: 'public-key-base64url',
        counter: 0,
        transports: ['usb'],
      };

      mockPasskeyService.verifyRegistration.mockResolvedValue(mockVerification);

      const verificationData = {
        credential: verifyDto,
        expectedChallenge: 'expected-challenge',
      };

      try {
        await runAs(mockUser, async () => await service.verifySetup(verificationData));
        fail('Should have thrown NAuthException');
      } catch (error) {
        expect(error).toBeInstanceOf(NAuthException);
        expect((error as NAuthException).code).toBe(AuthErrorCode.VALIDATION_FAILED);
        expect((error as NAuthException).message).toContain('Passkey verification failed');
      }
    });

    it('should use deviceName parameter if provided', async () => {
      const mockVerification = {
        verified: true,
        credentialId: 'credential-id',
        publicKey: 'public-key-base64url',
        counter: 0,
        transports: [],
      };

      const mockDevice = {
        id: 1,
        userId: 1,
        type: MFAMethod.PASSKEY,
        name: 'Custom Device Name',
        credentialId: 'credential-id',
        publicKey: 'public-key-base64url',
        counter: 0,
        isActive: true,
        isPrimary: true,
      };

      // Mock getUserDevices to return empty array (no existing devices)
      mockMfaDeviceRepository.find.mockResolvedValue([]);
      mockPasskeyService.verifyRegistration.mockResolvedValue(mockVerification);
      mockMfaDeviceRepository.create.mockReturnValue(mockDevice as any);
      mockMfaDeviceRepository.save.mockResolvedValue(mockDevice as any);
      // Mock findOne for enableMFAForUser to reload user
      mockUserRepository.findOne.mockResolvedValue({ ...mockUser, mfaEnabled: false } as any);
      mockUserRepository.save.mockResolvedValue({ ...mockUser, mfaEnabled: true } as any);

      const verificationData = {
        credential: verifyDto,
        expectedChallenge: 'expected-challenge',
      };

      await runAs(mockUser, async () => await service.verifySetup(verificationData, 'Custom Device Name'));

      // Device is created via transaction manager's getRepository
      expect(mockUserRepository.manager.transaction).toHaveBeenCalled();
    });
  });

  // ============================================================================
  // verify() Method
  // ============================================================================

  describe('verify', () => {
    const mockCredential: AuthenticationResponseJSON = {
      id: 'credential-id',
      rawId: 'base64-raw-id',
      response: {
        clientDataJSON: 'base64-client-data',
        authenticatorData: 'base64-authenticator-data',
        signature: 'base64-signature',
        userHandle: undefined,
      },
      type: 'public-key',
      clientExtensionResults: {},
    } as AuthenticationResponseJSON;

    const mockDevice = {
      id: 1,
      userId: 1,
      type: MFAMethod.PASSKEY,
      name: 'Device 1',
      credentialId: 'credential-id',
      publicKey: 'public-key-base64url',
      counter: 0,
      isActive: true,
    };

    it('should verify passkey authentication successfully', async () => {
      const mockVerification = {
        verified: true,
        newCounter: 1,
      };

      mockMfaDeviceRepository.findOne.mockResolvedValue(mockDevice as any);
      mockPasskeyService.verifyAuthentication.mockResolvedValue(mockVerification);
      mockMfaDeviceRepository.save.mockResolvedValue(mockDevice as any);

      const verificationData = {
        credential: mockCredential,
        expectedChallenge: 'expected-challenge',
      };

      const result = await runAs(mockUser, async () => await service.verify(verificationData));

      expect(result).toBe(true);
      expect(mockPasskeyService.verifyAuthentication).toHaveBeenCalledWith(
        mockCredential,
        'expected-challenge',
        (expect as any).objectContaining({
          credentialId: 'credential-id',
        }),
      );
      expect(mockMfaDeviceRepository.update).toHaveBeenCalled();
    });

    it('should return false for invalid verification data format', async () => {
      const result = await runAs(mockUser, async () => await service.verify(null as any));

      expect(result).toBe(false);
      expect(mockLogger.warn).toHaveBeenCalledWith('Invalid passkey verification data format');
    });

    it('should return false when device not found', async () => {
      mockMfaDeviceRepository.findOne.mockResolvedValue(null);

      const verificationData = {
        credential: mockCredential,
        expectedChallenge: 'expected-challenge',
      };

      const result = await runAs(mockUser, async () => await service.verify(verificationData));

      expect(result).toBe(false);
      expect(mockLogger.warn).toHaveBeenCalledWith('Passkey device not found');
    });

    it('should find device by credential ID when deviceId not provided', async () => {
      const mockVerification = {
        verified: true,
        newCounter: 1,
      };

      mockMfaDeviceRepository.findOne.mockResolvedValue(mockDevice as any);
      mockPasskeyService.verifyAuthentication.mockResolvedValue(mockVerification);
      mockMfaDeviceRepository.save.mockResolvedValue(mockDevice as any);

      const verificationData = {
        credential: mockCredential,
        expectedChallenge: 'expected-challenge',
      };

      await runAs(mockUser, async () => await service.verify(verificationData));

      expect(mockMfaDeviceRepository.findOne).toHaveBeenCalledWith(
        (expect as any).objectContaining({
          where: (expect as any).objectContaining({
            credentialId: 'credential-id',
          }),
        }),
      );
    });

    it('should update device counter and usage on successful verification', async () => {
      const mockVerification = {
        verified: true,
        newCounter: 1,
      };

      mockMfaDeviceRepository.findOne.mockResolvedValue(mockDevice as any);
      mockPasskeyService.verifyAuthentication.mockResolvedValue(mockVerification);
      mockMfaDeviceRepository.save.mockResolvedValue(mockDevice as any);

      const verificationData = {
        credential: mockCredential,
        expectedChallenge: 'expected-challenge',
      };

      await runAs(mockUser, async () => await service.verify(verificationData));

      // Written by id, column by column. Saving the device that was read would re-create one
      // that was removed while the passkey was being verified.
      const [where, written] = (mockMfaDeviceRepository.update as jest.Mock).mock.calls[0];
      expect(where).toEqual({ id: (mockDevice as any).id });
      expect(written.counter).toBe(1);
      expect(written.lastUsedAt).toBeInstanceOf(Date);
      expect(mockMfaDeviceRepository.increment).toHaveBeenCalledWith({ id: (mockDevice as any).id }, 'usageCount', 1);
      expect(mockMfaDeviceRepository.save).not.toHaveBeenCalled();
    });

    it('should return false when verification fails', async () => {
      mockMfaDeviceRepository.findOne.mockResolvedValue(mockDevice as any);
      mockPasskeyService.verifyAuthentication.mockRejectedValue(
        new NAuthException(AuthErrorCode.VALIDATION_FAILED, 'Verification failed'),
      );

      const verificationData = {
        credential: mockCredential,
        expectedChallenge: 'expected-challenge',
      };

      const result = await runAs(mockUser, async () => await service.verify(verificationData));

      expect(result).toBe(false);
      expect(mockLogger.error).toHaveBeenCalled();
    });
  });

  // ============================================================================
  // sendChallenge() Method
  // ============================================================================

  describe('sendChallenge', () => {
    it('should generate authentication options', async () => {
      const mockDevices: IMFADevice[] = [
        {
          id: 1,
          userId: 1,
          type: MFAMethod.PASSKEY,
          name: 'Device 1',
          credentialId: 'credential-id',
          isActive: true,
        } as IMFADevice,
      ];

      const mockOptions: GetPasskeyChallengeResponseDTO = {
        options: {
          challenge: 'base64-challenge',
          timeout: 60000,
          rpId: 'testapp.com',
          allowCredentials: [],
          userVerification: 'preferred',
        },
      };

      mockMfaDeviceRepository.find.mockResolvedValue(mockDevices as any);
      mockPasskeyService.generateAuthenticationOptions.mockResolvedValue(mockOptions);

      const result = await runAs(mockUser, async () => await service.sendChallenge());

      expect(result).toEqual(mockOptions);
      expect(mockPasskeyService.generateAuthenticationOptions).toHaveBeenCalledWith(mockDevices);
      expect(mockLogger.log).toHaveBeenCalledWith((expect as any).stringContaining('Generating passkey challenge'));
    });

    it('should throw error when no passkey devices registered', async () => {
      mockMfaDeviceRepository.find.mockResolvedValue([]);

      try {
        await runAs(mockUser, async () => await service.sendChallenge());
        fail('Should have thrown NAuthException');
      } catch (error) {
        expect(error).toBeInstanceOf(NAuthException);
        expect((error as NAuthException).code).toBe(AuthErrorCode.NOT_FOUND);
        expect((error as NAuthException).message).toContain('No passkey devices registered');
      }
    });

    it('should filter only active passkey devices', async () => {
      const mockDevices: IMFADevice[] = [
        {
          id: 1,
          userId: 1,
          type: MFAMethod.PASSKEY,
          name: 'Active Device',
          credentialId: 'credential-id',
          isActive: true,
        } as IMFADevice,
        {
          id: 2,
          userId: 1,
          type: MFAMethod.PASSKEY,
          name: 'Inactive Device',
          credentialId: 'credential-id-2',
          isActive: false,
        } as IMFADevice,
      ];

      const mockOptions: GetPasskeyChallengeResponseDTO = {
        options: {
          challenge: 'base64-challenge',
          timeout: 60000,
          rpId: 'testapp.com',
          allowCredentials: [],
          userVerification: 'preferred',
        },
      };

      mockMfaDeviceRepository.find.mockResolvedValue(mockDevices as any);
      mockPasskeyService.generateAuthenticationOptions.mockResolvedValue(mockOptions);

      await runAs(mockUser, async () => await service.sendChallenge());

      expect(mockPasskeyService.generateAuthenticationOptions).toHaveBeenCalledWith(
        (expect as any).arrayContaining([
          (expect as any).objectContaining({
            isActive: true,
          }),
        ]),
      );
    });
  });

  describe('lifecycle hooks (hook registry wiring)', () => {
    let mockHookRegistry: { executeMFAFirstEnabled: jest.Mock; executeMFAMethodAdded: jest.Mock };
    let hookedClientInfoService: { get: jest.Mock };
    let hookedService: PasskeyMFAProviderService;

    /** Build a provider that receives the hook registry as its last constructor arg. */
    function buildProvider(withRegistry: boolean): PasskeyMFAProviderService {
      return new PasskeyMFAProviderService(
        (service as any).mfaDeviceRepository,
        (service as any).userRepository,
        (service as any).config,
        (service as any).logger,
        {},
        mockPasskeyService,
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
      stubUserState(false, null, [{ type: 'passkey', isActive: true, isPrimary: true }]);

      await (hookedService as any).enableMFAForUser({ id: 1, sub: 'user-123' });

      expect(mockHookRegistry.executeMFAFirstEnabled).toHaveBeenCalledTimes(1);
      expect(mockHookRegistry.executeMFAFirstEnabled).toHaveBeenCalledWith(
        expect.objectContaining({
          firstMethod: 'passkey',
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
          { type: 'passkey', isActive: true, isPrimary: false },
        ],
      );

      await (hookedService as any).enableMFAForUser({ id: 1, sub: 'user-123' });

      expect(mockHookRegistry.executeMFAMethodAdded).toHaveBeenCalledWith(
        expect.objectContaining({ method: 'passkey', isFirstMethod: false }),
      );
      expect(mockHookRegistry.executeMFAFirstEnabled).not.toHaveBeenCalled();
    });

    it('does not throw or fire hooks when no hook registry was supplied', async () => {
      const unhooked = buildProvider(false);
      stubUserState(false, null, [{ type: 'passkey', isActive: true, isPrimary: true }]);

      await expect((unhooked as any).enableMFAForUser({ id: 1, sub: 'user-123' })).resolves.toBeUndefined();

      expect(mockHookRegistry.executeMFAFirstEnabled).not.toHaveBeenCalled();
    });

    it('does not fail setup when the mfaFirstEnabled hook throws', async () => {
      mockHookRegistry.executeMFAFirstEnabled.mockRejectedValueOnce(new Error('listener boom'));
      stubUserState(false, null, [{ type: 'passkey', isActive: true, isPrimary: true }]);

      await expect((hookedService as any).enableMFAForUser({ id: 1, sub: 'user-123' })).resolves.toBeUndefined();
    });
  });
});
