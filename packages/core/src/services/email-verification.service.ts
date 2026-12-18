import { Repository, IsNull } from 'typeorm';
import { IUser, IVerificationToken } from '../interfaces/entities.interface';
import { BaseVerificationToken, BaseUser } from '../entities';
import { EmailProvider } from '../interfaces/provider.interface';
import { StorageAdapter } from '../interfaces/storage-adapter.interface';
import { NAuthConfig } from '../interfaces/config.interface';
import { ClientInfoService } from './client-info.service';
import { InternalAuthAuditService as AuthAuditService } from './auth-audit.service';
import { AuthAuditEventType } from '../enums/auth-audit-event-type.enum';
import { NAuthException } from '../exceptions/nauth.exception';
import { AuthErrorCode } from '../enums/error-codes.enum';
import { NAuthLogger } from '../utils/nauth-logger';
import { HookRegistryService } from './hook-registry.service';
import {
  SendVerificationEmailDTO,
  SendVerificationEmailResponseDTO,
  VerifyEmailWithCodeDTO,
  VerifyEmailWithTokenDTO,
  ResendVerificationEmailDTO,
  ResendVerificationEmailResponseDTO,
  VerifyEmailResponseDTO,
} from '../dto/verify-email.dto';
import * as crypto from 'crypto';
import { ensureValidatedDto } from '../utils/dto-validator';
import { noteEmailProvenInRequest } from './caller-liveness';
import {
  DESTINATION_HASH_KEY,
  codesMatch,
  consumeToken,
  hashDestination,
  isIssuedFor,
  reserveAttempt,
} from './verification-code';

/**
 * Email Verification Service
 *
 * Handles email verification workflow:
 * - Generate verification codes
 * - Send verification emails
 * - Verify codes with token generation
 * - Resend with rate limiting
 *
 * Supports both code-based (6-digit OTP) and link-based verification.
 */
export class EmailVerificationService {
  constructor(
    private readonly verificationTokenRepo: Repository<BaseVerificationToken>,
    private readonly userRepo: Repository<BaseUser>,
    private readonly emailProvider: EmailProvider,
    private readonly storageAdapter: StorageAdapter,
    private readonly config: NAuthConfig,
    private readonly clientInfoService: ClientInfoService,
    private readonly logger: NAuthLogger,
    private readonly hookRegistry: HookRegistryService,
    private readonly auditService?: AuthAuditService, // Optional - audit trail service (enabled via config.auditLogs.enabled)
  ) {}

  /**
   * Send verification email to user
   * Generates a new verification code and sends it via email
   *
   * @param dto - Request DTO containing sub, baseUrl, and skipAlreadyVerifiedCheck
   * @returns Response DTO with verification token ID
   */
  async sendVerificationEmail(dto: SendVerificationEmailDTO): Promise<SendVerificationEmailResponseDTO> {
    dto = await ensureValidatedDto(SendVerificationEmailDTO, dto);
    const { sub, baseUrl, skipAlreadyVerifiedCheck = false, challengeSessionId, challengeSessionToken } = dto;
    // Get rate limit configuration from config (moved to signup.emailVerification)
    const rateLimitMax = this.config.signup?.emailVerification?.rateLimitMax || 3;
    const rateLimitWindow = this.config.signup?.emailVerification?.rateLimitWindow || 3600; // 1 hour in seconds

    // Check rate limit - use sub for rate limiting
    const rateLimitKey = `email-verification:${sub}`;

    // Check if key exists and has valid TTL (not expired)
    const ttlBefore = await this.storageAdapter.ttl(rateLimitKey);
    // Window is expired if: key doesn't exist (-1), expired (<0), or TTL is longer than configured window (config changed)
    const isWindowExpired = ttlBefore === -1 || ttlBefore < 0 || ttlBefore > rateLimitWindow;

    // If TTL is longer than configured window (config changed), delete the old key to reset it
    // This ensures the new window uses the current rateLimitWindow instead of preserving old expiry
    if (ttlBefore > rateLimitWindow) {
      await this.storageAdapter.del(rateLimitKey);
    }

    // Increment counter (will reset to 1 if key expired or doesn't exist)
    // Pass TTL so new records are created with correct expiry immediately
    const currentCount = await this.storageAdapter.incr(rateLimitKey, isWindowExpired ? rateLimitWindow : undefined);

    // If we created a new window, log it
    if (isWindowExpired && currentCount === 1) {
      this.logger?.debug?.(
        `Rate limit window reset for email verification: sub=${sub}, window=${rateLimitWindow}s, max=${rateLimitMax}`,
      );
    }

    // Get actual TTL after setting expiry (for error message)
    const actualTtl = await this.storageAdapter.ttl(rateLimitKey);

    this.logger?.debug?.(
      `Email verification rate limit check: sub=${sub}, count=${currentCount}/${rateLimitMax}, ttl=${actualTtl}s, window=${rateLimitWindow}s`,
    );

    if (currentCount > rateLimitMax) {
      this.logger?.error?.(
        `Email rate limit exceeded: sub=${sub}, count=${currentCount}, max=${rateLimitMax}, retryAfter=${actualTtl}s, window=${rateLimitWindow}s. ` +
          `Config: rateLimitMax=${this.config.signup?.emailVerification?.rateLimitMax}, rateLimitWindow=${this.config.signup?.emailVerification?.rateLimitWindow}`,
      );
      throw new NAuthException(
        AuthErrorCode.RATE_LIMIT_EMAIL,
        'Too many verification emails sent. Please try again later.',
        {
          retryAfter: actualTtl > 0 ? actualTtl : rateLimitWindow,
          currentCount,
          maxAttempts: rateLimitMax,
        },
      );
    }

    // Check if user already has a pending verification token
    const user = (await this.userRepo.findOne({ where: { sub } })) as IUser | null;
    if (!user) {
      throw new NAuthException(AuthErrorCode.NOT_FOUND, 'User not found');
    }

    // Check resend delay to prevent abuse
    const resendDelay = this.config.signup?.emailVerification?.resendDelay ?? 60; // 1 minute default
    const lastToken = (await this.verificationTokenRepo.findOne({
      where: { userId: user.id, type: 'email' },
      order: { createdAt: 'DESC' },
    })) as IVerificationToken | null;

    // The resend delay only holds back a still-outstanding (unused) code. A code that has
    // already been entered doesn't gate the next one — e.g. email MFA setup right after signup,
    // where the newest email token is the VERIFY_EMAIL code the user just used. The
    // rateLimitMax/rateLimitWindow cap above still bounds how many emails go out. See GH #6.
    // A code sent to a previous address does not hold back one for the current address either:
    // it can no longer be used, so the new address needs its own.
    if (lastToken && lastToken.usedAt === null && isIssuedFor(lastToken, user.email)) {
      const secondsSinceLastSend = (Date.now() - lastToken.createdAt.getTime()) / 1000;
      if (secondsSinceLastSend < resendDelay) {
        // Still-valid unused code linked to a challenge: reuse it rather than sending another,
        // as sendMFAEmailCode / sendVerificationSMS do (e.g. a re-login that reuses the
        // VERIFY_EMAIL challenge within the resend delay). See GH #6.
        if (challengeSessionId && lastToken.expiresAt > new Date()) {
          this.logger?.log?.(
            `Resend delay active but linking existing token ${lastToken.id} to new challenge session ${challengeSessionId}. No new email sent.`,
          );
          await this.verificationTokenRepo.update({ id: lastToken.id }, { challengeSessionId });
          // Nothing was sent, so hand back the rateLimitMax window slot taken by the incr above;
          // otherwise a few re-logins within the delay would exhaust the per-window cap. See GH #6.
          await this.storageAdapter.decr(rateLimitKey);
          return { tokenId: lastToken.id as number };
        }
        const waitSeconds = Math.ceil(resendDelay - secondsSinceLastSend);
        throw new NAuthException(
          AuthErrorCode.RATE_LIMIT_RESEND,
          `Please wait ${waitSeconds} seconds before requesting another code`,
          {
            retryAfter: waitSeconds,
            resendDelay,
          },
        );
      }
    }

    // Only check "already verified" if not skipping (skip for MFA contexts where codes are needed even if email is verified)
    if (!skipAlreadyVerifiedCheck && user.isEmailVerified) {
      throw new NAuthException(AuthErrorCode.ALREADY_VERIFIED, 'Email already verified');
    }

    // Invalidate existing tokens - use internal id for database query
    await this.verificationTokenRepo.update(
      {
        userId: user.id, // Use internal id for foreign key query
        type: 'email',
        usedAt: IsNull(), // Only invalidate unused tokens
      },
      {
        usedAt: new Date(), // Mark as used to invalidate
      },
    );

    // Generate verification code (6 digits)
    const code = this.generateCode();

    // Generate verification token (for link-based verification)
    const token = this.generateToken();
    const tokenHash = this.hashToken(token);

    // Create verification token - use internal id for foreign key
    // Get client info internally
    const clientInfo = this.clientInfoService.get();
    const ipAddress = clientInfo.ipAddress;
    const userAgent = clientInfo.userAgent;

    const verificationToken = this.verificationTokenRepo.create({
      userId: user.id, // Use internal id for foreign key
      challengeSessionId: challengeSessionId ?? null, // Link to challenge session if provided
      type: 'email',
      token: tokenHash,
      code,
      expiresAt: new Date(Date.now() + (this.config.signup?.emailVerification?.expiresIn || 3600) * 1000), // Default: 1 hour
      attempts: 0,
      ipAddress,
      userAgent,
      // The code only verifies the address it is about to be sent to
      metadata: { [DESTINATION_HASH_KEY]: hashDestination(user.email) },
    });

    await this.verificationTokenRepo.save(verificationToken);

    // Generate verification link if baseUrl is provided (from DTO or config)
    // Use config baseUrl if DTO doesn't provide one
    const effectiveBaseUrl = baseUrl || this.config.signup?.emailVerification?.baseUrl;
    // Link includes both session token and code for cross-browser/device verification
    // Session token allows verification in fresh browser window (no localStorage needed)
    const verificationLink = effectiveBaseUrl
      ? this.buildVerificationLink(effectiveBaseUrl, challengeSessionToken, code)
      : undefined;

    // Calculate expiry in minutes for template (same logic as MFA email)
    const expiryMinutes = Math.ceil((this.config.signup?.emailVerification?.expiresIn || 3600) / 60);

    // Send email (link is optional - only sent if provided)
    await this.emailProvider.sendVerificationEmail(user.email, code, verificationLink, expiryMinutes);

    // ============================================================================
    // Audit: Record email verification request
    // ============================================================================
    try {
      await this.auditService?.recordEvent({
        userId: user.id,
        eventType: AuthAuditEventType.EMAIL_VERIFICATION_REQUESTED,
        eventStatus: 'INFO',
        metadata: {},
        // Client info automatically included from context
      });
    } catch (auditError) {
      // Non-blocking: Log but continue
      const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
      this.logger?.error?.(`Failed to record EMAIL_VERIFICATION_REQUESTED audit event: ${errorMessage}`, {
        error: auditError,
        userId: user.id,
      });
    }

    return { tokenId: (verificationToken as unknown as IVerificationToken).id };
  }

  /**
   * Send MFA email code (for Email MFA challenge during login)
   * Generates a new verification code and sends it via email using the mfaEmailCode template
   *
   * @param dto - Request DTO containing sub and skipAlreadyVerifiedCheck
   * @returns Response DTO with verification token ID
   */
  async sendMFAEmailCode(dto: SendVerificationEmailDTO): Promise<SendVerificationEmailResponseDTO> {
    dto = await ensureValidatedDto(SendVerificationEmailDTO, dto);
    const { sub, skipAlreadyVerifiedCheck = false, challengeSessionId } = dto;

    // Get rate limit configuration from config (moved to signup.emailVerification)
    const rateLimitMax = this.config.signup?.emailVerification?.rateLimitMax || 3;
    const rateLimitWindow = this.config.signup?.emailVerification?.rateLimitWindow || 3600; // 1 hour in seconds

    // Check rate limit - use sub for rate limiting
    const rateLimitKey = `email-verification:${sub}`;

    // Check if key exists and has valid TTL (not expired)
    const ttlBefore = await this.storageAdapter.ttl(rateLimitKey);
    // Window is expired if: key doesn't exist (-1), expired (<0), or TTL is longer than configured window (config changed)
    const isWindowExpired = ttlBefore === -1 || ttlBefore < 0 || ttlBefore > rateLimitWindow;

    // If TTL is longer than configured window (config changed), delete the old key to reset it
    // This ensures the new window uses the current rateLimitWindow instead of preserving old expiry
    if (ttlBefore > rateLimitWindow) {
      await this.storageAdapter.del(rateLimitKey);
    }

    // Increment counter (will reset to 1 if key expired or doesn't exist)
    // Pass TTL so new records are created with correct expiry immediately
    const currentCount = await this.storageAdapter.incr(rateLimitKey, isWindowExpired ? rateLimitWindow : undefined);

    // If we created a new window, log it
    if (isWindowExpired && currentCount === 1) {
      this.logger?.debug?.(
        `Rate limit window reset for MFA email code: sub=${sub}, window=${rateLimitWindow}s, max=${rateLimitMax}`,
      );
    }

    // Get actual TTL after setting expiry (for error message)
    const actualTtl = await this.storageAdapter.ttl(rateLimitKey);

    this.logger?.debug?.(
      `MFA email rate limit check: sub=${sub}, count=${currentCount}/${rateLimitMax}, ttl=${actualTtl}s, window=${rateLimitWindow}s`,
    );

    if (currentCount > rateLimitMax) {
      this.logger?.error?.(
        `MFA email rate limit exceeded: sub=${sub}, count=${currentCount}, max=${rateLimitMax}, retryAfter=${actualTtl}s, window=${rateLimitWindow}s. ` +
          `Config: rateLimitMax=${this.config.signup?.emailVerification?.rateLimitMax}, rateLimitWindow=${this.config.signup?.emailVerification?.rateLimitWindow}`,
      );
      throw new NAuthException(
        AuthErrorCode.RATE_LIMIT_EMAIL,
        'Too many MFA email codes sent. Please try again later.',
        {
          retryAfter: actualTtl > 0 ? actualTtl : rateLimitWindow,
          currentCount,
          maxAttempts: rateLimitMax,
        },
      );
    }

    // Check if user already has a pending verification token
    const user = (await this.userRepo.findOne({ where: { sub } })) as IUser | null;
    if (!user) {
      throw new NAuthException(AuthErrorCode.NOT_FOUND, 'User not found');
    }

    // Check resend delay to prevent abuse
    const resendDelay = this.config.signup?.emailVerification?.resendDelay ?? 60; // 1 minute default
    this.logger?.debug?.(
      `Email resend delay check: sub=${sub}, resendDelay=${resendDelay}s, config=${this.config.signup?.emailVerification?.resendDelay}`,
    );
    const lastToken = (await this.verificationTokenRepo.findOne({
      where: { userId: user.id, type: 'email' },
      order: { createdAt: 'DESC' },
    })) as IVerificationToken | null;

    // A used code doesn't hold back the next one (it's already been entered); only an
    // outstanding unused code gates a resend. The rateLimitMax/rateLimitWindow cap above still
    // applies. See GH #6. A code sent to a previous address does not hold back one for the
    // current address either: it can no longer be used, so the new address needs its own.
    if (lastToken && lastToken.usedAt === null && isIssuedFor(lastToken, user.email)) {
      const secondsSinceLastSend = (Date.now() - lastToken.createdAt.getTime()) / 1000;
      this.logger?.debug?.(
        `Email last token: tokenId=${lastToken.id}, createdAt=${lastToken.createdAt.toISOString()}, secondsSince=${secondsSinceLastSend.toFixed(1)}s`,
      );
      if (secondsSinceLastSend < resendDelay) {
        const waitSeconds = Math.ceil(resendDelay - secondsSinceLastSend);

        // If challengeSessionId is provided and token is still valid, link it to the new challenge session
        // This allows the token to be found by the new session (e.g., during rapid re-logins)
        if (challengeSessionId && lastToken.expiresAt > new Date()) {
          this.logger?.log?.(
            `Resend delay active but linking existing token ${lastToken.id} to new challenge session ${challengeSessionId}. No new email sent.`,
          );
          await this.verificationTokenRepo.update({ id: lastToken.id }, { challengeSessionId });
          // Nothing was sent, so hand back the rateLimitMax window slot taken by the incr above;
          // otherwise a few re-logins within the delay would exhaust the per-window cap. See GH #6.
          await this.storageAdapter.decr(rateLimitKey);
          // Return success response with existing token ID (no new email sent)
          return { tokenId: lastToken.id as number };
        }

        this.logger?.warn?.(
          `Email resend rate limit: sub=${sub}, wait=${waitSeconds}s, delay=${resendDelay}s, secondsSince=${secondsSinceLastSend.toFixed(1)}s`,
        );
        throw new NAuthException(
          AuthErrorCode.RATE_LIMIT_RESEND,
          `Please wait ${waitSeconds} seconds before requesting another code`,
          {
            retryAfter: waitSeconds,
            resendDelay,
          },
        );
      }
    }

    // Only check "already verified" if not skipping (skip for MFA contexts where codes are needed even if email is verified)
    if (!skipAlreadyVerifiedCheck && user.isEmailVerified) {
      throw new NAuthException(AuthErrorCode.ALREADY_VERIFIED, 'Email already verified');
    }

    // Invalidate existing tokens - use internal id for database query
    await this.verificationTokenRepo.update(
      {
        userId: user.id, // Use internal id for foreign key query
        type: 'email',
        usedAt: IsNull(), // Only invalidate unused tokens
      },
      {
        usedAt: new Date(), // Mark as used to invalidate
      },
    );

    // Generate verification code (6 digits)
    const code = this.generateCode();

    // Generate verification token (for link-based verification)
    const token = this.generateToken();
    const tokenHash = this.hashToken(token);

    // Create verification token - use internal id for foreign key
    // Get client info internally
    const clientInfo = this.clientInfoService.get();
    const ipAddress = clientInfo.ipAddress;
    const userAgent = clientInfo.userAgent;

    const verificationToken = this.verificationTokenRepo.create({
      userId: user.id, // Use internal id for foreign key
      challengeSessionId: challengeSessionId ?? null, // Link to challenge session if provided
      type: 'email',
      token: tokenHash,
      code,
      expiresAt: new Date(Date.now() + (this.config.signup?.emailVerification?.expiresIn || 3600) * 1000), // Default: 1 hour
      attempts: 0,
      ipAddress,
      userAgent,
      // The code only verifies the address it is about to be sent to
      metadata: { [DESTINATION_HASH_KEY]: hashDestination(user.email) },
    });

    await this.verificationTokenRepo.save(verificationToken);

    // Calculate expiry in minutes for template
    const expiryMinutes = Math.ceil((this.config.signup?.emailVerification?.expiresIn || 3600) / 60);

    // Send MFA email code (uses mfaEmailCode template, no link)
    await this.emailProvider.sendMFAEmailCode(user.email, code, expiryMinutes);

    // ============================================================================
    // Audit: Record MFA email code request
    // ============================================================================
    try {
      await this.auditService?.recordEvent({
        userId: user.id,
        eventType: AuthAuditEventType.EMAIL_VERIFICATION_REQUESTED,
        eventStatus: 'INFO',
        metadata: {
          mfaContext: true,
        },
        // Client info automatically included from context
      });
    } catch (auditError) {
      // Non-blocking: Log but continue
      const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
      this.logger?.error?.(`Failed to record MFA email code audit event: ${errorMessage}`, {
        error: auditError,
        userId: user.id,
      });
    }

    return { tokenId: (verificationToken as unknown as IVerificationToken).id };
  }

  /**
   * Verify email with code (6-digit OTP)
   * Marks email as verified and activates user account
   *
   * @param dto - Request DTO containing email and code
   * @returns Response DTO with success message
   */
  async verifyEmailWithCode(dto: VerifyEmailWithCodeDTO): Promise<VerifyEmailResponseDTO> {
    dto = await ensureValidatedDto(VerifyEmailWithCodeDTO, dto);
    const { email, code, challengeSessionId } = dto;
    // ============================================================================
    // Security: Rate limit configuration
    // IP-based rate limiting applies only to INVALID attempts to prevent brute force
    // Valid codes should not be blocked by IP rate limits
    // ============================================================================
    const maxAttemptsPerIP = this.config.signup?.emailVerification?.maxAttemptsPerIP ?? 20;
    const attemptWindow = this.config.signup?.emailVerification?.attemptWindow ?? 3600; // 1 hour
    const clientInfo = this.clientInfoService.get();

    // Find user by email
    const user = await this.userRepo.findOne({ where: { email } });
    if (!user) {
      throw new NAuthException(AuthErrorCode.NOT_FOUND, 'User not found');
    }

    // Find the outstanding code for this user.
    // If challengeSessionId is provided, the code must belong to that specific session, which
    // prevents old codes from being used with new challenge sessions.
    //
    // SECURITY: the submitted code is deliberately NOT part of the lookup. Matching on it
    // meant a wrong guess never found the token, so its attempt counter, the per-user limit
    // and the challenge attempt limit were never reached and guessing was unlimited.
    const whereClause = {
      userId: user.id,
      type: 'email' as const,
      usedAt: IsNull(),
      ...(challengeSessionId !== undefined && { challengeSessionId }), // Include if provided
    };

    const verificationToken = (await this.verificationTokenRepo.findOne({
      where: whereClause,
      order: { createdAt: 'DESC' },
    })) as IVerificationToken | null;

    // ============================================================================
    // Security: Increment IP rate limit for invalid attempts only
    // Valid codes are not blocked by it; the per-code attempt limit below is what bounds guessing
    // ============================================================================
    const incrementIPRateLimit = async (): Promise<void> => {
      if (clientInfo.ipAddress) {
        const ipRateLimitKey = `verify-attempts:ip:${clientInfo.ipAddress}`;
        const ipAttempts = await this.storageAdapter.incr(ipRateLimitKey);

        if (ipAttempts === 1) {
          await this.storageAdapter.expire(ipRateLimitKey, attemptWindow);
        }

        if (ipAttempts > maxAttemptsPerIP) {
          throw new NAuthException(
            AuthErrorCode.VERIFICATION_TOO_MANY_ATTEMPTS,
            'Too many verification attempts from this IP. Please try again later.',
          );
        }
      }
    };

    // No outstanding code, or the code was sent to an address this account no longer has
    if (!verificationToken || !isIssuedFor(verificationToken, user.email)) {
      await incrementIPRateLimit();
      throw new NAuthException(AuthErrorCode.VERIFICATION_CODE_INVALID, 'Invalid or expired verification code');
    }

    // Check expiry
    const isExpired = verificationToken.isExpired
      ? verificationToken.isExpired()
      : verificationToken.expiresAt < new Date();
    if (isExpired) {
      // Expired token - increment IP rate limit
      await incrementIPRateLimit();
      throw new NAuthException(AuthErrorCode.VERIFICATION_CODE_EXPIRED, 'Verification code has expired');
    }

    // ============================================================================
    // Security: count this attempt against the code BEFORE comparing (configurable, default 3)
    // The increment is atomic and conditional, so the limit holds under concurrent guesses.
    // ============================================================================
    const maxAttempts = this.config.signup?.emailVerification?.maxAttempts ?? 3;
    const attemptReserved = await reserveAttempt(this.verificationTokenRepo, verificationToken.id, maxAttempts);
    if (!attemptReserved) {
      // Token exceeded max attempts - increment IP rate limit
      await incrementIPRateLimit();
      throw new NAuthException(
        AuthErrorCode.VERIFICATION_TOO_MANY_ATTEMPTS,
        'Too many failed attempts. Request a new code.',
      );
    }
    verificationToken.attempts += 1;

    // ============================================================================
    // Security: Rate limit verification attempts per user (for invalid attempts only)
    // Valid codes should not be blocked by user rate limits
    // ============================================================================
    const maxAttemptsPerUser = this.config.signup?.emailVerification?.maxAttemptsPerUser ?? 10;

    // Helper to increment user rate limit (only for invalid attempts)
    const incrementUserRateLimit = async (): Promise<void> => {
      const userRateLimitKey = `verify-attempts:user:${user.id}`;
      const userAttempts = await this.storageAdapter.incr(userRateLimitKey);

      if (userAttempts === 1) {
        await this.storageAdapter.expire(userRateLimitKey, attemptWindow);
      }

      if (userAttempts > maxAttemptsPerUser) {
        throw new NAuthException(
          AuthErrorCode.VERIFICATION_TOO_MANY_ATTEMPTS,
          'Too many verification attempts. Please try again later.',
        );
      }
    };

    // Invalid code - the attempt stays counted
    if (!codesMatch(verificationToken.code, code)) {
      // ============================================================================
      // Audit: Record email verification failure
      // ============================================================================
      try {
        await this.auditService?.recordEvent({
          userId: user.id as number,
          eventType: AuthAuditEventType.EMAIL_VERIFICATION_FAILED,
          eventStatus: 'FAILURE',
          reason: 'invalid_code',
          description: 'Invalid verification code provided',
          // Client info automatically included from context
          metadata: {
            attempts: verificationToken.attempts,
          },
        });
      } catch (auditError) {
        // Non-blocking: Log but continue
        const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
        this.logger?.error?.(`Failed to record EMAIL_VERIFICATION_FAILED audit event: ${errorMessage}`, {
          error: auditError,
          userId: user.id,
        });
      }

      // Invalid code - increment both IP and user rate limits
      await incrementIPRateLimit();
      await incrementUserRateLimit();

      throw new NAuthException(AuthErrorCode.VERIFICATION_CODE_INVALID, 'Invalid verification code', {
        attemptsRemaining: Math.max(0, maxAttempts - verificationToken.attempts),
      });
    }

    // ============================================================================
    // Code is valid - proceed without rate limit checks
    // Valid codes should always be allowed through
    // ============================================================================

    const verificationMethod = this.config.signup?.verificationMethod ?? 'email';
    const wasOnboardingCompleteBefore =
      verificationMethod === 'none'
        ? true
        : verificationMethod === 'email'
          ? !!user.isEmailVerified
          : verificationMethod === 'phone'
            ? !!user.isPhoneVerified
            : verificationMethod === 'both'
              ? !!user.isEmailVerified && !!user.isPhoneVerified
              : !!user.isEmailVerified;

    // Store initial verification status to detect changes
    const wasEmailVerified = Boolean(user.isEmailVerified);

    // Mark token as used. Conditional on it still being unused, so one code cannot be
    // redeemed by two requests at once.
    if (!(await consumeToken(this.verificationTokenRepo, verificationToken.id))) {
      throw new NAuthException(AuthErrorCode.VERIFICATION_CODE_INVALID, 'Invalid or expired verification code');
    }

    // Update user - use internal id for database update
    // Only update if not already verified to avoid unnecessary DB write
    if (!wasEmailVerified) {
      await this.userRepo.update(user.id, {
        isEmailVerified: true,
        // Auto-activate if not already active
        isActive: true,
      });
    }
    // This request proved the email itself. A sign-in step that later finds the email proven
    // must not mistake that for the account having been claimed by someone else.
    noteEmailProvenInRequest(user.id as number);

    // ============================================================================
    // Audit: Record email verification success
    // ============================================================================
    try {
      await this.auditService?.recordEvent({
        userId: user.id,
        eventType: AuthAuditEventType.EMAIL_VERIFIED,
        eventStatus: 'SUCCESS',
        metadata: {
          verificationMethod: 'code',
        },
        // Client info automatically included from context
      });
    } catch (auditError) {
      // Non-blocking: Log but continue
      const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
      this.logger?.error?.(`Failed to record EMAIL_VERIFIED audit event: ${errorMessage}`, {
        error: auditError,
        userId: user.id,
      });
    }

    // ============================================================================
    // Hook: Execute user profile updated hooks
    // ============================================================================
    // Fire hook if verification status changed (false→true OR true→false)
    // This ensures hook fires consistently on any status change
    if (wasEmailVerified !== true) {
      try {
        // Refetch user to get complete updated state
        const updatedUser = (await this.userRepo.findOne({ where: { id: user.id } })) as IUser | null;
        if (updatedUser) {
          // Get client info from ClientInfoService
          const clientInfo = this.clientInfoService.get();

          // Execute hooks (non-blocking) with actual old/new values
          await this.hookRegistry.executeUserProfileUpdated({
            user: updatedUser,
            changedFields: [
              {
                fieldName: 'isEmailVerified',
                oldValue: wasEmailVerified,
                newValue: true,
              },
            ],
            updateSource: 'email_verification',
            clientInfo: {
              ipAddress: clientInfo.ipAddress,
              userAgent: clientInfo.userAgent,
              ipCountry: clientInfo.ipCountry,
              ipCity: clientInfo.ipCity,
            },
          });

          const isOnboardingCompleteNow =
            verificationMethod === 'none'
              ? true
              : verificationMethod === 'email'
                ? !!updatedUser.isEmailVerified
                : verificationMethod === 'phone'
                  ? !!updatedUser.isPhoneVerified
                  : verificationMethod === 'both'
                    ? !!updatedUser.isEmailVerified && !!updatedUser.isPhoneVerified
                    : !!updatedUser.isEmailVerified;

          // Fire onboarding completed only on the transition to "complete" to avoid duplicate welcome emails.
          if (!wasOnboardingCompleteBefore && isOnboardingCompleteNow) {
            await this.hookRegistry.executeOnboardingCompleted(updatedUser, {
              verificationMethod,
              source: 'email_verification',
              completedAt: new Date(),
            });
          }
        }
      } catch (hookError) {
        // Non-blocking: Log but continue
        const errorMessage = hookError instanceof Error ? hookError.message : 'Unknown error';
        this.logger?.error?.(`Failed to execute userProfileUpdated hooks: ${errorMessage}`, {
          error: hookError,
          userId: user.id,
        });
      }
    }

    // TODO: maybe refactor to return user save user query in parent function
    return {
      message: 'Email verified successfully. Please log in to continue.',
    };
  }

  /**
   * Verify email with link token
   * Marks email as verified and activates user account
   *
   * @param dto - Request DTO containing token
   * @returns Response DTO with success message
   */
  async verifyEmailWithToken(dto: VerifyEmailWithTokenDTO): Promise<VerifyEmailResponseDTO> {
    dto = await ensureValidatedDto(VerifyEmailWithTokenDTO, dto);
    const { token } = dto;
    const tokenHash = this.hashToken(token);

    // Find verification token
    const verificationToken = (await this.verificationTokenRepo.findOne({
      where: {
        token: tokenHash,
        type: 'email',
        usedAt: IsNull(),
      },
    })) as IVerificationToken | null;

    if (!verificationToken) {
      throw new NAuthException(AuthErrorCode.VERIFICATION_CODE_INVALID, 'Invalid or expired verification link');
    }

    // Check expiry
    const isExpired = verificationToken.isExpired
      ? verificationToken.isExpired()
      : verificationToken.expiresAt < new Date();
    if (isExpired) {
      throw new NAuthException(AuthErrorCode.VERIFICATION_CODE_EXPIRED, 'Verification link has expired');
    }

    // Mark token as used
    verificationToken.usedAt = new Date();
    await this.verificationTokenRepo.save(verificationToken);

    // Get user for audit logging
    const user = (await this.userRepo.findOne({
      where: { id: verificationToken.userId },
    })) as IUser | null;

    const verificationMethod = this.config.signup?.verificationMethod ?? 'email';
    // If user is missing (edge case), we still mark token used and attempt the update,
    // but we skip audit + hooks since we can't reliably build metadata without the user entity.
    const wasOnboardingCompleteBefore = !user
      ? false
      : verificationMethod === 'none'
        ? true
        : verificationMethod === 'email'
          ? !!user.isEmailVerified
          : verificationMethod === 'phone'
            ? !!user.isPhoneVerified
            : verificationMethod === 'both'
              ? !!user.isEmailVerified && !!user.isPhoneVerified
              : !!user.isEmailVerified;

    // Store initial verification status to detect changes
    const wasEmailVerified = Boolean(user?.isEmailVerified);

    // Update user - only update if not already verified to avoid unnecessary DB write
    if (!wasEmailVerified) {
      await this.userRepo.update(verificationToken.userId, {
        isEmailVerified: true,
        // Auto-activate if not already active
        isActive: true,
      });
    }
    noteEmailProvenInRequest(verificationToken.userId as number);

    // ============================================================================
    // Audit: Record email verification success (token-based)
    // ============================================================================
    if (user) {
      try {
        await this.auditService?.recordEvent({
          userId: user.id,
          eventType: AuthAuditEventType.EMAIL_VERIFIED,
          eventStatus: 'SUCCESS',
          metadata: {
            verificationMethod: 'token',
          },
          // Client info automatically included from context
        });
      } catch (auditError) {
        // Non-blocking: Log but continue
        const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
        this.logger?.error?.(`Failed to record EMAIL_VERIFIED audit event (token-based): ${errorMessage}`, {
          error: auditError,
          userId: user.id,
        });
      }
    }

    // ============================================================================
    // Hook: Execute user profile updated hooks
    // ============================================================================
    // Fire hook if verification status changed (false→true OR true→false)
    // This ensures hook fires consistently on any status change
    if (user && wasEmailVerified !== true) {
      try {
        // Refetch user to get complete updated state
        const updatedUser = (await this.userRepo.findOne({ where: { id: user.id } })) as IUser | null;
        if (updatedUser) {
          // Get client info from ClientInfoService
          const clientInfo = this.clientInfoService.get();

          // Execute hooks (non-blocking) with actual old/new values
          await this.hookRegistry.executeUserProfileUpdated({
            user: updatedUser,
            changedFields: [
              {
                fieldName: 'isEmailVerified',
                oldValue: wasEmailVerified,
                newValue: true,
              },
            ],
            updateSource: 'email_verification',
            clientInfo: {
              ipAddress: clientInfo.ipAddress,
              userAgent: clientInfo.userAgent,
              ipCountry: clientInfo.ipCountry,
              ipCity: clientInfo.ipCity,
            },
          });

          const isOnboardingCompleteNow =
            verificationMethod === 'none'
              ? true
              : verificationMethod === 'email'
                ? !!updatedUser.isEmailVerified
                : verificationMethod === 'phone'
                  ? !!updatedUser.isPhoneVerified
                  : verificationMethod === 'both'
                    ? !!updatedUser.isEmailVerified && !!updatedUser.isPhoneVerified
                    : !!updatedUser.isEmailVerified;

          // Fire onboarding completed only on the transition to "complete" to avoid duplicate welcome emails.
          if (!wasOnboardingCompleteBefore && isOnboardingCompleteNow) {
            await this.hookRegistry.executeOnboardingCompleted(updatedUser, {
              verificationMethod,
              source: 'email_verification',
              completedAt: new Date(),
            });
          }
        }
      } catch (hookError) {
        // Non-blocking: Log but continue
        const errorMessage = hookError instanceof Error ? hookError.message : 'Unknown error';
        this.logger?.error?.(`Failed to execute userProfileUpdated hooks: ${errorMessage}`, {
          error: hookError,
          userId: user.id,
        });
      }
    }

    return {
      message: 'Email verified successfully. Please log in to continue.',
    };
  }

  /**
   * Resend verification email
   * Supports both sub and email-based resend
   *
   * @param dto - Request DTO containing sub or email, and optional baseUrl
   * @returns Response DTO with verification token ID
   */
  async resendVerificationEmail(dto: ResendVerificationEmailDTO): Promise<ResendVerificationEmailResponseDTO> {
    dto = await ensureValidatedDto(ResendVerificationEmailDTO, dto);
    // Validate that either sub or email is provided
    if (!dto.sub && !dto.email) {
      throw new NAuthException(AuthErrorCode.VALIDATION_FAILED, 'Either sub or email must be provided');
    }

    if (dto.sub) {
      return this.resendVerificationEmailBySub(dto.sub, dto.baseUrl, dto.challengeSessionId);
    }

    return this.resendVerificationEmailByEmail(dto.email!, dto.baseUrl, dto.challengeSessionId);
  }

  private async resendVerificationEmailBySub(
    sub: string,
    baseUrl?: string,
    challengeSessionId?: number,
  ): Promise<ResendVerificationEmailResponseDTO> {
    // Get user by sub to get internal id
    const user = await this.userRepo.findOne({ where: { sub } });
    if (!user) {
      throw new NAuthException(AuthErrorCode.NOT_FOUND, 'User not found');
    }

    // Check resend delay - use config value (default 60 seconds)
    const resendDelay = this.config.signup?.emailVerification?.resendDelay ?? 60;
    const lastToken = (await this.verificationTokenRepo.findOne({
      where: { userId: user.id, type: 'email' },
      order: { createdAt: 'DESC' },
    })) as IVerificationToken | null;

    if (lastToken && isIssuedFor(lastToken, user.email)) {
      const secondsSinceLastSend = (Date.now() - lastToken.createdAt.getTime()) / 1000;
      if (secondsSinceLastSend < resendDelay) {
        const waitSeconds = Math.ceil(resendDelay - secondsSinceLastSend);
        throw new NAuthException(
          AuthErrorCode.RATE_LIMIT_RESEND,
          `Please wait ${waitSeconds} seconds before requesting another code`,
          {
            retryAfter: waitSeconds,
            resendDelay,
          },
        );
      }
    }

    // Send new verification email - use sub (external identifier)
    // Use provided challengeSessionId if available, otherwise preserve from last token
    // Use config baseUrl if not provided in parameters
    const effectiveBaseUrl = baseUrl || this.config.signup?.emailVerification?.baseUrl;
    const dto = Object.assign(new SendVerificationEmailDTO(), {
      sub,
      baseUrl: effectiveBaseUrl,
      challengeSessionId: challengeSessionId ?? lastToken?.challengeSessionId ?? undefined,
    });
    return this.sendVerificationEmail(dto);
  }

  private async resendVerificationEmailByEmail(
    email: string,
    baseUrl?: string,
    challengeSessionId?: number,
  ): Promise<ResendVerificationEmailResponseDTO> {
    const user = (await this.userRepo.findOne({ where: { email } })) as IUser | null;
    if (!user) {
      throw new NAuthException(AuthErrorCode.NOT_FOUND, 'User not found');
    }

    return this.resendVerificationEmailBySub(user.sub, baseUrl, challengeSessionId);
  }

  /**
   * Generate 6-digit verification code
   * @returns 6-digit numeric code
   */
  private generateCode(): string {
    // crypto.randomInt (CSPRNG) over [100000, 999999]. Math.random() is a non-crypto
    // PRNG whose state is recoverable from observed codes, making future codes predictable.
    return crypto.randomInt(100000, 1000000).toString();
  }

  /**
   * Generate secure random token
   * @returns Random token (32 bytes, hex encoded)
   */
  private generateToken(): string {
    return crypto.randomBytes(32).toString('hex');
  }

  /**
   * Hash token with SHA-256
   * @param token - Plain token
   * @returns Hashed token
   */
  private hashToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  /**
   * Build verification link with session token and code
   * Preserves existing query parameters and hash fragments
   *
   * @param baseUrl - Base URL provided by consumer app
   * @param sessionToken - Challenge session token (UUID) to include in link
   * @param code - Verification code to append
   * @returns Full verification link with session and code query params
   *
   * @example
   * ```typescript
   * const link = this.buildVerificationLink('https://app.com/verify', 'uuid-session-token', '456789');
   * // https://app.com/verify?session=uuid-session-token&code=456789
   *
   * const link2 = this.buildVerificationLink('https://app.com/verify?from=email#section', 'uuid-token', '456789');
   * // https://app.com/verify?from=email&session=uuid-token&code=456789#section
   * ```
   */
  private buildVerificationLink(baseUrl: string, sessionToken: string | null | undefined, code: string): string {
    // ============================================================================
    // Preserve hash fragments and avoid duplicating separators
    // ============================================================================
    // WHY: `#` should remain at the end and query separators must be correct.
    const hashIndex = baseUrl.indexOf('#');
    const base = hashIndex === -1 ? baseUrl : baseUrl.slice(0, hashIndex);
    const hash = hashIndex === -1 ? '' : baseUrl.slice(hashIndex);
    const hasQuery = base.includes('?');
    const needsSeparator = !(base.endsWith('?') || base.endsWith('&'));
    const separator = hasQuery ? (needsSeparator ? '&' : '') : '?';

    // Build query parameters
    // Session token enables verification in fresh browser (no localStorage needed)
    const sessionParam = sessionToken ? `session=${encodeURIComponent(sessionToken)}` : '';
    const codeParam = `code=${encodeURIComponent(code)}`;
    const queryParams = sessionToken ? `${sessionParam}&${codeParam}` : codeParam;

    return `${base}${separator}${queryParams}${hash}`;
  }
}
