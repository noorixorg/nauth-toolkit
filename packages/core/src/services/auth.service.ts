import { EntityManager, Repository } from 'typeorm';
import { IUser, ISession, IChallengeSession } from '../interfaces/entities.interface';
import {
  BaseUser,
  BaseLoginAttempt,
  BaseMFADevice,
  BaseChallengeSession,
  BaseVerificationToken,
  BaseSocialAccount,
  BaseAuthAudit,
  BaseTrustedDevice,
  BaseSession,
} from '../entities';
import { PasswordService } from './password.service';
import { JwtService } from './jwt.service';
import { SessionService } from './session.service';
import { EmailVerificationService } from './email-verification.service';
import { PhoneVerificationService } from './phone-verification.service';
import { ClientInfoService } from './client-info.service';
import { ChallengeService } from './challenge.service';
import { AuthChallengeHelperService } from './auth-challenge-helper.service';
import { AccountLockoutStorageService } from '../storage/account-lockout-storage.service';
import { InternalAuthAuditService as AuthAuditService } from './auth-audit.service';
import { TrustedDeviceService } from './trusted-device.service';
import { AuthAuditEventType } from '../enums/auth-audit-event-type.enum';
import { RiskFactor } from '../enums/risk-factor.enum';
import { MFAService } from './mfa.service';
import { ContextStorage } from '../utils/context-storage';
import { CHALLENGE_UNPROVEN_ACCOUNT, emailProvenInRequest, existsLocked, writeAsLiveCaller } from './caller-liveness';
import { calculateMfaGracePeriodWindow, MfaGracePeriodWindow } from '../utils/mfa-grace-period';
import { resolveRefreshExpiresIn } from '../utils/token-delivery-policy';
import type { NAuthRequest } from '../platform/interfaces';
import { SignupDTO } from '../dto/signup.dto';
// Admin DTOs moved to AdminAuthService
import { LoginDTO } from '../dto/login.dto';
import { ChangePasswordDTO } from '../dto/change-password.dto';
import { ChangePasswordResponseDTO } from '../dto/change-password-response.dto';
import { UpdateUserAttributesDTO } from '../dto/update-user-attributes.dto';
import { AdminUpdateUserAttributesDTO } from '../dto/admin-update-user-attributes.dto';
// Admin-only verification updates are handled by AdminAuthService
import { UserResponseDTO } from '../dto/user-response.dto';
import { AuthResponseDTO, TokenResponse, toAuthResponseUser } from '../dto/auth-response.dto';
import { AuthChallenge } from '../dto/auth-challenge.dto';
import {
  ChallengeResponseData,
  VerifyEmailResponse,
  CollectPhoneResponse,
  VerifyPhoneResponse,
  VerifyMFACodeResponse,
  VerifyMFAPasskeyResponse,
  ForceChangePasswordResponse,
  MFASetupResponse,
} from '../dto/challenge-response.dto';
import { RespondChallengeDTO } from '../dto/respond-challenge.dto';
// Admin-only lookups are handled by AdminAuthService
import { LogoutDTO } from '../dto/logout.dto';
import { LogoutResponseDTO } from '../dto/logout-response.dto';
import { LogoutAllDTO } from '../dto/logout-all.dto';
import { LogoutAllResponseDTO } from '../dto/logout-all-response.dto';
import { GetUserSessionsResponseDTO, UserSessionInfo } from '../dto/get-user-sessions-response.dto';
import { LogoutSessionDTO } from '../dto/logout-session.dto';
import { LogoutSessionResponseDTO } from '../dto/logout-session-response.dto';
import { RefreshTokenDTO } from '../dto/refresh-token.dto';
import { ResendCodeDTO } from '../dto/resend-code.dto';
import { ResendCodeResponseDTO } from '../dto/resend-code-response.dto';
import { ValidateAccessTokenDTO } from '../dto/validate-access-token.dto';
import { ValidateAccessTokenResponseDTO } from '../dto/validate-access-token-response.dto';
// Admin-only password workflows are handled by AdminAuthService
import { ForgotPasswordDTO, ForgotPasswordResponseDTO } from '../dto/forgot-password.dto';
import { ConfirmForgotPasswordDTO, ConfirmForgotPasswordResponseDTO } from '../dto/confirm-forgot-password.dto';
import { TrustDeviceResponseDTO } from '../dto/trust-device-response.dto';
import { IsTrustedDeviceResponseDTO } from '../dto/is-trusted-device-response.dto';
import {
  ListTrustedDevicesResponseDTO,
  RevokeAllTrustedDevicesResponseDTO,
  RevokeTrustedDeviceDTO,
  RevokeTrustedDeviceResponseDTO,
  TrustedDeviceResponseDTO,
} from '../dto/trusted-device.dto';
import { ResendVerificationEmailDTO, SendVerificationEmailDTO } from '../dto/verify-email.dto';
import { SendVerificationSMSDTO, ResendVerificationSMSDTO } from '../dto/verify-phone.dto';
import { GetUserAuthHistoryDTO } from '../dto/get-user-auth-history.dto';
import { AdminGetUserAuthHistoryDTO, GetUserAuthHistoryResponseDTO } from '../dto/admin-get-user-auth-history.dto';
import { PasswordResetService } from './password-reset.service';
import { SocialAuthService } from './social-auth.service';
import { HookRegistryService } from './hook-registry.service';
import { AuthServiceInternalHelpers } from './auth-service-internal-helpers';
import { UserService } from './user.service';

import { NAuthConfig } from '../interfaces/config.interface';
import { NAuthLogger } from '../utils/nauth-logger';
import { NAuthException } from '../exceptions/nauth.exception';
import { AuthErrorCode } from '../enums/error-codes.enum';
import * as crypto from 'crypto';
import { ensureValidatedDto } from '../utils/dto-validator';
import { clearAuthCookies as clearAuthCookiesCompat } from '../utils/cookies.util';

/**
 * Dummy Argon2 hash for constant-time response
 *
 * SECURITY CRITICAL: Used when user doesn't exist to prevent timing attacks
 * This dummy hash has same format/cost as real Argon2id hashes but verifies against nothing.
 *
 * Format: $argon2id$v=19$m=65536,t=3,p=4$salt$hash
 */
const DUMMY_ARGON2_HASH =
  '$argon2id$v=19$m=65536,t=3,p=4$RFVNTVlfU0FMVF9GT1JfVElNSU5H$dummyhashfordummyhashfordummyhash1234567890';

/**
 * Core user-facing authentication service
 *
 * This service implements **self-service** authentication flows for the currently authenticated user:
 * - Signup, login, challenge completion, refresh token rotation
 * - Logout / logout-all / logout-session (self-management)
 * - Profile management and password change (self-management)
 *
 * Admin-only operations (explicit targeting via `sub`) are intentionally owned by {@link AdminAuthService}.
 *
 * @example
 * ```typescript
 * // Login (self-service)
 * const result = await authService.login({ identifier: 'user@example.com', password: 'Password123!' });
 *
 * // Refresh (self-service; cookies or JSON depending on config)
 * const refreshed = await authService.refreshToken({ refreshToken: '...' });
 * ```
 */
export class AuthService {
  private readonly helpers: AuthServiceInternalHelpers;
  private readonly userService: UserService;

  constructor(
    private readonly userRepository: Repository<BaseUser>,
    private readonly loginAttemptRepository: Repository<BaseLoginAttempt>,
    private readonly passwordService: PasswordService,
    private readonly jwtService: JwtService,
    private readonly sessionService: SessionService,
    private readonly challengeService: ChallengeService,
    private readonly challengeHelper: AuthChallengeHelperService,
    private readonly emailVerificationService: EmailVerificationService,
    private readonly clientInfoService: ClientInfoService,
    private readonly accountLockoutStorage: AccountLockoutStorageService,
    private readonly config: NAuthConfig,
    private readonly logger: NAuthLogger,
    private readonly hookRegistry: HookRegistryService,
    private readonly auditService?: AuthAuditService, // Optional - audit trail service (enabled via config.auditLogs.enabled)
    private readonly phoneVerificationService?: PhoneVerificationService, // Optional - only available when SMS provider is configured
    private readonly mfaService?: MFAService, // Optional - available when MFA modules are imported
    private readonly mfaDeviceRepository?: Repository<BaseMFADevice>, // Optional - available when MFA modules are imported
    private readonly trustedDeviceService?: TrustedDeviceService, // Optional - only available when rememberDevices is not 'never'
    private readonly passwordResetService?: PasswordResetService, // Optional - only available when configured by framework adapter
    /**
     * @deprecated Unused. Nothing in this class reads it, and wiring it created a DI
     * cycle that left SocialAuthService holding a null AuthService on NestJS, breaking
     * `POST /auth/social/set-password`. The dependency runs one way: SocialAuthService
     * depends on AuthService. Slated for removal in the next major.
     */
    private readonly socialAuthService?: SocialAuthService,
    private readonly sessionRepository?: Repository<BaseSession>, // Optional - for cascade deletion
    private readonly verificationTokenRepository?: Repository<BaseVerificationToken>, // Optional - for cascade deletion
    private readonly socialAccountRepository?: Repository<BaseSocialAccount>, // Optional - for cascade deletion
    private readonly challengeSessionRepository?: Repository<BaseChallengeSession>, // Optional - for cascade deletion
    private readonly authAuditRepository?: Repository<BaseAuthAudit>, // Optional - for cascade deletion
    private readonly trustedDeviceRepository?: Repository<BaseTrustedDevice>, // Optional - for cascade deletion
  ) {
    // Initialize internal helpers with only needed dependencies
    this.helpers = new AuthServiceInternalHelpers(
      userRepository,
      loginAttemptRepository,
      emailVerificationService,
      phoneVerificationService,
      challengeService,
      challengeHelper,
      clientInfoService,
      sessionService,
      accountLockoutStorage,
      config,
      logger,
      hookRegistry,
    );

    // Initialize UserService for user data management
    this.userService = new UserService(
      userRepository,
      loginAttemptRepository,
      sessionService,
      config,
      logger,
      mfaDeviceRepository,
      auditService,
      hookRegistry,
      clientInfoService,
      sessionRepository,
      verificationTokenRepository,
      socialAccountRepository,
      challengeSessionRepository,
      authAuditRepository,
      trustedDeviceRepository,
      this.helpers, // Pass helpers for validateUniquenessConstraints
    );

    this.logger?.log?.('AuthService initialized');
  }

  // ============================================================================
  // User Signup
  // ============================================================================

  /**
   * Register a new user.
   *
   * Checks for duplicates (email, username, phone), validates password, hashes it,
   * creates the user, and returns tokens or a challenge if verification is required.
   *
   * @param dto - Signup payload
   * @returns Auth response with tokens or a verification challenge
   * @throws {NAuthException} If user exists, password is invalid, or signup is disabled
   *
   * @example
   * ```typescript
   * const result = await authService.signup({
   *   email: 'user@example.com',
   *   password: 'Password123!',
   *   username: 'johndoe',
   * });
   * ```
   */
  async signup(dto: SignupDTO): Promise<AuthResponseDTO> {
    // Ensure DTO is validated (supports direct usage without framework validation)
    dto = await ensureValidatedDto(SignupDTO, dto);

    // Resolve hybrid-policy refresh TTL once and publish to ContextStorage so
    // AuthChallengeHelperService picks it up when minting token pairs.
    this.publishResolvedRefreshExpiresIn();

    // Get client info from request context (transparent!)
    const clientInfo = this.clientInfoService.get();

    this.logger?.log?.(`Signup attempt for email: ${dto.email}`);
    this.logger?.debug?.(
      `Signup details: { email: ${dto.email}, username: ${dto.username || 'none'}, ip: ${clientInfo.ipAddress} }`,
    );

    // ============================================================================
    // Validate reCAPTCHA token if enabled (fail fast before expensive operations)
    // ============================================================================
    await this.helpers.validateRecaptchaIfNeeded(dto.recaptchaToken, clientInfo.ipAddress, 'signup');

    // Check if signup is enabled
    if (this.config.signup?.enabled === false) {
      this.logger?.warn?.(`Signup blocked - signup is disabled`);
      throw new NAuthException(AuthErrorCode.SIGNUP_DISABLED, 'Signups are currently disabled');
    }

    // Check if user already exists (email and username)
    this.logger?.debug?.(`Checking if user exists: ${dto.email}`);
    const existingUserByEmail = await this.userRepository.findOne({
      where: { email: dto.email },
    });

    if (existingUserByEmail) {
      this.logger?.warn?.(`Signup failed - user already exists: ${dto.email}`);
      throw new NAuthException(AuthErrorCode.EMAIL_EXISTS, 'User with this email already exists');
    }

    // Check for duplicate username if provided
    if (dto.username) {
      this.logger?.debug?.(`Checking if username exists: ${dto.username}`);
      const existingUserByUsername = await this.userRepository.findOne({
        where: { username: dto.username },
      });

      if (existingUserByUsername) {
        this.logger?.warn?.(`Signup failed - username already exists: ${dto.username}`);
        throw new NAuthException(AuthErrorCode.USERNAME_EXISTS, 'Username is already taken');
      }
    }

    // Check for duplicate phone if provided and duplicates not allowed
    if (dto.phone && !this.config.signup?.allowDuplicatePhones) {
      this.logger?.debug?.(`Checking if phone exists: ${dto.phone}`);
      const existingUserByPhone = await this.userRepository.findOne({
        where: { phone: dto.phone },
      });

      if (existingUserByPhone) {
        this.logger?.warn?.(`Signup failed - phone already exists: ${dto.phone}`);
        throw new NAuthException(AuthErrorCode.PHONE_EXISTS, 'Phone number is already registered');
      }
    }

    // Validate password policy
    this.logger?.debug?.('Validating password against policy');
    const passwordValidation = await this.passwordService.validatePassword(dto.password, {
      email: dto.email,
      username: dto.username,
    });

    if (!passwordValidation.valid) {
      this.logger?.warn?.(`Password validation failed for ${dto.email}: ${passwordValidation.errors.join(', ')}`);
      throw new NAuthException(AuthErrorCode.WEAK_PASSWORD, passwordValidation.errors.join(', '), {
        errors: passwordValidation.errors,
      });
    }

    // Hash password
    const passwordHash = await this.passwordService.hashPassword(dto.password);

    // ============================================================================
    // Lifecycle Hook: preSignup
    // ============================================================================
    // Execute preSignup hook before user creation
    // Hook can throw NAuthException with PRESIGNUP_FAILED to block signup with custom message
    await this.hookRegistry.executePreSignup(dto, 'password', undefined, false);

    // Determine verification requirements based on verification method
    const verificationMethod = this.config.signup?.verificationMethod;

    // Validate required fields based on verification method
    if ((verificationMethod === 'phone' || verificationMethod === 'both') && !dto.phone) {
      this.logger?.warn?.(`Signup failed - phone required for verification method: ${verificationMethod}`);
      throw new NAuthException(
        AuthErrorCode.PHONE_REQUIRED,
        'Phone number is required for the selected verification method',
        { verificationMethod },
      );
    }

    // Create user
    // Users are always created as ACTIVE (so they can complete pending challenges)
    // Verification status controls access via challenge system, not account activation
    // Email and phone verification status is always false initially - must be explicitly verified
    this.logger?.debug?.(`Creating user record for: ${dto.email} || ${dto.username} || ${dto.phone}`);
    const user = this.userRepository.create({
      email: dto.email,
      username: dto.username,
      firstName: dto.firstName,
      lastName: dto.lastName,
      phone: dto.phone,
      passwordHash,
      passwordChangedAt: new Date(),
      isEmailVerified: false, // Always false initially - must be explicitly verified
      isPhoneVerified: false, // Always false initially - must be verified via SMS
      isActive: true, // Always active - challenges control access instead
      timezone: dto.timezone,
      locale: dto.locale,
      metadata: dto.metadata,
    });

    let savedUser: IUser;
    try {
      savedUser = (await this.userRepository.save(user)) as IUser;
      this.logger?.log?.(`User created successfully: ${dto.email} (sub: ${savedUser.sub})`);

      // ============================================================================
      // Audit: Record account creation
      // ============================================================================
      try {
        // Calculate grace period status for metadata
        const gracePeriodData = this.calculateGracePeriodForUser(savedUser);

        await this.auditService?.recordEvent({
          userId: savedUser.id,
          eventType: AuthAuditEventType.ACCOUNT_CREATED,
          eventStatus: 'INFO',
          authMethod: 'password',
          // Client info automatically included from context
          metadata: {
            email: savedUser.email,
            username: savedUser.username || null,
            verificationMethod,
            ...(gracePeriodData.isActive
              ? {
                  gracePeriodActive: true,
                  gracePeriodEndsAt: gracePeriodData.endsAt?.toISOString(),
                }
              : {}),
          },
        });
      } catch (auditError) {
        // Non-blocking: Log but continue
        const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
        this.logger?.error?.(`Failed to record ACCOUNT_CREATED audit event: ${errorMessage}`, {
          error: auditError,
          userId: savedUser.id,
        });
      }
    } catch (error: unknown) {
      // Handle database constraint violations gracefully
      if (error && typeof error === 'object' && 'code' in error && error.code === '23505') {
        // PostgreSQL unique constraint violation
        const dbError = error as { code: string; detail?: string; message?: string };
        if (dbError.detail?.includes('email')) {
          this.logger?.warn?.(`Signup failed - email constraint violation: ${dto.email}`);
          throw new NAuthException(AuthErrorCode.EMAIL_EXISTS, 'User with this email already exists');
        } else if (dbError.detail?.includes('username')) {
          this.logger?.warn?.(`Signup failed - username constraint violation: ${dto.username}`);
          throw new NAuthException(AuthErrorCode.USERNAME_EXISTS, 'Username is already taken');
        } else if (dbError.detail?.includes('phone')) {
          this.logger?.warn?.(`Signup failed - phone constraint violation: ${dto.phone}`);
          throw new NAuthException(AuthErrorCode.PHONE_EXISTS, 'Phone number is already registered');
        } else {
          this.logger?.error?.(`Signup failed - database constraint violation: ${dbError.message}`);
          throw new NAuthException(AuthErrorCode.EMAIL_EXISTS, 'User with this information already exists', {
            conflictType: 'unknown',
          });
        }
      }

      // Re-throw other database errors
      const errorMessage = error instanceof Error ? error.message : 'Unknown database error';
      this.logger?.error?.(`Signup failed - database error: ${errorMessage}`);
      throw error;
    }

    // ============================================================================
    // Verification Code Sending: Handled by challenge system (sequential flow)
    // ============================================================================
    // All verification codes are sent when challenges are created (in AuthChallengeHelperService.createChallengeResponse)
    // This ensures proper sequential flow: email code first, then phone code after email is verified
    // This prevents user confusion from receiving multiple codes at once

    // ============================================================================
    // Lifecycle Hook: postSignup
    // ============================================================================
    // Execute postSignup hook immediately after account creation (non-blocking)
    await this.hookRegistry.executePostSignup(savedUser, {
      requiresVerification: verificationMethod !== 'none',
      signupType: 'password',
      adminSignup: false,
    });

    // ============================================================================
    // refresh user data in case post signup hook has modified the user
    // ============================================================================
    const refreshedUser = await this.userRepository.findOne({
      where: { id: savedUser.id },
    });
    if (refreshedUser) {
      savedUser = refreshedUser as IUser;
    }

    // ============================================================================
    // Lifecycle Hook: onboardingCompleted
    // ============================================================================
    // Welcome-style emails should be sent when onboarding is complete:
    // - Immediately for verificationMethod = 'none'
    // - Otherwise, fired by EmailVerificationService / PhoneVerificationService once verification completes
    if (verificationMethod === 'none') {
      await this.hookRegistry.executeOnboardingCompleted(savedUser, {
        verificationMethod: 'none',
        source: 'signup',
        completedAt: new Date(),
      });
    }

    // ============================================================================
    // Challenge System: Determine if user needs to complete challenges
    // ============================================================================

    const response = await this.challengeHelper.determineAuthResponse({
      user: savedUser,
      config: this.config,
      deviceToken: clientInfo.deviceToken,
      // Marks the whole signup flow so mfa.grace.skipForSignup can defer MFA setup
      isSignup: true,
    });

    if (response.challengeName) {
      this.logger?.log?.(`Challenge required for user ${savedUser.sub}: ${response.challengeName}`);
    } else {
      this.logger?.log?.(`Signup successful - tokens issued for: ${dto.email}`);
    }

    return response;
  }

  // ============================================================================
  // User Login
  // ============================================================================
  /**
   * Log in a user with identifier (email, username, or phone) and password.
   *
   * Handles client/device context, login hooks, lockout checks, audit logging, password verification,
   * and challenge flow (MFA/verification) if required.
   *
   * @param dto - Login credentials (identifier and password)
   * @returns Authentication response containing challenge details if required, or tokens on success
   * @throws {NAuthException} On login failure, forbidden access, or account lockout
   *
   * @example
   * ```typescript
   * const res = await authService.login({ identifier: 'user@email.com', password: 'Pass123!' });
   * if (res.challengeName) {
   *   // prompt user for verification code
   * }
   * ```
   */
  async login(dto: LoginDTO): Promise<AuthResponseDTO> {
    // Ensure DTO is validated (supports direct usage without framework validation)
    dto = await ensureValidatedDto(LoginDTO, dto);

    // Resolve hybrid-policy refresh TTL once and publish to ContextStorage so
    // AuthChallengeHelperService picks it up when minting token pairs.
    this.publishResolvedRefreshExpiresIn();

    // Get client info from request context (transparent!)
    const clientInfo = this.clientInfoService.get();
    const fireAndForget = this.config.auditLogs?.fireAndForget === true;
    const identifierType = this.config.login?.identifierType;

    this.logger?.log?.(`Login attempt for: ${dto.identifier}`);
    this.logger?.debug?.(
      `Login details: { identifier: ${dto.identifier}, ip: ${clientInfo.ipAddress}, deviceToken: ${clientInfo.deviceToken ? 'present' : 'none'} }`,
    );

    // ============================================================================
    // Validate reCAPTCHA token if enabled (fail fast before expensive operations)
    // ============================================================================
    await this.helpers.validateRecaptchaIfNeeded(dto.recaptchaToken, clientInfo.ipAddress, 'login');

    // Check IP-based account lockout
    if (this.config.lockout?.enabled) {
      const clientInfo = this.clientInfoService.get();
      const ipAddress = clientInfo.ipAddress;

      if (ipAddress) {
        this.logger?.debug?.(`Checking IP lockout status for: ${ipAddress}`);
        const isLocked = await this.accountLockoutStorage.isAccountLocked(ipAddress);
        if (isLocked) {
          this.logger?.warn?.(`Login blocked - IP locked: ${ipAddress}`);
          await this.helpers.recordLoginAttempt(dto.identifier, false, 'ip_locked');

          // ============================================================================
          // Audit: Record blocked login (IP locked)
          // ============================================================================
          // We do not have a resolved user yet because IP lockout happens before the normal
          // identifier validation + user lookup. Resolve it here to avoid passing a non-UUID
          // (email/username/phone) into a `sub` field.
          const userForAudit = await this.helpers.findUserByIdentifier(dto.identifier, identifierType);
          if (fireAndForget) {
            if (userForAudit?.id) {
              this.auditService
                ?.recordEvent({
                  userId: userForAudit.id,
                  eventType: AuthAuditEventType.LOGIN_BLOCKED,
                  eventStatus: 'FAILURE',
                  authMethod: 'password',
                  reason: 'ip_locked',
                  description: 'Login blocked - IP address locked due to too many failed attempts',
                  metadata: {
                    identifier: dto.identifier,
                    identifierType: identifierType || null,
                  },
                })
                .catch((err) => {
                  const errorMessage = err instanceof Error ? err.message : 'Unknown error';
                  this.logger?.error?.(
                    `Failed to record LOGIN_BLOCKED audit event (fire-and-forget): ${errorMessage}`,
                    {
                      error: err,
                      identifier: dto.identifier,
                    },
                  );
                });
            }
          } else {
            try {
              if (userForAudit?.id) {
                await this.auditService?.recordEvent({
                  userId: userForAudit.id,
                  eventType: AuthAuditEventType.LOGIN_BLOCKED,
                  eventStatus: 'FAILURE',
                  authMethod: 'password',
                  reason: 'ip_locked',
                  description: 'Login blocked - IP address locked due to too many failed attempts',
                  metadata: {
                    identifier: dto.identifier,
                    identifierType: identifierType || null,
                  },
                });
              }
            } catch (auditError) {
              const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
              this.logger?.error?.(`Failed to record LOGIN_BLOCKED audit event (IP locked): ${errorMessage}`, {
                error: auditError,
              });
            }
          }

          throw new NAuthException(
            AuthErrorCode.RATE_LIMIT_LOGIN,
            'Too many failed attempts from this IP. Please try again later.',
          );
        }
      }
    }

    // ============================================================================
    // Validate identifier type based on configuration
    // ============================================================================
    if (identifierType) {
      this.logger?.debug?.(`Validating identifier type for: ${dto.identifier}, allowed type: ${identifierType}`);
      const isValidIdentifier = this.helpers.validateIdentifierType(dto.identifier, identifierType);
      if (!isValidIdentifier) {
        this.logger?.warn?.(
          `Login rejected - identifier type mismatch. Identifier: ${dto.identifier}, Required: ${identifierType}`,
        );
        await this.helpers.handleFailedLogin(dto.identifier, 'identifier_type_mismatch');
        throw new NAuthException(
          AuthErrorCode.INVALID_CREDENTIALS,
          `Login with this identifier type is not allowed. Expected: ${identifierType}`,
        );
      }
    }

    // Find user by email, username, or phone (filtered by identifierType config)
    this.logger?.debug?.(`Finding user by identifier: ${dto.identifier}`);
    const user = await this.helpers.findUserByIdentifier(dto.identifier, identifierType);

    // SECURITY CRITICAL: Always hash password even when user doesn't exist
    // This ensures constant-time response to prevent user enumeration via timing attacks
    const hashToVerify = user?.passwordHash || DUMMY_ARGON2_HASH;

    // Verify password (takes ~200-300ms regardless of user existence)
    this.logger?.debug?.('Verifying password');
    const isPasswordValid = await this.passwordService.verifyPassword(dto.password, hashToVerify);

    // Now check all conditions AFTER password verification (constant time achieved)
    if (!user || !user.passwordHash || !isPasswordValid) {
      this.logger?.warn?.(`Login failed - invalid credentials for: ${dto.identifier}`);
      await this.helpers.handleFailedLogin(dto.identifier, 'invalid_credentials');

      // ============================================================================
      // Audit: Record failed login
      // ============================================================================
      if (user) {
        if (fireAndForget) {
          this.auditService
            ?.recordEvent({
              userId: user.id,
              eventType: AuthAuditEventType.LOGIN_FAILED,
              eventStatus: 'FAILURE',
              authMethod: 'password',
              reason: 'invalid_credentials',
              description: 'Invalid password or user not found',
            })
            .catch((err) => {
              const errorMessage = err instanceof Error ? err.message : 'Unknown error';
              this.logger?.error?.(`Failed to record LOGIN_FAILED audit event (fire-and-forget): ${errorMessage}`, {
                error: err,
                userId: user.id,
                sub: user.sub,
              });
            });
        } else {
          try {
            await this.auditService?.recordEvent({
              userId: user.id,
              eventType: AuthAuditEventType.LOGIN_FAILED,
              eventStatus: 'FAILURE',
              authMethod: 'password',
              reason: 'invalid_credentials',
              description: 'Invalid password or user not found',
            });
          } catch (auditError) {
            const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
            this.logger?.error?.(`Failed to record LOGIN_FAILED audit event: ${errorMessage}`, {
              error: auditError,
              userId: user?.id,
            });
          }
        }
      }

      // Provide helpful error if user exists but has no password (social-only account)
      if (user && !user.passwordHash && user.socialProviders && user.socialProviders.length > 0) {
        const provider = user.socialProviders[0];
        const providerName = provider.charAt(0).toUpperCase() + provider.slice(1);
        throw new NAuthException(
          AuthErrorCode.INVALID_CREDENTIALS,
          `Invalid credentials - use your ${providerName} account`,
          {
            suggestedProvider: providerName,
          },
        );
      }

      throw new NAuthException(AuthErrorCode.INVALID_CREDENTIALS, 'Invalid credentials');
    }

    // ============================================================================
    // Account Lock Check (Admin Disabled / Rate Limit Lockout)
    // ============================================================================
    // Check if account is permanently locked (lockedUntil = NULL) or temporarily locked (lockedUntil > now)
    if (user.isLocked) {
      const now = new Date();
      const isPermanentlyLocked = user.lockedUntil === null;
      const isTemporarilyLocked = user.lockedUntil && new Date(user.lockedUntil) > now;

      if (isPermanentlyLocked || isTemporarilyLocked) {
        const lockReason = user.lockReason || 'Account is locked';
        this.logger?.warn?.(
          `Login blocked - account locked for user: ${user.email} (sub: ${user.sub}). Reason: ${lockReason}`,
        );

        // Record blocked login attempt
        await this.helpers.recordLoginAttempt(dto.identifier, false, 'account_locked');

        // ============================================================================
        // Audit: Record blocked login (account locked)
        // ============================================================================
        if (fireAndForget) {
          this.auditService
            ?.recordEvent({
              userId: user.id,
              eventType: AuthAuditEventType.LOGIN_BLOCKED,
              eventStatus: 'FAILURE',
              authMethod: 'password',
              reason: 'account_locked',
              description: `Login blocked - account locked: ${lockReason}`,
              metadata: {
                lockReason: user.lockReason,
                lockedAt: user.lockedAt,
                lockedUntil: user.lockedUntil,
                isPermanent: isPermanentlyLocked,
              },
            })
            .catch((err) => {
              const errorMessage = err instanceof Error ? err.message : 'Unknown error';
              this.logger?.error?.(`Failed to record LOGIN_BLOCKED audit event (fire-and-forget): ${errorMessage}`, {
                error: err,
                userId: user.id,
                sub: user.sub,
              });
            });
        } else {
          try {
            await this.auditService?.recordEvent({
              userId: user.id,
              eventType: AuthAuditEventType.LOGIN_BLOCKED,
              eventStatus: 'FAILURE',
              authMethod: 'password',
              reason: 'account_locked',
              description: `Login blocked - account locked: ${lockReason}`,
              metadata: {
                lockReason: user.lockReason,
                lockedAt: user.lockedAt,
                lockedUntil: user.lockedUntil,
                isPermanent: isPermanentlyLocked,
              },
            });
          } catch (auditError) {
            const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
            this.logger?.error?.(`Failed to record LOGIN_BLOCKED audit event (account locked): ${errorMessage}`, {
              error: auditError,
              userId: user.id,
            });
          }
        }

        throw new NAuthException(AuthErrorCode.ACCOUNT_LOCKED, lockReason, {
          lockReason: user.lockReason,
          lockedAt: user.lockedAt,
          lockedUntil: user.lockedUntil,
          isPermanent: isPermanentlyLocked,
        });
      } else {
        // Account was temporarily locked but lock has expired - unlock it
        this.logger?.debug?.(`Account lock expired for user: ${user.email} (sub: ${user.sub}), unlocking account`);
        user.isLocked = false;
        user.lockReason = null;
        user.lockedAt = null;
        user.lockedUntil = null;
        // Write only the lock columns. Saving the whole entity would write back every other
        // field as it was before the password was verified, undoing anything changed since.
        await this.userRepository.update(user.id, {
          isLocked: false,
          lockReason: null,
          lockedAt: null,
          lockedUntil: null,
        });
      }
    }

    // ============================================================================
    // Password Expiry Check
    // ============================================================================
    const expiryDays = this.config.password?.expiryDays;
    if (expiryDays && expiryDays > 0 && user.passwordChangedAt) {
      const expiryDate = new Date(user.passwordChangedAt);
      expiryDate.setDate(expiryDate.getDate() + expiryDays);
      const now = new Date();

      if (now > expiryDate) {
        this.logger?.warn?.(
          `Password expired for user: ${user.sub}. Changed: ${user.passwordChangedAt}, Expiry: ${expiryDate}`,
        );

        // Force password change by setting mustChangePassword flag
        await this.userRepository.update(user.id, {
          mustChangePassword: true,
        });
        // Update in-memory user reference to include mustChangePassword
        user.mustChangePassword = true;

        // Check challenges - FORCE_CHANGE_PASSWORD will be included
        const response = await this.challengeHelper.determineAuthResponse({
          user,
          config: this.config,
          deviceToken: clientInfo.deviceToken,
          isSocialLogin: false,
        });
        await this.assertPasswordStillCurrent(user, dto.identifier, response);

        if (response.challengeName) {
          this.logger?.warn?.(
            `Login blocked - password expired, challenge: ${response.challengeName} for ${dto.identifier}`,
          );
          return response;
        }
      }
    }

    // ============================================================================
    // Audit: Record login attempt for successful password verification
    // ============================================================================
    // Record LOGIN_ATTEMPT for all successful password verifications
    // IMPORTANT: Always await this to ensure correct chronological order before risk assessment
    try {
      await this.auditService?.recordEvent({
        userId: user.id,
        eventType: AuthAuditEventType.LOGIN_ATTEMPT,
        eventStatus: 'INFO',
        authMethod: 'password',
        description: 'Password verification successful',
      });
    } catch (auditError) {
      // Non-blocking: Log but continue even if audit fails
      const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
      this.logger?.error?.(`Failed to record LOGIN_ATTEMPT audit event: ${errorMessage}`, {
        error: auditError,
        userId: user.id,
      });
    }

    // ============================================================================
    // Challenge System: Determine authentication response using state machine
    // ============================================================================
    // All challenge determination is now handled by state machine in determineAuthResponse
    // This replaces the old determinePendingChallenges and checkMFARequirement methods

    const response = await this.challengeHelper.determineAuthResponse({
      user,
      config: this.config,
      deviceToken: clientInfo.deviceToken,
      isSocialLogin: false,
    });

    // The password was checked against a row read before the (slow) hash verification.
    // Now that a session or challenge exists for it, confirm it is still the account's password.
    await this.assertPasswordStillCurrent(user, dto.identifier, response);

    // If challenge is required, record login attempt and return challenge
    if (response.challengeName) {
      const reasonMap: Record<AuthChallenge, string> = {
        [AuthChallenge.VERIFY_EMAIL]: 'verification_required',
        [AuthChallenge.VERIFY_PHONE]: 'verification_required',
        [AuthChallenge.MFA_SETUP_REQUIRED]: 'mfa_setup_required',
        [AuthChallenge.FORCE_CHANGE_PASSWORD]: 'password_change_required',
        [AuthChallenge.MFA_REQUIRED]: 'mfa_required',
      };

      this.logger?.warn?.(
        `Login blocked - pending challenge: ${response.challengeName} for ${dto.identifier} (sub: ${user.sub})`,
      );
      await this.helpers.recordLoginAttempt(
        dto.identifier,
        false,
        reasonMap[response.challengeName] || 'challenge_required',
        user.id,
      );

      return response;
    }

    // If response already has tokens (session was created by challenge helper), return it
    // This prevents duplicate session creation
    if (response.accessToken && response.refreshToken) {
      this.logger?.debug?.(
        `Login successful - session already created by challenge helper for ${dto.identifier} (sub: ${user.sub})`,
      );

      // Record successful login attempt
      await this.helpers.recordLoginAttempt(dto.identifier, true, undefined, user.id);
      this.logger?.log?.(`Login successful for: ${dto.identifier} (sub: ${user.sub}) from ${clientInfo.ipAddress}`);

      // Update user last login info
      await this.userRepository.update(user.id, {
        lastLoginAt: new Date(),
        lastLoginIp: clientInfo.ipAddress,
        failedLoginAttempts: 0,
      });

      // Reset IP-based failed attempts on successful login
      if (this.config.lockout?.enabled && this.config.lockout.resetOnSuccess) {
        const ipAddress = clientInfo.ipAddress;
        if (ipAddress) {
          this.logger?.debug?.(`Resetting failed login attempts for IP: ${ipAddress}`);
          await this.accountLockoutStorage.resetFailedAttempts(ipAddress);
        }
      }

      // Extract session ID and device info from token to record audit event
      let sessionId: number | undefined;
      let deviceId: string | undefined;
      try {
        const tokenPayload = this.jwtService.decodeToken(response.accessToken);
        if (tokenPayload?.sessionId) {
          sessionId = parseInt(String(tokenPayload.sessionId), 10);
        }
        // Get deviceId from session if available
        if (sessionId) {
          const session = await this.sessionService.findById(sessionId);
          if (session && session.deviceId) {
            deviceId = session.deviceId;
          }
        }
      } catch {
        // Non-blocking: Continue without sessionId/deviceId
        this.logger?.debug?.('Failed to extract sessionId/deviceId from token for audit');
      }

      // Determine trusted device and MFA bypass status from response
      const isTrustedDevice = response.trusted || false;
      let mfaBypassed = false;
      let mfaBypassReason: 'trusted_device' | 'mfa_exempt' | null = null;
      const userEntityDebug = user as unknown as Record<string, unknown>;
      const userMfaExempt = !!userEntityDebug.mfaExempt && userEntityDebug.mfaExempt !== 'false';
      if (userMfaExempt) {
        mfaBypassed = true;
        mfaBypassReason = 'mfa_exempt';
      } else if (isTrustedDevice && this.config.mfa) {
        const enforcement = this.config.mfa.enforcement || 'OPTIONAL';
        const wouldRequireMFA =
          (enforcement === 'OPTIONAL' && user.mfaEnabled) || enforcement === 'REQUIRED' || enforcement === 'ADAPTIVE';
        if (wouldRequireMFA) {
          mfaBypassed = true;
          mfaBypassReason = 'trusted_device';
        }
      }

      // Record successful login audit event
      if (fireAndForget) {
        this.auditService
          ?.recordEvent({
            userId: user.id,
            eventType: AuthAuditEventType.LOGIN_SUCCESS,
            eventStatus: 'SUCCESS',
            sessionId: sessionId || undefined,
            deviceId: deviceId || undefined,
            authMethod: 'password',
            metadata: { trustedDevice: isTrustedDevice, mfaBypassed, mfaBypassReason },
          })
          .catch((err) => {
            const errorMessage = err instanceof Error ? err.message : 'Unknown error';
            this.logger?.error?.(`Failed to record LOGIN_SUCCESS audit event (fire-and-forget): ${errorMessage}`, {
              error: err,
              userId: user.id,
              sub: user.sub,
            });
          });
      } else {
        try {
          await this.auditService?.recordEvent({
            userId: user.id,
            eventType: AuthAuditEventType.LOGIN_SUCCESS,
            eventStatus: 'SUCCESS',
            sessionId: sessionId || undefined,
            deviceId: deviceId || undefined,
            authMethod: 'password',
            metadata: { trustedDevice: isTrustedDevice, mfaBypassed, mfaBypassReason },
          });
        } catch (auditError) {
          const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
          this.logger?.error?.(`Failed to record LOGIN_SUCCESS audit event: ${errorMessage}`, {
            error: auditError,
            userId: user.id,
          });
        }
      }

      return response;
    }

    // ============================================================================
    // Audit: Record successful login with trusted device and MFA bypass metadata
    // ============================================================================
    // Check trusted device status before determining MFA bypass
    let isTrustedDevice = false;
    if (
      this.config.mfa?.rememberDevices &&
      this.config.mfa?.rememberDevices !== 'never' &&
      this.trustedDeviceService &&
      clientInfo.deviceToken
    ) {
      isTrustedDevice = await this.trustedDeviceService.isDeviceTrusted(clientInfo.deviceToken, user.id, user);
    }

    // MFA bypass determination
    let mfaBypassed = false;
    let mfaBypassReason: 'trusted_device' | 'mfa_exempt' | null = null;

    // Check if user is exempt from MFA
    const userEntityDebug = user as unknown as Record<string, unknown>;
    const userMfaExempt = !!userEntityDebug.mfaExempt && userEntityDebug.mfaExempt !== 'false';

    // Determine if MFA was bypassed
    // MFA is bypassed if:
    // 1. No challenge was returned (meaning MFA was skipped)
    // 2. Either:
    //    a. Device is trusted AND bypassMFAForTrustedDevices is enabled (trusted device bypass)
    //    b. User has mfaExempt = true (MFA exemption bypass)
    if (!response.challengeName && this.config.mfa) {
      const enforcement = this.config.mfa.enforcement || 'OPTIONAL';
      // MFA would be required if:
      // - OPTIONAL enforcement AND user has MFA enabled, OR
      // - REQUIRED/ADAPTIVE enforcement (regardless of user.mfaEnabled for REQUIRED)
      const wouldRequireMFA =
        (enforcement === 'OPTIONAL' && user.mfaEnabled) || enforcement === 'REQUIRED' || enforcement === 'ADAPTIVE';

      if (wouldRequireMFA) {
        // Check if bypassed due to trusted device
        if (
          isTrustedDevice &&
          this.config.mfa.bypassMFAForTrustedDevices === true &&
          enforcement !== 'ADAPTIVE' && // Adaptive MFA could bypass it anyway if device is trusted but requires different logging
          !userMfaExempt
        ) {
          mfaBypassed = true;
          mfaBypassReason = 'trusted_device';
          this.logger?.debug?.(`MFA bypassed for trusted device - user ${user.sub}`);
        }
      }

      // Always check exemption status (independent of wouldRequireMFA)
      // User may be exempt even if they haven't enabled MFA yet
      if (userMfaExempt && !mfaBypassed) {
        mfaBypassed = true;
        mfaBypassReason = 'mfa_exempt';
        this.logger?.debug?.(`MFA bypassed due to exemption - user ${user.sub}`);
      }
    }

    // MFA challenge is already handled by determineAuthResponse above
    // If response.challengeName is set, it was already returned

    // Check if user is active (should never happen with new signups, but keep for legacy accounts)
    if (!user.isActive) {
      this.logger?.warn?.(`Login failed - account inactive: ${dto.identifier} (sub: ${user.sub})`);
      await this.helpers.recordLoginAttempt(dto.identifier, false, 'account_inactive', user.id);

      // ============================================================================
      // Audit: Record blocked login (account inactive)
      // ============================================================================
      try {
        await this.auditService?.recordEvent({
          userId: user.id,
          eventType: AuthAuditEventType.LOGIN_BLOCKED,
          eventStatus: 'FAILURE',
          authMethod: 'password',
          reason: 'account_inactive',
          description: 'Login blocked - account is inactive',
          // Client info automatically included from context
        });
      } catch (auditError) {
        // Non-blocking: Log but continue
        const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
        this.logger?.error?.(`Failed to record LOGIN_BLOCKED audit event (account inactive): ${errorMessage}`, {
          error: auditError,
          userId: user.id,
        });
      }

      throw new NAuthException(AuthErrorCode.ACCOUNT_INACTIVE, 'Account is inactive. Please contact support.');
    }

    // Reset IP-based failed attempts on successful login
    if (this.config.lockout?.enabled && this.config.lockout.resetOnSuccess) {
      const ipAddress = clientInfo.ipAddress;

      if (ipAddress) {
        this.logger?.debug?.(`Resetting failed login attempts for IP: ${ipAddress}`);
        await this.accountLockoutStorage.resetFailedAttempts(ipAddress);
      }
    }

    // ============================================================================
    // Generate Device ID Server-Side (Security: Never accept from client)
    // ============================================================================

    // Always generate device ID server-side (no client input accepted)
    // This device ID is used for session tracking, not for trusted device feature
    // Trusted devices use separate deviceToken (generated after MFA verification)
    const validatedDeviceId = crypto.randomUUID();
    this.logger?.debug?.(`Generated server-side deviceId: ${validatedDeviceId}`);

    // Generate token family for rotation tracking
    const tokenFamily = this.jwtService.generateTokenFamily();

    // ============================================================================
    // Single Session Mode: Revoke other sessions if disallowMultipleSessions is enabled
    // ============================================================================
    if (this.config.session?.disallowMultipleSessions) {
      this.logger?.debug?.(`Single session mode enabled - revoking other sessions for user: ${user.sub}`);
      const revokedCount = await this.sessionService.revokeAllUserSessions(user.id, 'Login from new session');
      if (revokedCount > 0) {
        this.logger?.log?.(`Revoked ${revokedCount} other active session(s) for user: ${user.sub}`);
      }
    }

    // Atomically create session and persist token hashes
    this.logger?.debug?.(`Creating login session for user: ${user.sub}`);
    const atomic = await this.sessionService.createSessionAtomic(
      {
        userId: user.id,
        tokenFamily,
        deviceId: validatedDeviceId,
        deviceName: dto.deviceName,
        deviceType: dto.deviceType,
        // Client info (ipAddress, ipCountry, ipCity, userAgent) automatically extracted from ClientInfoService
        isTrustedDevice,
        expiresAt: this.sessionService.getSessionExpirationDate(),
        authMethod: 'password',
      },
      async (sessionId) => {
        const pair = await this.jwtService.generateTokenPair({
          userId: user.sub,
          email: user.email,
          sessionId: sessionId.toString(),
          tokenFamily,
          refreshExpiresIn: this.resolveRefreshExpiresInForRequest(),
        });
        return {
          accessTokenHash: this.jwtService.hashToken(pair.accessToken),
          refreshTokenHash: this.jwtService.hashToken(pair.refreshToken),
          extra: pair,
        };
      },
    );
    const session = atomic.session;
    const tokens = atomic.extra!;
    this.logger?.debug?.(`Session created: ${session.id}`);
    await this.assertPasswordStillCurrent(user, dto.identifier, { accessToken: tokens.accessToken });

    // Update user last login info - use internal id for update
    await this.userRepository.update(user.id, {
      lastLoginAt: new Date(),
      lastLoginIp: clientInfo.ipAddress,
      failedLoginAttempts: 0,
    });

    // Record successful login attempt - use internal id
    await this.helpers.recordLoginAttempt(dto.identifier, true, undefined, user.id);
    this.logger?.log?.(`Login successful for: ${dto.identifier} (sub: ${user.sub}) from ${clientInfo.ipAddress}`);

    // ============================================================================
    // Audit: Record successful login with trusted device and MFA bypass metadata
    // ============================================================================
    if (fireAndForget) {
      this.auditService
        ?.recordEvent({
          userId: user.id,
          eventType: AuthAuditEventType.LOGIN_SUCCESS,
          eventStatus: 'SUCCESS',
          sessionId: session.id,
          deviceId: validatedDeviceId || undefined,
          authMethod: 'password',
          metadata: { trustedDevice: isTrustedDevice, mfaBypassed, mfaBypassReason },
        })
        .catch((err) => {
          const errorMessage = err instanceof Error ? err.message : 'Unknown error';
          this.logger?.error?.(`Failed to record LOGIN_SUCCESS audit event (fire-and-forget): ${errorMessage}`, {
            error: err,
            userId: user.id,
            sub: user.sub,
          });
        });
    } else {
      try {
        await this.auditService?.recordEvent({
          userId: user.id,
          eventType: AuthAuditEventType.LOGIN_SUCCESS,
          eventStatus: 'SUCCESS',
          sessionId: session.id,
          deviceId: validatedDeviceId || undefined,
          authMethod: 'password',
          metadata: { trustedDevice: isTrustedDevice, mfaBypassed, mfaBypassReason },
        });
      } catch (auditError) {
        const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
        this.logger?.error?.(`Failed to record LOGIN_SUCCESS audit event: ${errorMessage}`, {
          error: auditError,
          userId: user.id,
        });
      }
    }

    // ============================================================================
    // Lifecycle Hook: afterLogin (TODO: Implement provider-based hook)
    // ============================================================================
    // TODO: Implement provider-based hook for afterLogin
    // await this.hookRegistry.executeAfterLogin(user, session);

    // ============================================================================
    // Trusted Device Token Management (Remember Device Feature)
    // ============================================================================
    let deviceToken: string | undefined;
    let isTrusted = false;

    if (this.config.mfa?.rememberDevices && this.config.mfa?.rememberDevices !== 'never' && this.trustedDeviceService) {
      const rememberDevicesMode = this.config.mfa.rememberDevices;

      // Check if device is already trusted
      if (clientInfo.deviceToken) {
        isTrusted = await this.trustedDeviceService.isDeviceTrusted(clientInfo.deviceToken, user.id, user);
        if (isTrusted) {
          deviceToken = clientInfo.deviceToken; // Reuse existing token
          this.logger?.debug?.(`Device already trusted for user ${user.sub}`);
        }
      }

      // Auto-trust mode: Create device token automatically if not already trusted
      if (rememberDevicesMode === 'always' && !isTrusted) {
        try {
          deviceToken = await this.trustedDeviceService.createTrustedDevice(
            user.id,
            dto.deviceName || clientInfo.deviceName,
            dto.deviceType || clientInfo.deviceType,
            clientInfo.ipAddress,
            clientInfo.userAgent,
            clientInfo.platform,
            clientInfo.browser,
          );
          isTrusted = true;
          this.logger?.debug?.(`Auto-created trusted device token for user ${user.sub} (always mode)`);
        } catch (error) {
          // Non-blocking: Log but continue without device token
          const errorMessage = error instanceof Error ? error.message : 'Unknown error';
          this.logger?.warn?.(`Failed to create trusted device token: ${errorMessage}`, { error });
        }
      }
      // user_opt_in mode: Don't create token here - user must call trust-device endpoint
      // isTrusted flag is already set above if device token exists and is valid
    }

    // Decode tokens to get expiry times
    const accessTokenValidation = await this.jwtService.validateAccessToken(tokens.accessToken);
    const refreshTokenValidation = await this.jwtService.validateRefreshToken(tokens.refreshToken);

    // Return sanitized user object with expiry timestamps
    // Note: deviceToken inclusion in response body is handled by CookieTokenInterceptor
    // which checks route-level @TokenDelivery decorator and global config
    // to decide whether to set as cookie and/or strip from body
    const authResponse: AuthResponseDTO = {
      user: toAuthResponseUser(user),
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      accessTokenExpiresAt: accessTokenValidation.payload?.exp || 0,
      refreshTokenExpiresAt: refreshTokenValidation.payload?.exp || 0,
      authMethod: 'password',
      trusted: isTrusted, // Include trusted flag so frontend knows if device is already trusted
      // Include deviceToken - CookieTokenInterceptor will handle cookie/stripping based on @TokenDelivery decorator
      deviceToken,
    };
    return authResponse;
  }

  /**
   * Complete an authentication challenge using the provided response data.
   *
   * Handles all challenge types (email verification, phone verification, MFA, password change, MFA setup).
   * Validates the session, challenge type, and parameters, and returns the result (tokens or next challenge).
   *
   * @param responseData - Data for responding to the challenge
   * @returns The authentication response (tokens or next challenge requirement)
   * @throws {NAuthException} If validation fails or the challenge type is unknown
   *
   * @example
   * ```typescript
   * // Example for email verification:
   * const dto = Object.assign(new RespondChallengeDTO(), {
   *   session: 'session-token',
   *   type: 'VERIFY_EMAIL',
   *   code: '123456',
   * });
   * await authService.respondToChallenge(dto);
   * ```
   */
  async respondToChallenge(dto: RespondChallengeDTO): Promise<AuthResponseDTO> {
    // Ensure DTO is validated (supports direct usage without framework validation)
    dto = await ensureValidatedDto(RespondChallengeDTO, dto);

    // Resolve hybrid-policy refresh TTL once and publish to ContextStorage so
    // AuthChallengeHelperService picks it up when minting token pairs.
    this.publishResolvedRefreshExpiresIn();

    const responseData = dto as ChallengeResponseData;
    const { session, type } = responseData;
    const requestTrace = `${Date.now()}-${Math.random().toString(36).substring(7)}`;

    this.logger?.log?.(
      `[${requestTrace}] Challenge response received: type=${type}, session=${session?.substring(0, 8)}...`,
    );

    // Validate session and get challenge type
    const challengeSession = await this.challengeService.validateSession(session);

    // Validate response matches expected challenge
    this.helpers.validateChallengeTypeMatch(challengeSession.challengeName, type);

    // Validate parameters for this challenge type
    // TODO: Later check if we can use classvalidator to replicate the logic of DTO validation centrally
    this.helpers.validateChallengeParams(type, responseData);

    // The account as it stands now, before the handler changes it
    const userBefore = challengeSession.user ? { ...challengeSession.user } : undefined;

    // While the account's email is unproven it can be claimed at any moment. Naming it here lets
    // what the handler writes (a new password, an MFA device) be rolled back if that happens
    // mid-write. Answering VERIFY_EMAIL is itself what proves the email.
    if (userBefore && !userBefore.isEmailVerified && type !== 'VERIFY_EMAIL' && ContextStorage.getStore()) {
      ContextStorage.set(CHALLENGE_UNPROVEN_ACCOUNT, userBefore.id);
    }

    const response = await this.answerChallenge(type, challengeSession, responseData);
    await this.assertNotClaimedMeanwhile(userBefore, type, response);
    return response;
  }

  /**
   * Hand a challenge response to the handler for its type.
   *
   * @param type - Challenge type, already checked against the session
   * @param challengeSession - The validated challenge session
   * @param responseData - The caller's response
   * @returns Tokens, or the next challenge
   * @throws {NAuthException} VALIDATION_FAILED for a challenge type that does not exist
   */
  private async answerChallenge(
    type: ChallengeResponseData['type'],
    challengeSession: IChallengeSession,
    responseData: ChallengeResponseData,
  ): Promise<AuthResponseDTO> {
    // Handle challenge based on type
    switch (type) {
      case 'VERIFY_EMAIL':
        return await this.helpers.handleVerifyEmail(challengeSession, (responseData as VerifyEmailResponse).code);

      case 'VERIFY_PHONE':
        return await this.helpers.handleVerifyPhone(
          challengeSession,
          responseData as VerifyPhoneResponse | CollectPhoneResponse,
        );

      case 'MFA_REQUIRED':
        return await this.helpers.handleMFAVerification(
          challengeSession,
          responseData as VerifyMFACodeResponse | VerifyMFAPasskeyResponse,
          this.mfaService,
          this.trustedDeviceService,
          this.auditService,
        );

      case 'FORCE_CHANGE_PASSWORD':
        return await this.helpers.handleForceChangePassword(
          challengeSession,
          (responseData as ForceChangePasswordResponse).newPassword,
          this.passwordService,
          this.auditService,
        );

      case 'MFA_SETUP_REQUIRED':
        return await this.helpers.handleMFASetup(
          challengeSession,
          responseData as MFASetupResponse,
          this.mfaService,
          this.auditService,
        );

      default:
        throw new NAuthException(AuthErrorCode.VALIDATION_FAILED, `Unknown challenge type: ${type}`);
    }
  }

  /**
   * Resend verification code for current challenge
   *
   * Determines the challenge type from the session and resends the appropriate code:
   * - VERIFY_EMAIL: Resends email verification code
   * - VERIFY_PHONE: Resends SMS verification code
   * - MFA_REQUIRED: Resends MFA code (for SMS MFA)
   *
   * Rate limits are enforced internally by the verification services.
   *
   * @param dto - Resend code request with challenge session token
   * @returns Destination info (masked email/phone)
   * @throws {NAuthException} INVALID_CHALLENGE_SESSION | RATE_LIMIT_* | VALIDATION_FAILED
   *
   * @example
   * ```typescript
   * const result = await authService.resendCode({ session: 'challenge-token' });
   * // Returns: { destination: 'u***r@example.com' }
   * ```
   */
  async resendCode(dto: ResendCodeDTO): Promise<ResendCodeResponseDTO> {
    // Ensure DTO is validated (supports direct usage without framework validation)
    dto = await ensureValidatedDto(ResendCodeDTO, dto);

    this.logger?.debug?.(`Resending verification code: session=${dto.session}`);

    // Validate session (session must be valid to resend)
    const challengeSession = await this.challengeService.validateSession(dto.session);

    // Get user from session
    const user = challengeSession.user;
    if (!user) {
      throw new NAuthException(AuthErrorCode.VALIDATION_FAILED, 'Challenge session has no associated user');
    }

    // Handle based on challenge type
    switch (challengeSession.challengeName) {
      case AuthChallenge.VERIFY_EMAIL: {
        // Resend email verification
        // Pass challengeSessionId to ensure new token is linked to this challenge session
        const resendDto = Object.assign(new ResendVerificationEmailDTO(), {
          sub: user.sub,
          challengeSessionId: challengeSession.id,
        });
        await this.emailVerificationService.resendVerificationEmail(resendDto);
        const maskedEmail = this.helpers.maskEmail(user.email);
        this.logger?.debug?.(`Email verification code resent: user=${user.sub}, email=${maskedEmail}`);
        return { destination: maskedEmail };
      }

      case AuthChallenge.VERIFY_PHONE: {
        // Check if phone already collected
        if (!user.phone) {
          throw new NAuthException(
            AuthErrorCode.VALIDATION_FAILED,
            'Phone number not yet provided. Submit phone number first.',
          );
        }

        if (!this.phoneVerificationService) {
          throw new NAuthException(AuthErrorCode.INTERNAL_ERROR, 'Phone verification service is not available');
        }

        // Resend SMS verification
        const resendDto = Object.assign(new ResendVerificationSMSDTO(), { sub: user.sub });
        await this.phoneVerificationService.resendVerificationSMS(resendDto);
        const maskedPhone = this.helpers.maskPhone(user.phone);
        this.logger?.debug?.(`Phone verification code resent: user=${user.sub}, phone=${maskedPhone}`);
        return { destination: maskedPhone };
      }

      case AuthChallenge.MFA_REQUIRED: {
        // For MFA, we need to know which method is being used
        // Method is stored in metadata when challenge is created (see auth-challenge-helper.service.ts line 403)
        // Note: challengeParameters is never populated - only metadata is used
        const metadata = challengeSession.metadata as { method?: string };
        const method = metadata?.method;

        if (!method) {
          throw new NAuthException(
            AuthErrorCode.VALIDATION_FAILED,
            'Cannot resend MFA code: method not specified in session',
          );
        }

        // SMS and Email MFA support resending codes
        if (method === 'sms' || method === 'email') {
          // For SMS, use phone verification service directly to pass challengeSessionId
          if (method === 'sms' && this.phoneVerificationService) {
            const smsDto = Object.assign(new SendVerificationSMSDTO(), {
              sub: user.sub,
              skipAlreadyVerifiedCheck: true,
              challengeSessionId: challengeSession.id, // Link resend code to this challenge session
            });
            await this.phoneVerificationService.sendVerificationSMS(smsDto);
            this.logger?.debug?.(`SMS MFA code resent: user=${user.sub}`);
            // Get masked phone from user or device
            const maskedPhone = user.phone ? this.helpers.maskPhone(user.phone) : '***-***-****';
            return { destination: maskedPhone };
          }

          // For Email, use email verification service directly to pass challengeSessionId
          if (method === 'email' && this.emailVerificationService) {
            const emailDto = Object.assign(new SendVerificationEmailDTO(), {
              sub: user.sub,
              skipAlreadyVerifiedCheck: true, // Skip "already verified" check for MFA
              challengeSessionId: challengeSession.id, // Link resend code to this challenge session
            });
            await this.emailVerificationService.sendMFAEmailCode(emailDto);
            this.logger?.debug?.(`Email MFA code resent: user=${user.sub}`);
            const maskedEmail = user.email ? this.helpers.maskEmail(user.email) : 'u***r@example.com';
            return { destination: maskedEmail };
          }

          // Fallback to provider if services not available (shouldn't happen)
          if (!this.mfaService) {
            throw new NAuthException(AuthErrorCode.INTERNAL_ERROR, 'MFA service is not available');
          }

          const provider = this.mfaService.getProvider(method);

          if (!provider.sendChallenge) {
            throw new NAuthException(
              AuthErrorCode.VALIDATION_FAILED,
              `${method.toUpperCase()} MFA provider does not support sending challenges`,
            );
          }

          const result = await provider.sendChallenge?.(challengeSession.id);
          this.logger?.debug?.(`${method.toUpperCase()} MFA code resent: user=${user.sub}`);

          // Provider returns masked phone or email
          return { destination: result as string };
        }

        throw new NAuthException(
          AuthErrorCode.VALIDATION_FAILED,
          `Cannot resend code for MFA method '${method}'. Only SMS and Email support code resending.`,
        );
      }

      default:
        throw new NAuthException(
          AuthErrorCode.VALIDATION_FAILED,
          `Cannot resend code for challenge type '${challengeSession.challengeName}'`,
        );
    }
  }

  /**
   * Registers the current device as trusted for the user (opt-in).
   *
   * Only available when rememberDevices is set to 'user_opt_in'. Generates and returns a trusted device token for the device associated with the current authenticated session.
   *
   * Session ID is automatically extracted from the JWT token context (via ClientInfoService), similar to how IP address and user agent are handled.
   *
   * @returns Object containing the new device token
   * @throws {NAuthException} If the feature is unavailable, service is not enabled, or session ID is not available
   *
   * @example
   * ```typescript
   * const result = await authService.trustDevice();
   * // { deviceToken: 'abc123' }
   * ```
   */
  async trustDevice(): Promise<TrustDeviceResponseDTO> {
    if (this.config.mfa?.rememberDevices !== 'user_opt_in') {
      throw new NAuthException(AuthErrorCode.FORBIDDEN, 'Trust device feature is only available in user_opt_in mode');
    }

    if (!this.trustedDeviceService) {
      throw new NAuthException(AuthErrorCode.INTERNAL_ERROR, 'Trusted device service not available');
    }

    // Get sessionId from context (automatically extracted from JWT token)
    const clientInfo = this.clientInfoService.get();
    const sessionId = clientInfo.sessionId;

    if (!sessionId) {
      throw new NAuthException(
        AuthErrorCode.SESSION_NOT_FOUND,
        'Session ID not found in request context. Ensure the request is authenticated.',
      );
    }

    // Get session to extract device info
    const session = await this.sessionService.findById(sessionId);
    if (!session || session.isRevoked) {
      throw new NAuthException(AuthErrorCode.SESSION_NOT_FOUND, 'Session not found or revoked');
    }

    // Get user
    const user = await this.userRepository.findOne({ where: { id: session.userId } });
    if (!user) {
      throw new NAuthException(AuthErrorCode.NOT_FOUND, 'User not found');
    }

    // Check if device is already trusted
    const userId = typeof user.id === 'number' ? user.id : parseInt(String(user.id), 10);
    if (clientInfo.deviceToken) {
      const isAlreadyTrusted = await this.trustedDeviceService.isDeviceTrusted(clientInfo.deviceToken, userId);
      if (isAlreadyTrusted) {
        this.logger?.debug?.(`Device already trusted for user ${user.sub}`);
        return { deviceToken: clientInfo.deviceToken };
      }
      // If device token exists but not trusted, revoke it first (may be expired/invalid)
      try {
        await this.trustedDeviceService.revokeTrustedDevice(clientInfo.deviceToken, userId);
        this.logger?.debug?.(`Revoked existing untrusted device token for user ${user.sub}`);
      } catch {
        // Non-blocking - may not exist
      }
    }

    // Create trusted device token using session device info. It only takes effect if the
    // caller is still signed in when it is written.
    const trustedDeviceService = this.trustedDeviceService;
    const deviceToken = await writeAsLiveCaller(this.userRepository, (scope) =>
      trustedDeviceService.createTrustedDevice(
        userId,
        session.deviceName || clientInfo.deviceName,
        session.deviceType || clientInfo.deviceType,
        session.ipAddress || clientInfo.ipAddress,
        session.userAgent || clientInfo.userAgent,
        clientInfo.platform,
        clientInfo.browser,
        scope,
      ),
    );

    this.logger?.log?.(`Device trusted for user ${user.sub} (user opt-in)`);

    // ============================================================================
    // Audit: Record device trust event
    // ============================================================================
    try {
      // Ensure userId is a number for audit
      const userId = typeof user.id === 'number' ? user.id : parseInt(String(user.id), 10);

      await this.auditService?.recordEvent({
        userId,
        eventType: AuthAuditEventType.DEVICE_TRUSTED,
        eventStatus: 'SUCCESS',
        // Override deviceId with the newly created device token
        deviceId: deviceToken,
        sessionId: session.id,
        description: `Device trusted by user (opt-in) - ${session.deviceName || 'Unknown device'}`,
        // Client info (deviceName, deviceType, etc.) automatically included from context
        metadata: {
          rememberDeviceDays: this.config.mfa?.rememberDeviceDays || 30,
          trustedUntil: new Date(
            Date.now() + (this.config.mfa?.rememberDeviceDays || 30) * 24 * 60 * 60 * 1000,
          ).toISOString(),
        },
      });
    } catch (auditError) {
      // Non-blocking: Log but continue
      const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
      this.logger?.error?.(`Failed to record DEVICE_TRUSTED audit event: ${errorMessage}`, {
        error: auditError,
        userId: user.id,
      });
    }

    return { deviceToken };
  }

  /**
   * Check if the current device is trusted
   *
   * Returns whether the device associated with the current authenticated session
   * is trusted. Works for both cookies mode (reads from httpOnly cookie) and
   * JSON mode (reads from X-Device-Token header).
   *
   * This endpoint validates the device token on the server side and checks:
   * - Device token exists and is valid
   * - Device token matches a trusted device record in the database
   * - Trust has not expired
   *
   * @returns Object containing the trusted status
   * @throws {NAuthException} If the session is not found or user is not authenticated
   *
   * @example
   * ```typescript
   * const result = await authService.isTrustedDevice();
   * // { trusted: true }
   * ```
   */
  async isTrustedDevice(): Promise<IsTrustedDeviceResponseDTO> {
    if (!this.trustedDeviceService) {
      // If trusted device service is not available, device is not trusted
      return { trusted: false };
    }

    // Get sessionId from context (automatically extracted from JWT token)
    const clientInfo = this.clientInfoService.get();
    const sessionId = clientInfo.sessionId;

    if (!sessionId) {
      throw new NAuthException(
        AuthErrorCode.SESSION_NOT_FOUND,
        'Session ID not found in request context. Ensure the request is authenticated.',
      );
    }

    // Get session to extract user
    const session = await this.sessionService.findById(sessionId);
    if (!session || session.isRevoked) {
      throw new NAuthException(AuthErrorCode.SESSION_NOT_FOUND, 'Session not found or revoked');
    }

    // Get user
    const user = await this.userRepository.findOne({ where: { id: session.userId } });
    if (!user) {
      throw new NAuthException(AuthErrorCode.NOT_FOUND, 'User not found');
    }

    // Check if device is trusted
    const userId = typeof user.id === 'number' ? user.id : parseInt(String(user.id), 10);
    const deviceToken = clientInfo.deviceToken;

    if (!deviceToken) {
      return { trusted: false };
    }

    const isTrusted = await this.trustedDeviceService.isDeviceTrusted(deviceToken, userId);
    return { trusted: isTrusted };
  }

  /**
   * List the current user's trusted devices.
   *
   * Expired devices are filtered out, so the result is the set of devices that can
   * currently skip MFA - the set worth showing on a "trusted devices" screen.
   *
   * @returns The caller's unexpired trusted devices, most recently used first
   * @throws {NAuthException} FORBIDDEN when not authenticated, NOT_FOUND when the user is gone
   *
   * @example
   * ```typescript
   * const { trustedDevices } = await authService.listTrustedDevices();
   * ```
   */
  async listTrustedDevices(): Promise<ListTrustedDevicesResponseDTO> {
    const user = await this.getCurrentUserRecordOrThrow();

    if (!this.trustedDeviceService) {
      return { trustedDevices: [] };
    }

    const devices = await this.trustedDeviceService.getUserTrustedDevices(user.id);
    return { trustedDevices: devices as unknown as TrustedDeviceResponseDTO[] };
  }

  /**
   * Revoke one of the current user's trusted devices.
   *
   * The device must belong to the caller; the lookup is scoped to them, so an id
   * belonging to somebody else simply does not match.
   *
   * @param dto - Request DTO carrying the device record id
   * @returns Whether a matching device was revoked
   * @throws {NAuthException} FORBIDDEN when not authenticated, NOT_FOUND when the device
   *   does not exist or is not the caller's
   *
   * @example
   * ```typescript
   * await authService.revokeTrustedDevice({ deviceId: 12 });
   * ```
   */
  async revokeTrustedDevice(dto: RevokeTrustedDeviceDTO): Promise<RevokeTrustedDeviceResponseDTO> {
    dto = await ensureValidatedDto(RevokeTrustedDeviceDTO, dto);
    const user = await this.getCurrentUserRecordOrThrow();

    if (!this.trustedDeviceService) {
      throw new NAuthException(AuthErrorCode.INTERNAL_ERROR, 'Trusted device service not available');
    }

    const revoked = await this.trustedDeviceService.revokeTrustedDeviceById(dto.deviceId, user.id);
    if (!revoked) {
      throw new NAuthException(AuthErrorCode.NOT_FOUND, 'Trusted device not found');
    }

    await this.recordTrustedDeviceRevocation(user.id, `Trusted device ${dto.deviceId} revoked by user`, {
      reason: 'user_revoked_device',
      deviceId: dto.deviceId,
    });

    return { success: true };
  }

  /**
   * Revoke every trusted device belonging to the current user.
   *
   * Every device must then satisfy MFA again on its next sign-in. Use it for the
   * "sign out everywhere / forget all devices" action.
   *
   * @returns How many devices were revoked
   * @throws {NAuthException} FORBIDDEN when not authenticated, NOT_FOUND when the user is gone
   *
   * @example
   * ```typescript
   * const { revokedCount } = await authService.revokeAllTrustedDevices();
   * ```
   */
  async revokeAllTrustedDevices(): Promise<RevokeAllTrustedDevicesResponseDTO> {
    const user = await this.getCurrentUserRecordOrThrow();

    if (!this.trustedDeviceService) {
      return { revokedCount: 0 };
    }

    const result = await this.trustedDeviceService.revokeAllTrustedDevices(user.id);

    if (result.revokedCount > 0) {
      await this.recordTrustedDeviceRevocation(
        user.id,
        `All trusted devices revoked by user (${result.revokedCount} device(s))`,
        { reason: 'user_revoked_all_devices', revokedCount: result.revokedCount, devices: result.devices },
      );
    }

    return { revokedCount: result.revokedCount };
  }

  /**
   * Resolve the authenticated caller's persisted user record.
   *
   * @returns The caller's user entity
   * @throws {NAuthException} FORBIDDEN when unauthenticated, NOT_FOUND when the record is gone
   */
  private async getCurrentUserRecordOrThrow(): Promise<IUser> {
    const currentUser = this.getCurrentUserOrThrow();
    const user = (await this.userRepository.findOne({ where: { sub: currentUser.sub } })) as IUser | null;
    if (!user) {
      throw new NAuthException(AuthErrorCode.NOT_FOUND, 'User not found');
    }
    return user;
  }

  /**
   * Record a DEVICE_UNTRUSTED audit event, best-effort.
   *
   * Auditing must never fail the revocation that triggered it - the device is already
   * gone by this point, so a failure here is logged and swallowed.
   *
   * @param userId - Internal user id the devices belonged to
   * @param description - Human-readable summary for the audit trail
   * @param metadata - Structured detail about what was revoked
   */
  private async recordTrustedDeviceRevocation(
    userId: number,
    description: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    if (!this.auditService) {
      return;
    }

    try {
      await this.auditService.recordEvent({
        userId,
        eventType: AuthAuditEventType.DEVICE_UNTRUSTED,
        eventStatus: 'SUCCESS',
        description,
        metadata,
      });
    } catch (auditError) {
      const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
      this.logger?.error?.(`Failed to record DEVICE_UNTRUSTED audit event: ${errorMessage}`, { error: auditError });
    }
  }

  /**
   * Refresh the access token using a refresh token.
   *
   * Handles secure token rotation with distributed locking, reuse detection,
   * and family revocation to prevent race conditions and replay attacks.
   *
   * @param refreshToken - The refresh token issued to the client
   * @returns Newly generated access and refresh tokens
   * @throws {NAuthException} If the session is not found, revoked, or refresh is abused
   *
   * @example
   * ```typescript
   * const tokens = await authService.refreshToken(refreshToken);
   * ```
   */
  async refreshToken(dto: RefreshTokenDTO): Promise<TokenResponse> {
    try {
      // Ensure DTO is validated (supports direct usage without framework validation)
      dto = await ensureValidatedDto(RefreshTokenDTO, dto);

      // After validation, refreshToken must be present (validation ensures it's a valid string)
      // Controller should have filled it from cookies if it was missing in cookies mode
      if (!dto.refreshToken) {
        // Best-effort: clear cookies in cookie/hybrid delivery so clients don't keep sending stale cookies.
        this.clearAuthCookiesOnRefreshFailure(AuthErrorCode.TOKEN_INVALID);
        throw new NAuthException(AuthErrorCode.TOKEN_INVALID, 'Refresh token is required');
      }

      // Extract to const for type narrowing (TypeScript doesn't narrow optional properties)
      const refreshToken: string = dto.refreshToken;
      const tokenHash = this.jwtService.hashToken(refreshToken);

      // ============================================================================
      // Find the session whose CURRENT refresh token this is
      // ============================================================================
      const session = await this.sessionService.findByRefreshToken(tokenHash);

      if (!session || session.isRevoked) {
        // Not the current token of any live session: either it was rotated out, or its
        // session is gone. Rotated-out tokens are honoured only within the grace period.
        return await this.handleRotatedRefreshToken(refreshToken, tokenHash);
      }

      // Acquire distributed lock using SESSION ID (not token hash)
      // THIS MUST HAPPEN BEFORE VALIDATION to prevent race conditions
      // where multiple requests validate the same token before any lock is acquired
      const lockKey = `session-refresh:${session.id}`;
      this.logger?.debug?.(
        `[REFRESH DEBUG] Attempting to acquire lock ${lockKey} for token hash ${tokenHash.substring(0, 16)}...`,
      );
      let lockAcquired = false;
      try {
        const lockStartTime = Date.now();
        lockAcquired = await this.sessionService.acquireRefreshLock(lockKey, 10000);
        const lockDuration = Date.now() - lockStartTime;

        if (!lockAcquired) {
          this.logger?.warn?.(
            `[REFRESH DEBUG] Lock ${lockKey} NOT acquired - refresh already in progress for session ${session.id}`,
          );
          throw new NAuthException(AuthErrorCode.RATE_LIMIT_LOGIN, 'Token refresh already in progress', {
            retryAfter: 5,
          });
        }

        this.logger?.debug?.(
          `[REFRESH DEBUG] Lock ${lockKey} acquired successfully in ${lockDuration}ms for token hash ${tokenHash.substring(0, 16)}...`,
        );

        // Validate the refresh token (after the lock is acquired)
        // This ensures only one request can validate at a time per session
        const validation = await this.jwtService.validateRefreshToken(refreshToken);

        if (!validation.valid || !validation.payload) {
          throw new NAuthException(AuthErrorCode.TOKEN_INVALID, 'Invalid refresh token');
        }

        const payload = validation.payload;

        // Re-read the session by token hash now that we hold the lock. Another request may
        // have rotated this token, or the session may have been revoked, between the lookup
        // above and the lock.
        const lockedSession = await this.sessionService.findByRefreshToken(tokenHash);
        if (!lockedSession || lockedSession.isRevoked || lockedSession.id !== session.id) {
          this.logger?.debug?.(
            `Session changed before the refresh lock was acquired for user ${payload.sub}. Handling as a rotated token.`,
          );
          return await this.handleRotatedRefreshToken(refreshToken, tokenHash);
        }

        // A session past its lifetime cannot be extended by refreshing it
        if (lockedSession.expiresAt && new Date(lockedSession.expiresAt) < new Date()) {
          throw new NAuthException(AuthErrorCode.SESSION_EXPIRED, 'Session has expired');
        }

        // Resolve per-request refresh TTL once so both the generated token's
        // exp claim and the reuse-detection storage TTL stay aligned.
        const resolvedRefreshExpiresIn = this.resolveRefreshExpiresInForRequest();

        // Mark token as used BEFORE generating new tokens (prevents reuse)
        if (this.config.jwt.refreshToken.reuseDetection) {
          const refreshTokenTTL = this.jwtService.getRefreshTokenTTL(resolvedRefreshExpiresIn);
          const marked = await this.sessionService.markRefreshTokenAsUsed(tokenHash, refreshTokenTTL);

          if (!marked) {
            // Already marked, yet still this session's current token (re-read above, under the
            // lock). That is not a replay: a replayed token is one the session has moved on
            // from, and those are turned away before this point. It means an earlier exchange
            // of this token began and never finished (a storage or database error after the
            // mark). Refusing here ended the session of any client that simply retried.
            const unfinished = await this.sessionService.findRotationResult<TokenResponse>(refreshToken);
            if (unfinished?.accessToken && unfinished.refreshToken) {
              // The earlier exchange got as far as minting tokens: finish it with those
              await this.sessionService.updateTokens(
                lockedSession.id,
                this.jwtService.hashToken(unfinished.accessToken),
                this.jwtService.hashToken(unfinished.refreshToken),
              );
              this.logger?.debug?.(`Completed an unfinished refresh for session ${lockedSession.id}`);
              return unfinished;
            }

            this.logger?.debug?.(
              `Refresh token for session ${lockedSession.id} was marked by an exchange that did not finish - exchanging it again`,
            );
          } else {
            this.logger?.debug?.(`Marked refresh token as used for session ${lockedSession.id}`);
          }
        }

        // Generate new token pair with same family
        // Note: deviceId not included in token - session.deviceId is source of truth
        const newTokens = await this.jwtService.generateTokenPair({
          userId: payload.sub,
          email: payload.email,
          sessionId: lockedSession.id.toString(), // Convert integer to string for JWT
          tokenFamily: payload.tokenFamily,
          refreshExpiresIn: resolvedRefreshExpiresIn,
        });

        // Decode new tokens to get expiry times
        const accessTokenValidation = await this.jwtService.validateAccessToken(newTokens.accessToken);
        const refreshTokenValidation = await this.jwtService.validateRefreshToken(newTokens.refreshToken);

        const refreshed: TokenResponse = {
          accessToken: newTokens.accessToken,
          refreshToken: newTokens.refreshToken,
          accessTokenExpiresAt: accessTokenValidation.payload?.exp || 0,
          refreshTokenExpiresAt: refreshTokenValidation.payload?.exp || 0,
        };

        // Remember what the old token became BEFORE the session stops recognising it, so a
        // second tab or a retried request that arrives a moment later gets these same tokens
        // instead of looking like a replay.
        await this.sessionService.rememberRotation(
          refreshToken,
          refreshed as unknown as Record<string, unknown>,
          this.getRotationGraceSeconds(),
        );

        // Update session with new token hashes (token rotation)
        // From here on the old refresh token is no longer the session's token
        await this.sessionService.updateTokens(
          lockedSession.id,
          this.jwtService.hashToken(newTokens.accessToken),
          this.jwtService.hashToken(newTokens.refreshToken),
        );

        this.logger?.log?.(`Token refreshed successfully for user ${payload.sub}`);

        return refreshed;
      } catch (error: unknown) {
        // Best-effort cookie cleanup for session-invalid refresh errors.
        if (error instanceof NAuthException) {
          this.clearAuthCookiesOnRefreshFailure(error.code);
        }
        throw error;
      } finally {
        // Always release lock, even if error occurs
        // Only release if we successfully acquired it
        if (lockAcquired) {
          await this.sessionService.releaseRefreshLock(lockKey);
          this.logger?.debug?.(`[REFRESH DEBUG] Released lock ${lockKey}`);
        }
      }
    } catch (error: unknown) {
      // Catch any errors that occur before the lock acquisition try block
      // Convert non-NAuthException errors to proper NAuthException to prevent 500 errors
      if (error instanceof NAuthException) {
        this.clearAuthCookiesOnRefreshFailure(error.code);
        throw error;
      }
      // Log unexpected errors and convert to NAuthException
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      this.logger?.error?.(`Unexpected error in refreshToken: ${errorMessage}`, {
        error,
      });
      this.clearAuthCookiesOnRefreshFailure(AuthErrorCode.TOKEN_INVALID);
      throw new NAuthException(AuthErrorCode.INTERNAL_ERROR, 'An error occurred while refreshing the token');
    }
  }

  /**
   * How long a refresh token stays exchangeable after it was rotated out, in seconds.
   *
   * @returns `jwt.refreshToken.rotationGracePeriod`, or 30 when unset
   */
  private getRotationGraceSeconds(): number {
    const configured = this.config.jwt.refreshToken.rotationGracePeriod;
    return typeof configured === 'number' && configured >= 0 ? configured : 30;
  }

  /**
   * Handle a refresh token that is not the current token of a live session.
   *
   * A refresh token is single-use: each refresh replaces it. A token that has been replaced is
   * honoured only for a short grace period, and then only by returning the tokens the first
   * exchange produced (two tabs refreshing at once, or a retry after a lost response). Outside
   * the grace period it is a replay: it is refused, and with `reuseDetection` the session is
   * revoked, because someone other than the legitimate client may be holding a copy.
   *
   * Before this check, any refresh token ever issued for a live session could be exchanged for
   * new tokens until its own expiry, so a stolen token outlived every rotation.
   *
   * @param refreshToken - The presented refresh token
   * @param tokenHash - Its hash, for logging
   * @returns The tokens the first exchange produced, when still within the grace period
   * @throws {NAuthException} SESSION_NOT_FOUND when the token is not ours or its session is gone
   * @throws {NAuthException} TOKEN_INVALID when the token was already exchanged
   */
  private async handleRotatedRefreshToken(refreshToken: string, tokenHash: string): Promise<TokenResponse> {
    // It must at least be a genuine, unexpired refresh token. Nothing in it is trusted before
    // the signature is checked.
    const validation = await this.jwtService.validateRefreshToken(refreshToken);

    // Genuine but past its own expiry (the signature is checked before the expiry, so the
    // payload can be read). The client is holding an old token while its session may well be
    // alive under a newer one, so say the token expired, as earlier releases did, instead of
    // that the session is gone. An expired token cannot be exchanged, so nothing is revoked.
    if (!validation.valid && validation.errorType === 'expired') {
      const expiredSessionId = this.jwtService.decodeToken(refreshToken)?.sessionId;
      const expiredTokenSession = expiredSessionId
        ? ((await this.sessionService.findByIdLight(
            typeof expiredSessionId === 'string' ? parseInt(expiredSessionId, 10) : expiredSessionId,
          )) as unknown as ISession | null)
        : null;
      if (expiredTokenSession && !expiredTokenSession.isRevoked) {
        this.logger?.debug?.(
          `[REFRESH] Expired refresh token presented for live session ${expiredTokenSession.id} (token hash ${tokenHash.substring(0, 16)}...)`,
        );
        this.clearAuthCookiesOnRefreshFailure(AuthErrorCode.TOKEN_INVALID);
        throw new NAuthException(AuthErrorCode.TOKEN_INVALID, 'Refresh token has expired. Please sign in again.');
      }
    }

    const sessionId = validation.valid ? validation.payload?.sessionId : undefined;
    const liveSession = sessionId
      ? ((await this.sessionService.findByIdLight(
          typeof sessionId === 'string' ? parseInt(sessionId, 10) : sessionId,
        )) as unknown as ISession | null)
      : null;

    if (!liveSession || liveSession.isRevoked) {
      this.logger?.debug?.('Session not found or revoked. Clearing cookies to prevent stale cookie loops.');
      this.clearAuthCookiesOnRefreshFailure(AuthErrorCode.SESSION_NOT_FOUND);
      throw new NAuthException(AuthErrorCode.SESSION_NOT_FOUND, 'Session not found or revoked');
    }

    // Rotated a moment ago by another tab or by a request whose response was lost:
    // hand back the very same tokens.
    const sameTokens = await this.sessionService.findRotationResult<TokenResponse>(refreshToken);
    if (sameTokens) {
      this.logger?.debug?.(
        `[REFRESH] Token hash ${tokenHash.substring(0, 16)}... was rotated moments ago for session ${liveSession.id} - returning the same tokens`,
      );
      return sameTokens;
    }

    // Outside the grace period: this token was replaced and is being replayed
    this.logger?.warn?.(
      `[REFRESH] Rotated refresh token replayed for session ${liveSession.id} (token hash ${tokenHash.substring(0, 16)}...)`,
    );

    if (this.config.jwt.refreshToken.reuseDetection) {
      await this.sessionService.revokeSession(liveSession.id, 'Refresh token reuse detected - possible token theft');

      try {
        await this.auditService?.recordEvent({
          userId: liveSession.userId,
          eventType: AuthAuditEventType.SUSPICIOUS_ACTIVITY,
          eventStatus: 'SUSPICIOUS',
          riskFactor: 90,
          riskFactors: [RiskFactor.TOKEN_THEFT_ATTEMPT, RiskFactor.TOKEN_REUSE_ATTEMPT],
          reason: 'Rotated refresh token replayed',
          // Client info automatically included from context
          description: 'A refresh token that had already been exchanged was presented again. Session revoked.',
          metadata: {
            sessionId: liveSession.id,
            tokenHash: `${tokenHash.substring(0, 16)}...`,
            detectedAt: new Date().toISOString(),
            action: 'session_revoked',
          },
        });
      } catch (auditError) {
        const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
        this.logger?.error?.(`Failed to record SUSPICIOUS_ACTIVITY audit event (token reuse): ${errorMessage}`, {
          error: auditError,
          userId: liveSession.userId,
        });
      }
    }

    this.clearAuthCookiesOnRefreshFailure(AuthErrorCode.TOKEN_INVALID);
    throw new NAuthException(AuthErrorCode.TOKEN_INVALID, 'Refresh token has already been used');
  }

  // ============================================================================
  // Refresh failure cookie cleanup helpers
  // ============================================================================

  /**
   * Clear auth cookies (access/refresh/csrf) on refresh failures that imply the session is invalid.
   *
   * WHY:
   * - In cookie delivery, httpOnly cookies can only be cleared server-side.
   * - Clearing them on refresh failure prevents client loops and aligns client state with server reality.
   *
   * SECURITY NOTE:
   * - Device token cookie is intentionally NOT cleared by default (remember-device feature).
   *
   * @param code - Error code to evaluate
   */
  /**
   * Resolve the per-request refresh token TTL override.
   *
   * Pulls the current request from ContextStorage and delegates to the
   * hybrid-policy resolver. Returns `undefined` when no override applies,
   * in which case callers fall back to `jwt.refreshToken.expiresIn`.
   */
  private resolveRefreshExpiresInForRequest(): string | number | undefined {
    const req = ContextStorage.get<NAuthRequest>('REQUEST');
    return resolveRefreshExpiresIn(req, this.config);
  }

  /**
   * Resolve the per-request refresh TTL AND publish it to ContextStorage so
   * downstream services (AuthChallengeHelperService) that mint token pairs
   * can pick it up without needing direct config access. This keeps the
   * helper's constructor signature stable for framework adapters that wire
   * it up with the legacy (pre-hybrid-TTL) argument list.
   *
   * No-ops silently when no ContextStorage context is active (e.g. unit
   * tests that call AuthService methods directly without ContextStorage.run).
   */
  private publishResolvedRefreshExpiresIn(): string | number | undefined {
    if (!ContextStorage.getStore()) {
      return undefined;
    }
    const resolved = this.resolveRefreshExpiresInForRequest();
    ContextStorage.set('RESOLVED_REFRESH_EXPIRES_IN', resolved);
    return resolved;
  }

  private clearAuthCookiesOnRefreshFailure(code: AuthErrorCode): void {
    if (this.config.tokenDelivery?.method === 'json') return;
    if (
      code !== AuthErrorCode.TOKEN_INVALID &&
      code !== AuthErrorCode.SESSION_NOT_FOUND &&
      code !== AuthErrorCode.SESSION_EXPIRED
    ) {
      return;
    }

    try {
      const responseFromContext = this.clientInfoService.getResponse();
      if (!responseFromContext) return;

      const response = responseFromContext as unknown as {
        clearCookie?: (name: string, options?: unknown) => void;
        cookie?: Function;
        setCookie?: Function;
      };

      if (typeof response.clearCookie === 'function') {
        this.helpers.clearAuthCookies(response, false);
        return;
      }

      if (typeof response.cookie === 'function' || typeof response.setCookie === 'function') {
        clearAuthCookiesCompat(response, this.config, this.config.tokenDelivery?.cookieOptions, false);
      }
    } catch (error) {
      // Best-effort cookie clearing - don't let failures prevent proper error handling
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      this.logger?.warn?.(`Failed to clear auth cookies on refresh failure: ${errorMessage}`, {
        error,
      });
    }
  }

  // ============================================================================
  // Logout
  // ============================================================================

  /**
   * Logout user from current session
   *
   * Revokes the current authenticated session. Session ID is automatically extracted
   * from the JWT token context (via ClientInfoService), similar to how IP address
   * and user agent are handled.
   *
   * Usage Pattern:
   * - **User-context only**: This method operates on the current authenticated session
   * - Session ID is transparently extracted from JWT token in request context
   * - User can only logout their own current session (not other sessions)
   * - For logging out other sessions, use logoutSession() or logoutAll()
   *
   * Security:
   * - Requires authentication - session ID must be present in request context
   * - Endpoint MUST be protected by authentication guards
   * - User cannot specify which session to logout (always current session)
   *
   * @param dto - Logout options (optional forgetMe flag)
   * @returns Success status
   * @throws {NAuthException} SESSION_NOT_FOUND if session ID not found in request context
   *
   * @example
   * ```typescript
   * @UseGuards(AuthGuard)
   * @Get('logout')
   * async logout(@CurrentUser() user: IUser, @Query('forgetMe') forgetMe?: string) {
   *   return this.authService.logout({ forgetMe: forgetMe === 'true' });
   * }
   * ```
   */
  async logout(dto: LogoutDTO): Promise<LogoutResponseDTO> {
    // Ensure DTO is validated (supports direct usage without framework validation)
    dto = await ensureValidatedDto(LogoutDTO, dto);

    // Get sessionId from context (automatically extracted from JWT token)
    const clientInfo = this.clientInfoService.get();
    let sessionId = clientInfo.sessionId;

    // Fallback: Try to get sessionId from JWT payload in context
    if (!sessionId) {
      const jwtPayload = ContextStorage.get<Record<string, unknown>>('JWT_PAYLOAD');
      if (jwtPayload?.sessionId) {
        // Parse sessionId to number (JWT payload has it as string)
        const sessionIdStr = String(jwtPayload.sessionId);
        const sessionIdNumber = parseInt(sessionIdStr, 10);
        if (!isNaN(sessionIdNumber) && sessionIdNumber > 0) {
          sessionId = sessionIdNumber;
          // Update CLIENT_INFO in context for future use
          const clientInfoInContext = ContextStorage.get<Record<string, unknown>>('CLIENT_INFO');
          if (clientInfoInContext) {
            clientInfoInContext.sessionId = sessionIdNumber;
            ContextStorage.set('CLIENT_INFO', clientInfoInContext);
          }
        }
      }
    }

    if (!sessionId) {
      // ============================================================================
      // Idempotent logout (no consumer baggage)
      // ============================================================================
      // WHY:
      // - Frontends often call logout even after the session/access token has expired.
      // - In cookie delivery modes, httpOnly auth cookies can only be cleared server-side.
      // - Throwing here would prevent cookie clearing and force consumers to add try/catch logic.
      //
      // SECURITY NOTE:
      // - If we cannot identify a session, we do NOT revoke anything server-side.
      // - We only clear cookies (best-effort) and return success.
      const response = this.clientInfoService.getResponse();
      if (response && this.config.tokenDelivery?.method !== 'json') {
        this.helpers.clearAuthCookies(response, dto.forgetMe ?? false);
        this.logger?.debug?.('Auth cookies cleared on logout without an active session (idempotent logout)');
      }

      return { success: true };
    }

    // Prepare metadata for audit trail
    const auditMetadata: Record<string, unknown> | undefined = dto.forgetMe
      ? {
          deviceForgotten: true,
          reason: 'User requested device to be forgotten on logout',
        }
      : undefined;

    await this.sessionService.revokeSession(sessionId, 'User logout', auditMetadata);

    // If forgetMe is true, revoke trusted device
    if (
      dto.forgetMe &&
      this.config.mfa?.rememberDevices &&
      this.config.mfa?.rememberDevices !== 'never' &&
      this.trustedDeviceService
    ) {
      if (clientInfo.deviceToken) {
        try {
          // Get session to get userId
          const session = await this.sessionService.findById(sessionId);
          if (session) {
            await this.trustedDeviceService.revokeTrustedDevice(clientInfo.deviceToken, session.userId);
            this.logger?.log?.(`Revoked trusted device token for user (forgetMe=true)`);

            // Get user for audit
            const user = await this.userRepository.findOne({ where: { id: session.userId } });
            if (user) {
              // ============================================================================
              // Audit: Record device untrust event
              // ============================================================================
              try {
                // Ensure userId is a number for audit
                const userId = typeof user.id === 'number' ? user.id : parseInt(String(user.id), 10);

                await this.auditService?.recordEvent({
                  userId,
                  eventType: AuthAuditEventType.DEVICE_UNTRUSTED,
                  eventStatus: 'SUCCESS',
                  sessionId: session.id,
                  description: `Device untrusted by user (forgetMe=true) - ${session.deviceName || 'Unknown device'}`,
                  // Client info (deviceId, deviceName, deviceType, etc.) automatically included from context
                  metadata: {
                    reason: 'user_logout_forget_me',
                  },
                });
              } catch (auditError) {
                // Non-blocking: Log but continue
                const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
                this.logger?.error?.(`Failed to record DEVICE_UNTRUSTED audit event: ${errorMessage}`, {
                  error: auditError,
                  userId: session.userId,
                });
              }
            }
          }
        } catch (error) {
          // Non-blocking: Log but continue
          const errorMessage = error instanceof Error ? error.message : 'Unknown error';
          this.logger?.debug?.(`Failed to revoke trusted device token on logout: ${errorMessage}`, { error });
        }
      }
    }

    // ============================================================================
    // Automatically Clear Auth Cookies (if using cookie-based token delivery)
    // ============================================================================
    const response = this.clientInfoService.getResponse();
    if (response && this.config.tokenDelivery?.method !== 'json') {
      this.helpers.clearAuthCookies(response, dto.forgetMe ?? false);
      this.logger?.debug?.('Auth cookies cleared automatically on logout');
    }

    return { success: true };
  }

  /**
   * Global signout (revoke all user sessions)
   *
   * Revokes all active sessions for a user across all devices.
   * Optionally revokes all trusted devices if forgetDevices flag is set.
   *
   * Usage Patterns:
   * - **User-initiated**: User logs out from all their own sessions (protected endpoint)
   *
   * Security:
   * - Uses authenticated user context for sub
   * - Endpoint MUST be protected by authentication guards
   *
   * @param dto - Logout options (forgetDevices flag)
   * @returns Number of sessions revoked
   * @throws {NAuthException} NOT_FOUND if user not found
   *
   * @example User-initiated (user context)
   * ```typescript
   * // Controller extracts sub from authenticated user
   * @UseGuards(AuthGuard)
   * @Post('logout/all')
   * async logoutAll(@CurrentUser() user: IUser, @Body() body: { forgetDevices?: boolean }) {
   *   return this.authService.logoutAll({ forgetDevices: body.forgetDevices });
   * }
   * ```
   *
   * @example Admin-initiated (admin manages any user)
   * ```typescript
   * // Use AdminAuthService.logoutAll with target sub
   * @UseGuards(AuthGuard, AdminGuard)
   * @Post('admin/users/:sub/logout-all')
   * async adminLogoutAll(@Param('sub') sub: string, @Body() body: { forgetDevices?: boolean }) {
   *   return this.adminAuthService.logoutAll({ sub, forgetDevices: body.forgetDevices });
   * }
   * ```
   */
  async logoutAll(dto: LogoutAllDTO): Promise<LogoutAllResponseDTO> {
    // Ensure DTO is validated (supports direct usage without framework validation)
    dto = await ensureValidatedDto(LogoutAllDTO, dto);

    // Get current authenticated user from context
    const currentUser = this.getCurrentUserOrThrow();

    // Get user by sub to get internal id
    const user = (await this.userRepository.findOne({ where: { sub: currentUser.sub } })) as IUser | null;
    if (!user) {
      throw new NAuthException(AuthErrorCode.NOT_FOUND, 'User not found');
    }

    // Use internal id for session queries
    const revokedCount = await this.sessionService.revokeAllUserSessions(user.id, 'Global signout');

    // Revoke all trusted devices if forgetDevices flag is set
    let revokedDevicesCount = 0;
    let revokedDevices: Array<{
      id: number | string;
      deviceName: string | null;
      lastUsedAt: Date | null;
      trustedUntil: Date | null;
    }> = [];
    if (
      dto.forgetDevices &&
      this.config.mfa?.rememberDevices &&
      this.config.mfa?.rememberDevices !== 'never' &&
      this.trustedDeviceService
    ) {
      try {
        const deviceRevocationResult = await this.trustedDeviceService.revokeAllTrustedDevices(user.id);
        revokedDevicesCount = deviceRevocationResult.revokedCount;
        revokedDevices = deviceRevocationResult.devices;
        this.logger?.log?.(
          `Revoked ${revokedDevicesCount} trusted device(s) for user ${user.sub} (forgetDevices=true)`,
        );

        // Record audit event for device revocation
        if (revokedDevicesCount > 0 && this.auditService) {
          try {
            const userId = typeof user.id === 'number' ? user.id : parseInt(String(user.id), 10);
            await this.auditService.recordEvent({
              userId,
              eventType: AuthAuditEventType.DEVICE_UNTRUSTED,
              eventStatus: 'SUCCESS',
              description: `Global signout: All trusted devices revoked (${revokedDevicesCount} device(s))`,
              metadata: {
                reason: 'global_logout_forget_devices',
                initiatedBy: 'user',
                revokedDevicesCount,
                devices: revokedDevices.map((d) => ({
                  id: d.id,
                  deviceName: d.deviceName,
                  lastUsedAt: d.lastUsedAt?.toISOString() || null,
                  trustedUntil: d.trustedUntil?.toISOString() || null,
                })),
              },
            });
          } catch (auditError) {
            // Non-blocking: Log but continue
            const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
            this.logger?.error?.(`Failed to record DEVICE_UNTRUSTED audit event: ${errorMessage}`, {
              error: auditError,
              userId: user.id,
            });
          }
        }
      } catch (error) {
        // Non-blocking: Log but continue
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        this.logger?.debug?.(`Failed to revoke trusted devices on global logout: ${errorMessage}`, { error });
      }
    }

    // ============================================================================
    // Audit: Record GLOBAL_SIGNOUT event (individual SESSION_REVOKED events recorded in SessionService)
    // ============================================================================
    if (this.auditService && revokedCount > 0) {
      try {
        const userId = typeof user.id === 'number' ? user.id : parseInt(String(user.id), 10);
        const description =
          dto.forgetDevices && revokedDevicesCount > 0
            ? `Global signout: ${revokedCount} session(s) revoked, ${revokedDevicesCount} trusted device(s) forgotten`
            : `Global signout: ${revokedCount} session(s) revoked`;

        await this.auditService.recordEvent({
          userId,
          eventType: AuthAuditEventType.GLOBAL_SIGNOUT,
          eventStatus: 'INFO',
          reason: 'Global signout',
          description,
          metadata: {
            revokedCount,
            forgetDevices: dto.forgetDevices ?? false,
            ...(dto.forgetDevices && revokedDevicesCount > 0
              ? {
                  revokedDevicesCount,
                  devices: revokedDevices.map((d) => ({
                    id: d.id,
                    deviceName: d.deviceName,
                    lastUsedAt: d.lastUsedAt?.toISOString() || null,
                    trustedUntil: d.trustedUntil?.toISOString() || null,
                  })),
                }
              : {}),
          },
        });
      } catch (auditError) {
        // Non-blocking: Log but continue (individual SESSION_REVOKED events already recorded in SessionService)
        const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
        this.logger?.error?.(`Failed to record GLOBAL_SIGNOUT audit event: ${errorMessage}`, {
          error: auditError,
          userId: user.id,
        });
      }
    }

    // ============================================================================
    // Lifecycle Hook: Sessions Revoked
    // ============================================================================
    if (revokedCount > 0) {
      try {
        await this.hookRegistry.executeSessionsRevoked({
          user,
          revokedCount,
          reason: 'global_signout',
          initiatedBy: 'user',
        });
      } catch (hookError) {
        // Non-blocking: Log but continue
        const errorMessage = hookError instanceof Error ? hookError.message : 'Unknown error';
        this.logger?.error?.(`Failed to execute sessionsRevoked hooks: ${errorMessage}`, {
          error: hookError,
          userId: user.id,
        });
      }
    }

    // ============================================================================
    // Automatically Clear Auth Cookies (if using cookie-based token delivery)
    // ============================================================================
    const response = this.clientInfoService.getResponse();
    if (response && this.config.tokenDelivery?.method !== 'json') {
      // Clear auth cookies
      // If forgetDevices is true, also clear device token cookie
      this.helpers.clearAuthCookies(response, dto.forgetDevices ?? false);
      this.logger?.debug?.('Auth cookies cleared automatically on global logout');
    }

    return { revokedCount };
  }

  /**
   * Get all active sessions for a user
   *
   * Returns session details including authentication method (password, social, admin).
   * For social logins, check session metadata for the specific OAuth provider.
   * Current session (if called from authenticated context) is marked with isCurrent=true.
   *
   * Usage Patterns:
   * - **User viewing own sessions**: User views their active sessions (protected endpoint)
   *
   * Security:
   * - Uses authenticated user context for sub
   * - Endpoint MUST be protected by authentication guards
   *
   * @returns Array of sessions with device info, auth method, and isCurrent flag
   * @throws {NAuthException} NOT_FOUND if user not found
   *
   * @example User viewing own sessions
   * ```typescript
   * @UseGuards(AuthGuard)
   * @Get('sessions')
   * async getSessions(@CurrentUser() user: IUser) {
   *   return this.authService.getUserSessions();
   * }
   * ```
   *
   * @example Admin viewing any user's sessions
   * ```typescript
   * @UseGuards(AuthGuard, AdminGuard)
   * @Get('admin/users/:sub/sessions')
   * async adminGetSessions(@Param('sub') sub: string) {
   *   return this.adminAuthService.getUserSessions({ sub });
   * }
   * ```
   */
  async getUserSessions(): Promise<GetUserSessionsResponseDTO> {
    // Get current authenticated user from context
    const currentUser = this.getCurrentUserOrThrow();

    // Get user by sub to get internal id
    const user = (await this.userRepository.findOne({ where: { sub: currentUser.sub } })) as IUser | null;
    if (!user) {
      throw new NAuthException(AuthErrorCode.NOT_FOUND, 'User not found');
    }

    // Get current session ID from context (if available)
    const clientInfo = this.clientInfoService.get();
    const currentSessionId = clientInfo.sessionId ? String(clientInfo.sessionId) : null;

    // Get all active sessions for user
    const sessions = await this.sessionService.findUserSessions(user.id);

    // Map sessions to response format
    const sessionInfos: UserSessionInfo[] = sessions.map((session) => {
      // Determine auth method and provider
      let authMethod: string | null = session.authMethod || null;
      let authProvider: string | null = null;

      // If authMethod is 'social' or starts with 'admin-', extract provider from metadata
      if (authMethod === 'social' || authMethod?.startsWith('admin-')) {
        // Check metadata for provider information
        const metadata = session.metadata || {};
        authProvider = (metadata.authProvider as string) || (metadata.provider as string) || null;

        // If no provider in metadata but authMethod contains it (e.g., 'google', 'facebook')
        if (!authProvider && authMethod && authMethod !== 'social' && !authMethod.startsWith('admin-')) {
          authProvider = authMethod;
          authMethod = 'social';
        }
      }

      // Determine if this is the current session
      const isCurrent = currentSessionId !== null && String(session.id) === currentSessionId;

      return {
        sessionId: String(session.id),
        deviceId: session.deviceId,
        deviceName: session.deviceName,
        deviceType: session.deviceType,
        platform: session.platform,
        browser: session.browser,
        ipAddress: session.ipAddress,
        ipCountry: session.ipCountry,
        ipCity: session.ipCity,
        lastActivityAt: session.lastActivityAt || session.createdAt,
        createdAt: session.createdAt,
        expiresAt: session.expiresAt,
        isTrustedDevice: session.isTrustedDevice,
        isCurrent,
        authMethod,
        authProvider,
      };
    });

    return { sessions: sessionInfos };
  }

  /**
   * Get authentication audit history for current authenticated user
   *
   * Returns paginated audit trail of authentication events for the user:
   * - Login attempts (success/failure)
   * - Password changes
   * - MFA setup/verification
   * - Device trust events
   * - Device information, location, risk factors
   *
   * Usage Patterns:
   * - **User viewing own audit history**: User views their authentication history (protected endpoint)
   *
   * Security:
   * - Uses authenticated user context for sub
   * - Endpoint MUST be protected by authentication guards
   *
   * @param dto - Optional query parameters for filtering and pagination
   * @returns Paginated audit history response
   * @throws {NAuthException} FORBIDDEN if user not authenticated
   * @throws {NAuthException} NOT_FOUND if user not found
   *
   * @example User viewing own audit history
   * ```typescript
   * @UseGuards(AuthGuard)
   * @Get('audit/history')
   * async getAuditHistory(@Query() query: GetUserAuthHistoryDTO) {
   *   return this.authService.getUserAuthHistory(query);
   * }
   * ```
   */
  async getUserAuthHistory(dto: GetUserAuthHistoryDTO = {}): Promise<GetUserAuthHistoryResponseDTO> {
    if (!this.auditService) {
      throw new NAuthException(AuthErrorCode.INTERNAL_ERROR, 'Audit service is not available');
    }

    dto = await ensureValidatedDto(GetUserAuthHistoryDTO, dto);

    const currentUser = this.getCurrentUserOrThrow();

    const adminDto = Object.assign(new AdminGetUserAuthHistoryDTO(), { ...dto, sub: currentUser.sub });
    return await this.auditService.getUserAuthHistory(adminDto);
  }

  /**
   * Logout a specific session by ID
   *
   * Revokes a specific session for a user. Validates session belongs to requesting user.
   * Automatically clears cookies if logging out the current session.
   * Useful for "sign out from device" functionality in user dashboards.
   *
   * Usage Patterns:
   * - **User logging out own session**: User revokes specific session (protected endpoint)
   *
   * Security:
   * - Uses authenticated user context for sub
   * - Validates session belongs to user (prevents unauthorized session revocation)
   * - Endpoint MUST be protected by authentication guards
   *
   * @param dto - Contains sessionId
   * @returns Success status and whether it was the current session
   * @throws {NAuthException} NOT_FOUND if user not found
   * @throws {NAuthException} SESSION_NOT_FOUND if session not found
   * @throws {NAuthException} FORBIDDEN if session doesn't belong to user
   *
   * @example User logging out own session
   * ```typescript
   * @UseGuards(AuthGuard)
   * @Delete('sessions/:sessionId')
   * async logoutSession(@CurrentUser() user: IUser, @Param('sessionId') sessionId: string) {
   *   return this.authService.logoutSession({ sessionId });
   * }
   * ```
   *
   * @example Admin revoking any user's session (if needed)
   * ```typescript
   * @UseGuards(AuthGuard, AdminGuard)
   * @Delete('admin/users/:sub/sessions/:sessionId')
   * async adminRevokeSession(@Param('sub') sub: string, @Param('sessionId') sessionId: string) {
   *   return this.adminAuthService.revokeUserSession({ sub, sessionId });
   * }
   * ```
   */
  async logoutSession(dto: LogoutSessionDTO): Promise<LogoutSessionResponseDTO> {
    // Ensure DTO is validated (supports direct usage without framework validation)
    dto = await ensureValidatedDto(LogoutSessionDTO, dto);

    // Get current authenticated user from context
    const currentUser = this.getCurrentUserOrThrow();

    // Get user by sub to get internal id
    const user = (await this.userRepository.findOne({ where: { sub: currentUser.sub } })) as IUser | null;
    if (!user) {
      throw new NAuthException(AuthErrorCode.NOT_FOUND, 'User not found');
    }

    // Parse session ID (can be string or number)
    const sessionId = typeof dto.sessionId === 'string' ? parseInt(dto.sessionId, 10) : dto.sessionId;
    if (isNaN(sessionId)) {
      throw new NAuthException(AuthErrorCode.VALIDATION_FAILED, 'Invalid session ID');
    }

    // Get session to verify ownership
    const session = await this.sessionService.findById(sessionId);
    if (!session) {
      throw new NAuthException(AuthErrorCode.SESSION_NOT_FOUND, 'Session not found');
    }

    // Verify session belongs to user
    if (session.userId !== user.id) {
      throw new NAuthException(AuthErrorCode.FORBIDDEN, 'Session does not belong to user');
    }

    // Check if this is the current session
    const clientInfo = this.clientInfoService.get();
    const currentSessionId = clientInfo.sessionId ? parseInt(String(clientInfo.sessionId), 10) : null;
    const wasCurrentSession = currentSessionId !== null && sessionId === currentSessionId;

    // Revoke the session
    await this.sessionService.revokeSession(sessionId, 'User requested logout', {
      requestedBy: currentUser.sub,
      wasCurrentSession,
    });

    // Clear cookies if this was the current session
    if (wasCurrentSession) {
      const response = this.clientInfoService.getResponse();
      if (response && this.config.tokenDelivery?.method !== 'json') {
        this.helpers.clearAuthCookies(response, false);
        this.logger?.debug?.('Auth cookies cleared automatically on session logout');
      }
    }

    // Record audit event
    if (this.auditService) {
      try {
        await this.auditService.recordEvent({
          userId: user.id,
          eventType: AuthAuditEventType.SESSION_REVOKED,
          eventStatus: 'INFO',
          reason: 'user_requested',
          description: `Session revoked by user request${wasCurrentSession ? ' (current session)' : ''}`,
          metadata: {
            sessionId,
            wasCurrentSession,
          },
        });
      } catch (auditError) {
        // Non-blocking: Log but continue
        const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
        this.logger?.error?.(`Failed to record SESSION_REVOKED audit event: ${errorMessage}`, {
          error: auditError,
          userId: user.id,
        });
      }
    }

    return {
      success: true,
      wasCurrentSession,
    };
  }

  // ============================================================================
  // Password Management
  // ============================================================================

  /**
   * Change the password for an existing user.
   *
   * Verifies the current password, validates the new password,
   * checks password reuse policy, and updates the user's password hash and history.
   * Executes configured pre-change hooks if provided.
   *
   * @param dto - ChangePasswordDTO containing old and new password
   * @returns void
   * @throws {NAuthException} If the user is not found, current password is incorrect, the new password is weak, password reuse is detected, or password change is disallowed by hooks.
   *
   * @example
   * ```typescript
   * await authService.changePassword({
   *   oldPassword: 'currentPass123!',
   *   newPassword: 'newStr0ngPass!@#',
   * });
   * ```
   */
  async changePassword(dto: ChangePasswordDTO): Promise<ChangePasswordResponseDTO> {
    // Ensure DTO is validated (supports direct usage without framework validation)
    dto = await ensureValidatedDto(ChangePasswordDTO, dto);

    // Get current authenticated user from context
    const currentUser = this.getCurrentUserOrThrow();

    // Get user by sub
    const user = (await this.userRepository.findOne({ where: { sub: currentUser.sub } })) as IUser | null;

    if (!user) {
      throw new NAuthException(AuthErrorCode.NOT_FOUND, 'User not found');
    }

    // ============================================================================
    // Social-only accounts: allow setting first password without old password
    // ============================================================================
    if (!user.passwordHash) {
      if (dto.oldPassword !== '') {
        throw new NAuthException(AuthErrorCode.PASSWORD_CHANGE_NOT_ALLOWED, 'Password change not allowed');
      }
    }

    // ============================================================================
    // Lifecycle Hook: beforePasswordChange (TODO: Implement provider-based hook)
    // ============================================================================
    // TODO: Implement provider-based hook for beforePasswordChange
    // const allowed = await this.hookRegistry.executeBeforePasswordChange(currentUser.sub, dto.oldPassword);
    // if (!allowed) {
    //   throw new NAuthException(AuthErrorCode.PASSWORD_CHANGE_NOT_ALLOWED, 'Password change not allowed');
    // }

    if (user.passwordHash) {
      // Verify old password
      const isValid = await this.passwordService.verifyPassword(dto.oldPassword, user.passwordHash);

      if (!isValid) {
        throw new NAuthException(AuthErrorCode.PASSWORD_INCORRECT, 'Current password is incorrect');
      }
    }

    // ============================================================================
    // Lifecycle Hook: afterPasswordChange (TODO: Implement provider-based hook)
    // ============================================================================
    // TODO: Implement provider-based hook for afterPasswordChange
    // await this.hookRegistry.executeAfterPasswordChange(currentUser.sub);

    await this.helpers.updateUserPassword(
      {
        user,
        newPassword: dto.newPassword,
        mustChangePassword: false,
        revokeSessions: true,
        // The old password was verified against this hash (or the account had none)
        expectedPasswordHash: user.passwordHash ?? null,
        revokeReason: 'Password changed',
        audit: {
          eventType: AuthAuditEventType.PASSWORD_CHANGED,
          eventStatus: 'SUCCESS',
        },
      },
      this.passwordService,
      this.auditService,
    );

    return { success: true };
  }

  /**
   * Update user profile attributes.
   *
   * Updates user fields (name, email, phone, username, metadata) and enforces unique constraints and verification rules.
   *
   * @param dto - UpdateUserAttributesDTO containing fields to update
   * @returns Updated user object
   * @throws {NAuthException} If user not found or unique constraint violated
   *
   * @example
   * await authService.updateUserAttributes({ email: 'test@example.com' });
   */
  async updateUserAttributes(dto: UpdateUserAttributesDTO): Promise<UserResponseDTO> {
    // Ensure DTO is validated (supports direct usage without framework validation). This also
    // strips every field the self-service DTO does not declare, `sub` included.
    dto = await ensureValidatedDto(UpdateUserAttributesDTO, dto);
    const currentUser = this.getCurrentUserOrThrow();
    // SECURITY: `sub` and `retainVerification` are set AFTER the spread, so nothing in the
    // request body can override them.
    // - `sub` always names the authenticated user. Placed before the spread, a `sub` in the
    //   body replaced it and the caller edited another account: its email, phone and MFA.
    // - `retainVerification` is admin-only; a self-service email/phone change must always
    //   reset the corresponding verification flag, otherwise a user could claim an address
    //   they do not own and keep it flagged verified (privilege escalation via
    //   verified-email trust).
    const adminDto = Object.assign(new AdminUpdateUserAttributesDTO(), {
      ...dto,
      sub: currentUser.sub,
      retainVerification: false,
    });
    return await this.userService.updateUserAttributes(adminDto);
  }

  /**
   * Get user for authentication context
   *
   * Loads user by sub (external identifier) with all fields needed for auth context.
   * Computes hasPasswordHash from passwordHash, then removes passwordHash and other sensitive fields.
   *
   * This method is used by AuthHandler and AuthGuard to load authenticated users.
   * It ensures consistent user object shape across platforms (core + NestJS).
   *
   * @param sub - External user identifier (UUID)
   * @returns User object with hasPasswordHash flag, without sensitive fields
   * @throws {NAuthException} If user not found or account is inactive
   *
   * @example
   * ```typescript
   * const user = await authService.getUserForAuthContext('user-uuid');
   * ```
   */
  async getUserForAuthContext(sub: string): Promise<IUser> {
    return await this.userService.getUserForAuthContext(sub);
  }

  /**
   * Validate JWT access token
   *
   * Validates JWT access token signature, expiration, and format.
   * Returns decoded payload if valid, or error information if invalid.
   *
   * Use cases:
   * - Manual token validation in consumer applications
   * - Token introspection for debugging
   * - Custom authorization logic requiring token payload
   * - API gateway token validation
   *
   * Security:
   * - Verifies token signature using configured secret/public key
   * - Validates expiration timestamp
   * - Ensures token type is 'access'
   * - Checks issuer and audience claims
   *
   * @param dto - ValidateAccessTokenDTO containing access token
   * @returns ValidateAccessTokenResponseDTO with validation result and optional payload
   *
   * @example
   * ```typescript
   * const result = await authService.validateAccessToken({
   *   accessToken: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...'
   * });
   *
   * if (result.valid) {
   *   console.log('User ID:', result.payload.sub);
   *   console.log('Session ID:', result.payload.sessionId);
   * } else {
   *   console.error('Validation failed:', result.error, result.errorType);
   * }
   * ```
   */
  async validateAccessToken(dto: ValidateAccessTokenDTO): Promise<ValidateAccessTokenResponseDTO> {
    dto = await ensureValidatedDto(ValidateAccessTokenDTO, dto);

    const result = await this.jwtService.validateAccessToken(dto.accessToken);

    return {
      valid: result.valid,
      payload: result.payload,
      error: result.error,
      errorType: result.errorType,
    };
  }

  // ============================================================================
  // Forgot Password (Account Recovery)
  // ============================================================================

  /**
   * Request a password reset code for an account.
   *
   * Security:
   * - Avoids account enumeration: returns success even when user is not found.
   * - Delivery is best-effort; errors are logged but should not reveal account existence.
   * - Permanently locked accounts (admin `disableUser`) are skipped without sending, since
   *   a completed reset would not let them log in. Temporary failed-login lockouts are
   *   still served, because a reset is the intended recovery path for those.
   *
   * Channel selection (per config.signup.verificationMethod):
   * - 'none': send to email if available; else phone (if available)
   * - 'email': only send to verified email
   * - 'phone': only send to verified phone
   * - 'both': prefer verified email; fallback to verified phone
   *
   * @param dto - Forgot password request payload
   * @returns Delivery metadata (masked destination) when available
   */
  async forgotPassword(dto: ForgotPasswordDTO): Promise<ForgotPasswordResponseDTO> {
    // Ensure DTO is validated (supports direct usage without framework validation)
    dto = await ensureValidatedDto(ForgotPasswordDTO, dto);

    const response: ForgotPasswordResponseDTO = { success: true };

    if (!this.passwordResetService) {
      // Do not leak configuration details to clients.
      this.logger?.warn?.('PasswordResetService not configured; forgotPassword will not send any delivery');
      return response;
    }

    // Respect identifier type restrictions (if configured)
    if (
      this.config.login?.identifierType &&
      !this.helpers.validateIdentifierType(dto.identifier, this.config.login.identifierType)
    ) {
      // Non-enumerating: return success without sending
      return response;
    }

    const user = await this.helpers.findUserByIdentifier(dto.identifier, this.config.login?.identifierType);
    if (!user) {
      return response; // Non-enumerating
    }

    // ============================================================================
    // Permanently locked accounts cannot recover by resetting their password
    // ============================================================================
    // `disableUser` sets a permanent lock (lockedUntil === null). Sending a reset code
    // would let the user complete a reset, be told it succeeded, and still be refused at
    // login with ACCOUNT_LOCKED — so the reset is skipped entirely.
    //
    // Guarding on a null `lockedUntil` keeps a future-dated (temporary) lock eligible for
    // reset, which is the intended recovery path for one. No toolkit code sets such a lock
    // today — the failed-login lockout is IP-based and never touches the user row — so this
    // is equivalent to `isLocked` in practice, and stays correct if that ever changes.
    //
    // Non-enumerating: returns the same success response as every other ineligible
    // account above, so a caller cannot distinguish a locked account from a missing one.
    if (user.isLocked && user.lockedUntil === null) {
      this.logger?.warn?.(`Password reset skipped - account permanently locked: ${user.email} (sub: ${user.sub})`);
      return response;
    }

    // ============================================================================
    // Allow social-only accounts to set their first password via forgot-password
    // ============================================================================
    // WHY: Social-first users commonly want to add a password later. The reset code proves possession
    // of the delivery channel (email/sms) and avoids weakening account security.

    const verificationMethod = this.config.signup?.verificationMethod ?? 'email';

    // ============================================================================
    // Determine delivery channel
    // ============================================================================
    let delivery: 'email' | 'sms' | undefined;

    if (verificationMethod === 'none') {
      // Rare config: no verification required. Still prefer email if present, else phone.
      if (user.email) delivery = 'email';
      else if (user.phone) delivery = 'sms';
    } else if (verificationMethod === 'email') {
      if (user.isEmailVerified && user.email) delivery = 'email';
    } else if (verificationMethod === 'phone') {
      if (user.isPhoneVerified && user.phone) delivery = 'sms';
    } else if (verificationMethod === 'both') {
      if (user.isEmailVerified && user.email) delivery = 'email';
      else if (user.isPhoneVerified && user.phone) delivery = 'sms';
    }

    if (!delivery) {
      // Non-enumerating: return success without sending
      return response;
    }

    try {
      const result = await this.passwordResetService.requestReset(user, delivery, {
        baseUrl: dto.baseUrl,
      });
      response.destination = result.destination;
      response.deliveryMedium = result.deliveryMedium;
      response.expiresIn = result.expiresIn;
    } catch (error) {
      // Rate limit is safe to return (still does not reveal existence when user exists).
      if (error instanceof NAuthException && error.code === AuthErrorCode.RATE_LIMIT_PASSWORD_RESET) {
        throw error;
      }

      // Non-blocking: log and return success
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      this.logger?.error?.(`Failed to send password reset code: ${errorMessage}`, { error });
    }

    return response;
  }

  /**
   * Confirm a password reset by validating the reset code and setting a new password.
   *
   * Security:
   * - Uses platform-agnostic errors via NAuthException
   * - Verifies reset code via PasswordResetService
   * - Enforces password policy and history
   * - Revokes all sessions upon successful reset
   * - Refuses permanently locked accounts with ACCOUNT_LOCKED, checked only after the reset
   *   code is verified so the lock state is never disclosed to an unauthenticated caller
   *
   * @param dto - Confirm forgot password payload
   * @returns Success response
   * @throws {NAuthException} PASSWORD_RESET_CODE_INVALID | PASSWORD_RESET_CODE_EXPIRED | PASSWORD_RESET_MAX_ATTEMPTS | ACCOUNT_LOCKED
   */
  async confirmForgotPassword(dto: ConfirmForgotPasswordDTO): Promise<ConfirmForgotPasswordResponseDTO> {
    // Ensure DTO is validated (supports direct usage without framework validation)
    dto = await ensureValidatedDto(ConfirmForgotPasswordDTO, dto);

    if (!this.passwordResetService) {
      throw new NAuthException(AuthErrorCode.SERVICE_UNAVAILABLE, 'Password reset is not available');
    }

    const user = await this.helpers.findUserByIdentifier(dto.identifier, this.config.login?.identifierType);
    if (!user) {
      // Non-enumerating: treat as invalid code
      throw new NAuthException(AuthErrorCode.PASSWORD_RESET_CODE_INVALID, 'Invalid password reset code');
    }

    // ============================================================================
    // SECURITY: prove possession of the reset code BEFORE any account-state-dependent
    // branch runs.
    // ============================================================================
    // `updateUserPassword` validates the new password against policy and the user's
    // password history. Those checks return account-specific errors (WEAK_PASSWORD,
    // PASSWORD_REUSED). If they ran before the code was verified, an unauthenticated
    // caller who only knows the victim's identifier could submit a junk code with a
    // guessed password and read the differing error as an oracle for the victim's
    // password history. Gating on the code first closes that oracle. The code is still
    // consumed (marked used) atomically in `beforePersist`, so a legitimate user whose
    // password fails validation keeps the same code to retry — behaviour is unchanged.
    await this.passwordResetService.verifyValidCode(user, dto.code);

    // ============================================================================
    // Permanently locked accounts: refuse, but only once the code is proven
    // ============================================================================
    // Deliberately placed after `verifyValidCode` for the reason given above: checking
    // it earlier would let an unauthenticated caller who knows only the identifier
    // submit a junk code and read the lock state out of the differing error, which is
    // the same oracle that gating on the code closes.
    //
    // Once the code is verified the caller has proven control of the delivery channel,
    // so naming the real reason is safe — and it stops the reset reporting a success
    // that leaves the user still unable to log in. The code is not consumed here, so it
    // stays usable until it expires if an admin lifts the lock.
    if (user.isLocked && user.lockedUntil === null) {
      this.logger?.warn?.(`Password reset blocked - account permanently locked (sub: ${user.sub})`);
      throw new NAuthException(AuthErrorCode.ACCOUNT_LOCKED, user.lockReason || 'Account is locked', {
        lockReason: user.lockReason,
        lockedAt: user.lockedAt,
        lockedUntil: user.lockedUntil,
        isPermanent: true,
      });
    }

    const { sessionsRevoked: _sessionsRevoked } = await this.helpers.updateUserPassword(
      {
        user,
        newPassword: dto.newPassword,
        mustChangePassword: false,
        revokeSessions: true,
        // The account's password must not have changed since this request looked it up
        expectedPasswordHash: user.passwordHash ?? null,
        revokeReason: 'Password reset',
        beforePersist: async () => {
          // Consume code (throws if invalid/expired/too many attempts)
          await this.passwordResetService!.consumeValidCode(user, dto.code);
        },
        // The code just consumed must still be on record when the password is written. An
        // account claim deletes the account's codes, and a reset that was already past the
        // code check must not then set a password on the claimed account.
        confirmInTransaction: async (scope) => {
          if (!(await this.passwordResetService!.hasConsumedCode(user, 'password_reset', scope))) {
            throw new NAuthException(AuthErrorCode.PASSWORD_RESET_CODE_INVALID, 'Invalid password reset code');
          }
        },
        audit: {
          eventType: AuthAuditEventType.PASSWORD_RESET_COMPLETED,
          eventStatus: 'SUCCESS',
          authMethod: 'password',
          description: 'Password reset completed by user',
          reason: 'forgot_password',
        },
      },
      this.passwordService,
      this.auditService,
    );

    return { success: true, mustChangePassword: false };
  }

  // ============================================================================
  // Helper Methods
  // ============================================================================

  /**
   * Confirm the password a login just verified is still the account's password, and withdraw
   * what the login issued if it is not.
   *
   * `login()` reads the user, then spends a few hundred milliseconds verifying the hash. A
   * password reset, a password change or an account claim that commits in that window revokes
   * the account's sessions and challenges, but not the one this login creates afterwards from
   * its stale copy. Someone holding the old password could keep a login in flight at all times
   * and so stay signed in through any of them.
   *
   * The row is re-read under a shared lock, after the session or challenge has been written.
   * The lock makes the read wait for a credential change that is mid-transaction, so either
   * that change sees and revokes what was issued, or this check sees the change. Both orders
   * end with nothing left for the old password.
   *
   * @param user - User as read before the password was verified
   * @param identifier - Identifier the caller logged in with, for the login-attempt record
   * @param issued - What the login produced: tokens, or a challenge session
   * @throws {NAuthException} INVALID_CREDENTIALS when the password is no longer current
   */
  private async assertPasswordStillCurrent(
    user: IUser,
    identifier: string,
    issued: { accessToken?: string; session?: string },
  ): Promise<void> {
    const verifiedHash = user.passwordHash;
    if (!verifiedHash) {
      return;
    }

    const current = await this.userRepository.manager.transaction(
      async (trx) =>
        await existsLocked(trx.getRepository<BaseUser>(this.userRepository.target), {
          id: user.id,
          passwordHash: verifiedHash,
        }),
    );
    if (current) {
      return;
    }

    this.logger?.warn?.(`Login aborted - credentials changed while signing in (sub: ${user.sub})`);

    // Withdraw what was issued on the strength of the old password.
    await this.withdrawIssuedCredentials(issued, 'Credentials changed during sign-in');

    await this.helpers.recordLoginAttempt(identifier, false, 'credentials_changed', user.id);
    throw new NAuthException(AuthErrorCode.INVALID_CREDENTIALS, 'Invalid credentials');
  }

  /**
   * Take back what a sign-in just issued: revoke the session behind an access token, and
   * discard a challenge session.
   *
   * Used when a sign-in turns out to have been overtaken by a change to the account (a new
   * password, or the account being claimed by the owner of its email). Best-effort: the caller
   * refuses the sign-in whether or not this succeeds.
   *
   * @param issued - What the sign-in produced: tokens, or a challenge session
   * @param reason - Why it is being withdrawn, recorded on the revoked session
   * @internal
   */
  async withdrawIssuedCredentials(issued: { accessToken?: string; session?: string }, reason: string): Promise<void> {
    try {
      if (issued.accessToken) {
        const sessionId = this.jwtService.decodeToken(issued.accessToken)?.sessionId;
        if (sessionId) {
          await this.sessionService.revokeSession(sessionId, reason);
        }
      }
      if (issued.session) {
        await this.challengeService.discardSession(issued.session);
      }
    } catch (cleanupError) {
      const errorMessage = cleanupError instanceof Error ? cleanupError.message : 'Unknown error';
      this.logger?.error?.(`Failed to withdraw credentials issued to an overtaken sign-in: ${errorMessage}`, {
        error: cleanupError,
      });
    }
  }

  /**
   * Confirm the account was not claimed while a challenge was being answered, and withdraw what
   * the answer issued if it was.
   *
   * Answering a challenge reads the account, then creates a session. When the owner of the
   * account's email claims it in between, the claim revokes the sessions and challenges it can
   * see, but not what this answer creates afterwards from its earlier copy. Someone who planted
   * the account could keep a challenge answer in flight and stay signed in through the claim.
   *
   * Only an account whose email was unproven when the challenge was read can be claimed, and a
   * claim is what proves it. So the row is read again under a shared lock, after the session
   * exists, expecting the email to be unproven still. The lock waits for a claim in progress, so
   * either the claim sees and revokes the session, or this check sees the claim.
   *
   * @param user - Account as it was when the challenge was read
   * @param challengeType - The challenge that was answered
   * @param issued - What the answer produced: tokens, or the next challenge session
   * @throws {NAuthException} CHALLENGE_INVALID when the account's email was proven by someone else meanwhile
   */
  private async assertNotClaimedMeanwhile(
    user: IUser | undefined,
    challengeType: string,
    issued: { accessToken?: string; session?: string },
  ): Promise<void> {
    // Answering VERIFY_EMAIL is itself what proves the email, and so is enrolling email MFA,
    // which verifies a code sent to the address.
    if (!user || user.isEmailVerified || challengeType === 'VERIFY_EMAIL' || emailProvenInRequest(user.id as number)) {
      return;
    }

    const manager = this.userRepository.manager as EntityManager | undefined;
    if (typeof manager?.transaction !== 'function') {
      return;
    }
    const stillUnproven = await manager.transaction(
      async (trx) =>
        await existsLocked(trx.getRepository<BaseUser>(this.userRepository.target), {
          id: user.id,
          isEmailVerified: false,
        }),
    );
    if (stillUnproven) {
      return;
    }

    this.logger?.warn?.(`Challenge answer withdrawn - the account changed while it was answered (sub: ${user.sub})`);
    await this.withdrawIssuedCredentials(issued, 'Account changed during sign-in');
    throw new NAuthException(AuthErrorCode.CHALLENGE_INVALID, 'This account just changed. Please sign in again.');
  }

  private getCurrentUserOrThrow(): IUser {
    const currentUser = ContextStorage.get<IUser>('CURRENT_USER');
    if (!currentUser) {
      throw new NAuthException(AuthErrorCode.FORBIDDEN, 'Authentication required');
    }
    return currentUser;
  }

  /**
   * Calculate grace period status for a user.
   *
   * @param user - User to check
   * @returns Grace period window (delegates to the shared `calculateMfaGracePeriodWindow` helper)
   */
  private calculateGracePeriodForUser(user: IUser): MfaGracePeriodWindow {
    return calculateMfaGracePeriodWindow(user, this.config);
  }
}
