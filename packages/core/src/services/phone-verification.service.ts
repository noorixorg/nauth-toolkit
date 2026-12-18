import { Repository, IsNull } from 'typeorm';
import { IUser, IVerificationToken } from '../interfaces/entities.interface';
import { BaseVerificationToken, BaseUser, BaseMFADevice } from '../entities';
import { SMSProvider } from '../interfaces/provider.interface';
import { StorageAdapter } from '../interfaces/storage-adapter.interface';
import { NAuthConfig } from '../interfaces/config.interface';
import { ClientInfoService } from './client-info.service';
import { InternalAuthAuditService as AuthAuditService } from './auth-audit.service';
import { AuthAuditEventType } from '../enums/auth-audit-event-type.enum';
import { NAuthException } from '../exceptions/nauth.exception';
import { AuthErrorCode } from '../enums/error-codes.enum';
import { MFAMethod } from '../enums/mfa-method.enum';
import { NAuthLogger } from '../utils/nauth-logger';
import { HookRegistryService } from './hook-registry.service';
import {
  SendVerificationSMSDTO,
  SendVerificationSMSResponseDTO,
  SetPhoneAndSendVerificationDTO,
  SetPhoneAndSendVerificationResponseDTO,
  VerifyPhoneWithCodeDTO,
  VerifyPhoneResponseDTO,
  ResendVerificationSMSDTO,
  ResendVerificationSMSResponseDTO,
} from '../dto/verify-phone.dto';
import { VerifyPhoneWithCodeBySubDTO } from '../dto/verify-phone-by-sub.dto';
import * as crypto from 'crypto';
import { ensureValidatedDto } from '../utils/dto-validator';
import {
  DESTINATION_HASH_KEY,
  codesMatch,
  consumeToken,
  hashDestination,
  isIssuedFor,
  reserveAttempt,
} from './verification-code';

/**
 * Phone Verification Service (Core)
 *
 * Database-agnostic phone verification workflow with provider-driven SMS delivery.
 *
 * WHY: Keeps core business logic independent of database and SMS vendors. Databases are
 * injected via repository tokens and SMS via an `SMSProvider` adapter so consumers
 * can plug in Postgres, MySQL, or any SMS provider without code changes.
 *
 * @example
 * ```typescript
 * // Send OTP
 * const tokenId = await phoneVerificationService.sendVerificationSMS('user-sub');
 *
 * // Verify by sub
 * await phoneVerificationService.verifyPhoneWithCodeBySub('user-sub', '123456');
 *
 * // Resend
 * await phoneVerificationService.resendVerificationSMS('user-sub');
 * ```
 */
export class PhoneVerificationService {
  constructor(
    private readonly verificationTokenRepo: Repository<BaseVerificationToken>,
    private readonly userRepo: Repository<BaseUser>,
    private readonly smsProvider: SMSProvider,
    private readonly storageAdapter: StorageAdapter,
    private readonly config: NAuthConfig,
    private readonly clientInfoService: ClientInfoService,
    private readonly logger: NAuthLogger,
    private readonly hookRegistry: HookRegistryService,
    private readonly auditService?: AuthAuditService, // Optional - audit trail service (enabled via config.auditLogs.enabled)
    private readonly mfaDeviceRepository?: Repository<BaseMFADevice>, // Optional - retires SMS MFA devices on phone change
  ) {}

  /**
   * Send verification SMS to user identified by `sub`.
   * Applies rate limits and resend delay, stores hashed token + OTP, and sends via SMS provider.
   *
   * @param dto - Request DTO containing sub and skipAlreadyVerifiedCheck
   * @returns Response DTO with verification token ID
   * @throws {NAuthException} RATE_LIMIT_SMS | NOT_FOUND | PHONE_REQUIRED | ALREADY_VERIFIED | RATE_LIMIT_RESEND
   */
  async sendVerificationSMS(dto: SendVerificationSMSDTO): Promise<SendVerificationSMSResponseDTO> {
    dto = await ensureValidatedDto(SendVerificationSMSDTO, dto);
    const { sub, skipAlreadyVerifiedCheck = true, challengeSessionId } = dto;
    const rateLimitKey = `phone-verification:${sub}`;

    // Get rate limit configuration from config (moved to signup.phoneVerification)
    const rateLimitMax = this.config.signup?.phoneVerification?.rateLimitMax || 3;
    const rateLimitWindow = this.config.signup?.phoneVerification?.rateLimitWindow || 3600; // 1 hour in seconds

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
        `Rate limit window reset for phone verification: sub=${sub}, window=${rateLimitWindow}s, max=${rateLimitMax}`,
      );
    }

    // Get actual TTL after setting expiry (for error message)
    const actualTtl = await this.storageAdapter.ttl(rateLimitKey);

    this.logger?.debug?.(
      `Phone verification rate limit check: sub=${sub}, count=${currentCount}/${rateLimitMax}, ttl=${actualTtl}s, window=${rateLimitWindow}s`,
    );

    if (currentCount > rateLimitMax) {
      this.logger?.error?.(
        `SMS rate limit exceeded: sub=${sub}, count=${currentCount}, max=${rateLimitMax}, retryAfter=${actualTtl}s, window=${rateLimitWindow}s. ` +
          `Config: rateLimitMax=${this.config.signup?.phoneVerification?.rateLimitMax}, rateLimitWindow=${this.config.signup?.phoneVerification?.rateLimitWindow}`,
      );
      throw new NAuthException(
        AuthErrorCode.RATE_LIMIT_SMS,
        `Too many verification SMS sent. Please try again in ${actualTtl > 0 ? actualTtl : rateLimitWindow} seconds`,
        {
          retryAfter: actualTtl > 0 ? actualTtl : rateLimitWindow,
          currentCount,
          maxAttempts: rateLimitMax,
        },
      );
    }

    // Load user by external identifier
    const user = (await this.userRepo.findOne({ where: { sub } })) as IUser | null;
    if (!user) {
      throw new NAuthException(AuthErrorCode.NOT_FOUND, 'User not found');
    }
    if (!user.phone) {
      throw new NAuthException(AuthErrorCode.PHONE_REQUIRED, 'No phone number associated with this account');
    }
    // Only check "already verified" if not skipping (skip for MFA contexts where codes are needed even if phone is verified)
    if (!skipAlreadyVerifiedCheck && user.isPhoneVerified) {
      throw new NAuthException(AuthErrorCode.ALREADY_VERIFIED, 'Phone already verified');
    }

    // Enforce resend delay to prevent abuse
    const resendDelay = this.config.signup?.phoneVerification?.resendDelay ?? 60;
    this.logger?.debug?.(
      `Phone resend delay check: sub=${sub}, resendDelay=${resendDelay}s, config=${this.config.signup?.phoneVerification?.resendDelay}`,
    );
    const lastToken = (await this.verificationTokenRepo.findOne({
      where: { userId: user.id, type: 'phone' },
      order: { createdAt: 'DESC' },
    })) as IVerificationToken | null;
    // A code sent to a previous number does not hold back one for the current number: it can
    // no longer be used, so the new number needs its own. Re-linking it instead would let the
    // old code verify a number it was never sent to.
    if (lastToken && isIssuedFor(lastToken, user.phone)) {
      const secondsSinceLastSend = (Date.now() - lastToken.createdAt.getTime()) / 1000;
      this.logger?.debug?.(
        `Phone last token: tokenId=${lastToken.id}, createdAt=${lastToken.createdAt.toISOString()}, secondsSince=${secondsSinceLastSend.toFixed(1)}s`,
      );
      if (secondsSinceLastSend < resendDelay) {
        const waitSeconds = Math.ceil(resendDelay - secondsSinceLastSend);

        // If challengeSessionId is provided and token is still valid, link it to the new challenge session
        // This allows the token to be found by the new session (e.g., during rapid re-logins)
        if (challengeSessionId && lastToken.usedAt === null && lastToken.expiresAt > new Date()) {
          this.logger?.log?.(
            `Resend delay active but linking existing token ${lastToken.id} to new challenge session ${challengeSessionId}. No new SMS sent.`,
          );
          await this.verificationTokenRepo.update({ id: lastToken.id }, { challengeSessionId });
          // Return success response with existing token ID (no new SMS sent)
          return { tokenId: lastToken.id as number };
        }

        this.logger?.warn?.(
          `SMS resend rate limit: sub=${sub}, wait=${waitSeconds}s, delay=${resendDelay}s, secondsSince=${secondsSinceLastSend.toFixed(1)}s`,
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

    // Invalidate existing unused tokens for this user
    await this.verificationTokenRepo.update(
      { userId: user.id, type: 'phone', usedAt: IsNull() },
      { usedAt: new Date() },
    );

    // Generate OTP and hashed token
    const code = this.generateCode();
    const token = this.generateToken();
    const tokenHash = this.hashToken(token);

    // Capture client info for auditability
    const clientInfo = this.clientInfoService.get();
    const { ipAddress, userAgent } = clientInfo;

    const verificationToken = this.verificationTokenRepo.create({
      userId: user.id,
      challengeSessionId: challengeSessionId ?? null, // Link to challenge session if provided
      type: 'phone',
      token: tokenHash,
      code,
      expiresAt: new Date(Date.now() + (this.config.signup?.phoneVerification?.expiresIn || 300) * 1000),
      attempts: 0,
      ipAddress,
      userAgent,
      // The code only verifies the number it is about to be sent to
      metadata: { [DESTINATION_HASH_KEY]: hashDestination(user.phone) },
    });

    const saved = (await this.verificationTokenRepo.save(verificationToken)) as unknown as IVerificationToken;

    // SECURITY: never log the code — it is a live second factor / OTP. Log only correlation
    // identifiers so logs remain useful without exposing the secret to anyone with log access.
    this.logger?.log?.(
      `SMS token created: sub=${sub}, tokenId=${saved.id}, userId=${user.id}, usedAt=${saved.usedAt || 'null'}`,
    );

    // Calculate expiry minutes for template variables
    const expiresInSeconds = this.config.signup?.phoneVerification?.expiresIn || 300;
    const expiryMinutes = Math.ceil(expiresInSeconds / 60);

    // Determine template type: 'mfa' if called from MFA context, otherwise 'verification'
    // MFA context is detected by skipAlreadyVerifiedCheck being explicitly true AND phone already verified
    // (MFA always sends codes even if phone is verified, while verification only sends if not verified)
    // Default to 'verification' for phone verification flows
    const templateType = dto.skipAlreadyVerifiedCheck && user.isPhoneVerified ? 'mfa' : 'verification';

    // Get appName from email globals or SMS templates global variables
    const smsConfig = this.config.sms as { templates?: { globalVariables?: Record<string, unknown> } } | undefined;
    const appName =
      (this.config.email?.globalVariables?.appName as string | undefined) ||
      (smsConfig?.templates?.globalVariables?.appName as string | undefined);

    // Send SMS with template support
    await this.smsProvider.sendOTP(user.phone, code, templateType, {
      expiryMinutes,
      appName,
      firstName: user.firstName,
      lastName: user.lastName,
      userName: user.username,
      userEmail: user.email,
      phone: user.phone,
    });
    this.logger?.log?.(
      `SMS verification code sent: sub=${sub}, tokenId=${saved.id}, phone=${this.maskPhone(user.phone)}`,
    );

    // ============================================================================
    // Audit: Record phone verification request
    // ============================================================================
    try {
      await this.auditService?.recordEvent({
        userId: user.id,
        eventType: AuthAuditEventType.PHONE_VERIFICATION_REQUESTED,
        eventStatus: 'INFO',
        metadata: {
          phone: this.maskPhone(user.phone),
        },
        // Client info automatically included from context
      });
    } catch (auditError) {
      // Non-blocking: Log but continue
      const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
      this.logger?.error?.(`Failed to record PHONE_VERIFICATION_REQUESTED audit event: ${errorMessage}`, {
        error: auditError,
        userId: user.id,
      });
    }

    return { tokenId: saved.id };
  }

  /**
   * Save a phone number on the user (by `sub`), reset its verification when it changed,
   * fire the profile/phone-changed hooks, then send the verification SMS.
   *
   * This is the single code path behind `VERIFY_PHONE` phone collection and SMS MFA setup
   * with `setupData.phoneNumber`. Format and uniqueness are checked before anything is
   * written; a delivery or rate-limit error after the write leaves the new number saved
   * but unverified, exactly like a phone change through the profile endpoint.
   *
   * When a previous number is replaced, active SMS MFA devices are deleted (codes would
   * otherwise go to the new, unverified number), the removal is audited, `mfaDeviceRemoved`
   * fires, and MFA is switched off when no active device of any type remains. The removal
   * count and `mfaDisabled` are passed to `phoneChanged`. This matches a phone change
   * through `UserService.updateUserAttributes()`.
   *
   * @param dto - Request DTO containing sub, phone and optional challengeSessionId
   * @returns Response DTO with verification token ID and whether the phone changed
   * @throws {NAuthException} INVALID_PHONE_FORMAT | NOT_FOUND | PHONE_EXISTS | ALREADY_VERIFIED | RATE_LIMIT_SMS | RATE_LIMIT_RESEND
   */
  async setPhoneAndSendVerification(
    dto: SetPhoneAndSendVerificationDTO,
  ): Promise<SetPhoneAndSendVerificationResponseDTO> {
    dto = await ensureValidatedDto(SetPhoneAndSendVerificationDTO, dto);
    const { sub, phone, challengeSessionId } = dto;

    // Validate phone format (E.164 format: +[country][number]). Done here rather than with
    // @Matches so callers get INVALID_PHONE_FORMAT, matching the VERIFY_PHONE challenge.
    if (!/^\+[1-9]\d{1,14}$/.test(phone)) {
      throw new NAuthException(
        AuthErrorCode.INVALID_PHONE_FORMAT,
        'Invalid phone number format. Use E.164 format (e.g., +1234567890)',
      );
    }

    const user = (await this.userRepo.findOne({ where: { sub } })) as IUser | null;
    if (!user) {
      throw new NAuthException(AuthErrorCode.NOT_FOUND, 'User not found');
    }

    const phoneChanged = user.phone !== phone;

    if (phoneChanged) {
      // Uniqueness: same rule as signup and profile update (signup.allowDuplicatePhones)
      if (!this.config.signup?.allowDuplicatePhones) {
        const existing = (await this.userRepo.findOne({ where: { phone } })) as IUser | null;
        if (existing && existing.sub !== sub) {
          throw new NAuthException(AuthErrorCode.PHONE_EXISTS, 'Phone number is already registered');
        }
      }

      const oldPhone = user.phone ?? null;
      const wasVerified = Boolean(user.isPhoneVerified);

      await this.userRepo.update({ sub }, { phone, isPhoneVerified: false });
      this.logger?.log?.(
        `Phone number ${oldPhone ? 'changed' : 'added'} for user ${sub}: ${this.maskPhone(phone)} (verification reset)`,
      );

      // SMS MFA devices were bound to the old number. Retire them before the hooks run so
      // phoneChanged can report what was removed.
      const retirement = oldPhone
        ? await this.retireSmsDevicesForPhoneChange(user, oldPhone, phone)
        : { removedCount: 0, remainingDeviceCount: 0, mfaDisabled: false };

      // ============================================================================
      // Hooks (non-blocking): userProfileUpdated always; phoneChanged only when a
      // previous number existed (its notification goes to the account email so the
      // owner learns a session holder moved the number).
      // ============================================================================
      try {
        const clientInfo = this.clientInfoService.get();
        const hookClientInfo = {
          ipAddress: clientInfo.ipAddress,
          userAgent: clientInfo.userAgent,
          ipCountry: clientInfo.ipCountry,
          ipCity: clientInfo.ipCity,
        };
        const updatedUser = {
          ...user,
          phone,
          isPhoneVerified: false,
          ...(retirement.mfaDisabled ? { mfaEnabled: false, mfaMethods: [], preferredMfaMethod: null } : {}),
        } as IUser;
        const changedFields: Array<{ fieldName: string; oldValue: unknown; newValue: unknown }> = [
          { fieldName: 'phone', oldValue: oldPhone, newValue: phone },
        ];
        if (wasVerified) {
          changedFields.push({ fieldName: 'isPhoneVerified', oldValue: true, newValue: false });
        }
        if (retirement.mfaDisabled) {
          changedFields.push({ fieldName: 'mfaEnabled', oldValue: true, newValue: false });
        }

        // ============================================================================
        // Lifecycle Hook: MFA Device Removed
        // ============================================================================
        // Fired separately so a failing listener cannot suppress the phoneChanged notice.
        if (retirement.removedCount > 0) {
          try {
            await this.hookRegistry.executeMFADeviceRemoved({
              user: updatedUser,
              deviceType: MFAMethod.SMS,
              removedBy: 'system',
              reason: 'phone_changed',
              remainingDeviceCount: retirement.remainingDeviceCount,
              clientInfo: hookClientInfo,
            });
          } catch (hookError) {
            const errorMessage = hookError instanceof Error ? hookError.message : 'Unknown error';
            this.logger?.error?.(`Failed to execute mfaDeviceRemoved hooks: ${errorMessage}`, {
              error: hookError,
              userId: user.id,
              reason: 'phone_changed',
            });
          }
        }

        await this.hookRegistry.executeUserProfileUpdated({
          user: updatedUser,
          changedFields,
          updateSource: 'user_request',
          clientInfo: hookClientInfo,
        });
        if (oldPhone) {
          await this.hookRegistry.executePhoneChanged({
            user: updatedUser,
            oldPhone,
            newPhone: phone,
            updateSource: 'user_request',
            deactivatedMFADevices: retirement.removedCount,
            mfaDisabled: retirement.mfaDisabled,
            clientInfo: hookClientInfo,
          });
        }
      } catch (hookError) {
        const errorMessage = hookError instanceof Error ? hookError.message : 'Unknown error';
        this.logger?.error?.(`Failed to execute phone change hooks: ${errorMessage}`, {
          error: hookError,
          userId: user.id,
        });
      }
    }

    const sendDto = Object.assign(new SendVerificationSMSDTO(), {
      sub,
      skipAlreadyVerifiedCheck: false,
      challengeSessionId,
    });
    const { tokenId } = await this.sendVerificationSMS(sendDto);

    return { tokenId, phoneChanged };
  }

  /**
   * Delete active SMS MFA devices after the account phone was replaced.
   *
   * @remarks
   * SMS MFA codes go to `user.phone`, so devices enrolled against the old number must not
   * survive the change. Mirrors `UserService.updateUserAttributes()`: devices are deleted,
   * `MFA_DEVICE_REMOVED` is audited, and MFA is switched off when no active device of any
   * type remains. Errors are not swallowed: leaving the devices in place would send login
   * codes to a number nobody has verified.
   *
   * No-op (zero removed) when no MFA device repository was supplied.
   *
   * @param user - User whose phone changed (state before the change)
   * @param oldPhone - Phone the devices were tied to
   * @param newPhone - Phone now on file (unverified)
   * @returns Number of devices removed, active devices remaining, and whether MFA was disabled
   */
  private async retireSmsDevicesForPhoneChange(
    user: IUser,
    oldPhone: string,
    newPhone: string,
  ): Promise<{ removedCount: number; remainingDeviceCount: number; mfaDisabled: boolean }> {
    if (!this.mfaDeviceRepository) {
      return { removedCount: 0, remainingDeviceCount: 0, mfaDisabled: false };
    }

    const smsDevices = (await this.mfaDeviceRepository.find({
      where: { userId: user.id, type: MFAMethod.SMS, isActive: true },
    } as Record<string, unknown>)) as unknown as Array<{ id: number }>;

    if (smsDevices.length === 0) {
      return { removedCount: 0, remainingDeviceCount: 0, mfaDisabled: false };
    }

    this.logger?.log?.(
      `Deleting ${smsDevices.length} SMS MFA device(s) for user ${user.sub} due to phone number change`,
    );
    for (const device of smsDevices) {
      await this.mfaDeviceRepository.delete(device.id);
    }

    try {
      await this.auditService?.recordEvent({
        userId: user.id,
        eventType: AuthAuditEventType.MFA_DEVICE_REMOVED,
        eventStatus: 'INFO',
        reason: 'phone_changed',
        description: 'SMS MFA device(s) removed due to phone number change',
        metadata: {
          method: MFAMethod.SMS,
          deletedCount: smsDevices.length,
          oldPhone: this.maskPhone(oldPhone),
          newPhone: this.maskPhone(newPhone),
          reason: 'phone_number_changed_requires_reverification',
        },
      });
    } catch (auditError) {
      const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
      this.logger?.error?.(`Failed to record MFA_DEVICE_REMOVED audit event for phone change: ${errorMessage}`, {
        error: auditError,
        userId: user.id,
      });
    }

    const remaining = (await this.mfaDeviceRepository.find({
      where: { userId: user.id, isActive: true },
    } as Record<string, unknown>)) as unknown as Array<{ id: number }>;

    let mfaDisabled = false;
    if (remaining.length === 0) {
      await this.userRepo.update({ id: user.id }, {
        mfaEnabled: false,
        mfaMethods: [],
        preferredMfaMethod: null,
      } as unknown as Record<string, unknown>);
      mfaDisabled = Boolean(user.mfaEnabled);
      this.logger?.log?.(`MFA disabled for user ${user.sub} - no active MFA devices remaining after phone change`);
    }

    return { removedCount: smsDevices.length, remainingDeviceCount: remaining.length, mfaDisabled };
  }

  /**
   * Verify phone by phone number and code.
   * Handles duplicate phone numbers by selecting the token whose user matches the phone provided.
   *
   * @param dto - Request DTO containing phone and code
   * @returns Response DTO with success message
   * @throws {NAuthException} VERIFICATION_CODE_INVALID | VERIFICATION_CODE_EXPIRED | VERIFICATION_TOO_MANY_ATTEMPTS
   */
  async verifyPhoneWithCode(dto: VerifyPhoneWithCodeDTO): Promise<VerifyPhoneResponseDTO> {
    dto = await ensureValidatedDto(VerifyPhoneWithCodeDTO, dto);
    const { phone, code, challengeSessionId } = dto;
    // Get verification attempt rate limit configuration from config
    const maxAttempts = this.config.signup?.phoneVerification?.maxAttempts ?? 3;
    const maxAttemptsPerUser = this.config.signup?.phoneVerification?.maxAttemptsPerUser ?? 10;
    const maxAttemptsPerIP = this.config.signup?.phoneVerification?.maxAttemptsPerIP ?? 20;
    const attemptWindow = this.config.signup?.phoneVerification?.attemptWindow ?? 3600; // 1 hour
    const clientInfo = this.clientInfoService.get();

    // Rate limit by IP: counted for every attempt, including one that matches no account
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

    // ============================================================================
    // Resolve the accounts holding this number, then each one's outstanding code
    // ============================================================================
    // SECURITY: tokens are found through the phone number, never through the submitted
    // code. Looking them up by code meant a wrong guess matched nothing, so no attempt
    // counter or rate limit ever saw it and guessing was unlimited. With duplicate phone
    // numbers several accounts can hold the number; the code decides which one is meant.
    const holders = (await this.userRepo.find({ where: { phone } })) as unknown as IUser[];
    const candidates: Array<{ token: IVerificationToken; user: IUser }> = [];
    for (const holder of holders) {
      const outstanding = (await this.verificationTokenRepo.findOne({
        where: {
          userId: holder.id,
          type: 'phone' as const,
          usedAt: IsNull(),
          ...(challengeSessionId !== undefined && { challengeSessionId }), // Include if provided
        },
        order: { createdAt: 'DESC' },
      })) as IVerificationToken | null;
      // A code sent to a number the account no longer has does not verify this one
      if (outstanding && isIssuedFor(outstanding, phone)) {
        candidates.push({ token: outstanding, user: holder });
      }
    }

    if (candidates.length === 0) {
      throw new NAuthException(AuthErrorCode.VERIFICATION_CODE_INVALID, 'Invalid or expired verification code');
    }

    // Rate limit verification attempts per user (not just per token)
    for (const candidate of candidates) {
      const userRateLimitKey = `verify-attempts:user:${candidate.user.id}`;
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
    }

    // ============================================================================
    // Count this attempt against every code it could be for, BEFORE comparing
    // The increment is atomic and conditional, so the limit holds under concurrent guesses.
    // ============================================================================
    const unexpired = candidates.filter(({ token: candidate }) =>
      typeof candidate.isExpired === 'function' ? !candidate.isExpired() : candidate.expiresAt.getTime() > Date.now(),
    );
    if (unexpired.length === 0) {
      throw new NAuthException(AuthErrorCode.VERIFICATION_CODE_EXPIRED, 'Verification code has expired');
    }

    const counted: Array<{ token: IVerificationToken; user: IUser }> = [];
    for (const candidate of unexpired) {
      if (await reserveAttempt(this.verificationTokenRepo, candidate.token.id, maxAttempts)) {
        candidate.token.attempts += 1;
        counted.push(candidate);
      }
    }
    if (counted.length === 0) {
      throw new NAuthException(
        AuthErrorCode.VERIFICATION_TOO_MANY_ATTEMPTS,
        'Too many failed attempts. Request a new code.',
        {
          maxAttempts,
          currentAttempts: unexpired[0].token.attempts,
        },
      );
    }

    const matched = counted.find((candidate) => codesMatch(candidate.token.code, code));
    if (!matched) {
      const { token: failedToken, user: failedUser } = counted[0];
      this.logger?.debug?.(
        `Phone verification failed: phone=${this.maskPhone(phone)}, attempts=${failedToken.attempts}/${maxAttempts}`,
      );

      // ============================================================================
      // Audit: Record phone verification failure
      // ============================================================================
      try {
        await this.auditService?.recordEvent({
          userId: failedUser.id,
          eventType: AuthAuditEventType.PHONE_VERIFICATION_FAILED,
          eventStatus: 'FAILURE',
          reason: 'invalid_code',
          // Client info automatically included from context
          description: 'Invalid verification code provided',
          metadata: {
            attempts: failedToken.attempts,
            phone: this.maskPhone(phone),
          },
        });
      } catch (auditError) {
        // Non-blocking: Log but continue
        const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
        this.logger?.error?.(`Failed to record PHONE_VERIFICATION_FAILED audit event: ${errorMessage}`, {
          error: auditError,
          userId: failedUser.id,
        });
      }

      throw new NAuthException(AuthErrorCode.VERIFICATION_CODE_INVALID, 'Invalid verification code', {
        attemptsRemaining: Math.max(0, maxAttempts - failedToken.attempts),
      });
    }

    const { token, user } = matched;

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
    const wasPhoneVerified = Boolean(user.isPhoneVerified);

    // Mark the code used. Conditional on it still being unused, so one code cannot be
    // redeemed by two requests at once.
    if (!(await consumeToken(this.verificationTokenRepo, token.id))) {
      throw new NAuthException(AuthErrorCode.VERIFICATION_CODE_INVALID, 'Invalid or expired verification code');
    }

    // Update user flags - only update if not already verified to avoid unnecessary DB write
    if (!wasPhoneVerified) {
      await this.userRepo.update(user.id, {
        isPhoneVerified: true,
        isActive: true,
      });
    }

    this.logger?.log?.(`Phone verification successful: userId=${user.id}, phone=${this.maskPhone(phone)}`);

    // ============================================================================
    // Audit: Record phone verification success
    // ============================================================================
    try {
      // Client info (ipAddress, userAgent) automatically extracted from ClientInfoService
      // Note: ClientInfoService is used transparently by AuditService
      await this.auditService?.recordEvent({
        userId: user.id,
        eventType: AuthAuditEventType.PHONE_VERIFIED,
        eventStatus: 'SUCCESS',
        metadata: {
          verificationMethod: 'code',
          phone: this.maskPhone(phone),
        },
        // Client info automatically included from context
      });
    } catch (auditError) {
      // Non-blocking: Log but continue
      const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
      this.logger?.error?.(`Failed to record PHONE_VERIFIED audit event: ${errorMessage}`, {
        error: auditError,
        userId: user.id,
      });
    }

    // ============================================================================
    // Hook: Execute user profile updated hooks
    // ============================================================================
    // Fire hook if verification status changed (false→true OR true→false)
    // This ensures hook fires consistently on any status change
    if (wasPhoneVerified !== true) {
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
                fieldName: 'isPhoneVerified',
                oldValue: wasPhoneVerified,
                newValue: true,
              },
            ],
            updateSource: 'phone_verification',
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
              source: 'phone_verification',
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

    return { message: 'Phone verified successfully. Please log in to continue.' };
  }

  /**
   * Verify phone by user sub and code.
   *
   * @param dto - Request DTO containing sub and code
   * @returns Response DTO with success message
   */
  async verifyPhoneWithCodeBySub(dto: VerifyPhoneWithCodeBySubDTO): Promise<VerifyPhoneResponseDTO> {
    dto = await ensureValidatedDto(VerifyPhoneWithCodeBySubDTO, dto);
    const { sub, code, challengeSessionId } = dto;
    // Load user to get current phone verification status
    // This ensures we have the latest state from the database
    const user = (await this.userRepo.findOne({ where: { sub } })) as IUser | null;
    if (!user) {
      throw new NAuthException(AuthErrorCode.NOT_FOUND, 'User not found');
    }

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
    if (!user.phone) {
      throw new NAuthException(AuthErrorCode.PHONE_REQUIRED, 'No phone number associated with this account');
    }

    // Store initial verification status to avoid unnecessary updates
    const wasPhoneVerified = Boolean(user.isPhoneVerified);

    // ============================================================================
    // Security: Rate limit configuration
    // IP-based rate limiting applies only to INVALID attempts to prevent brute force
    // Valid codes should not be blocked by IP rate limits
    // ============================================================================
    const maxAttemptsPerIP = this.config.signup?.phoneVerification?.maxAttemptsPerIP ?? 20;
    const attemptWindow = this.config.signup?.phoneVerification?.attemptWindow ?? 3600; // 1 hour
    const clientInfo = this.clientInfoService.get();

    // Find the outstanding code for this user (newest first).
    // If challengeSessionId is provided, the code must belong to that specific session.
    //
    // SECURITY: the submitted code is deliberately NOT part of the lookup. Matching on it
    // meant a wrong guess never found the token, so its attempt counter, the per-user limit
    // and the challenge attempt limit were never reached and guessing was unlimited.
    // SECURITY: never log the submitted code — it is a live OTP. Log correlation ids only.
    this.logger?.debug?.(`Looking for verification token: sub=${sub}, userId=${user.id}`);
    const whereClause = {
      userId: user.id,
      type: 'phone' as const,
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

    // No outstanding code, or the code was sent to a number this account no longer has
    if (!verificationToken || !isIssuedFor(verificationToken, user.phone)) {
      this.logger?.warn?.(`Phone verification token not found: sub=${sub}, userId=${user.id}`);
      // Invalid attempt - increment IP rate limit
      await incrementIPRateLimit();
      throw new NAuthException(AuthErrorCode.VERIFICATION_CODE_INVALID, 'Invalid or expired verification code');
    }

    const isExpired =
      typeof verificationToken.isExpired === 'function'
        ? !!verificationToken.isExpired()
        : verificationToken.expiresAt.getTime() <= Date.now();
    if (isExpired) {
      // Expired token - increment IP rate limit
      await incrementIPRateLimit();
      throw new NAuthException(AuthErrorCode.VERIFICATION_CODE_EXPIRED, 'Verification code has expired');
    }

    // ============================================================================
    // Security: count this attempt against the code BEFORE comparing (configurable, default 3)
    // The increment is atomic and conditional, so the limit holds under concurrent guesses.
    // ============================================================================
    const maxAttempts = this.config.signup?.phoneVerification?.maxAttempts ?? 3;
    const attemptReserved = await reserveAttempt(this.verificationTokenRepo, verificationToken.id, maxAttempts);
    if (!attemptReserved) {
      // Token exceeded max attempts - increment IP rate limit
      await incrementIPRateLimit();
      throw new NAuthException(
        AuthErrorCode.VERIFICATION_TOO_MANY_ATTEMPTS,
        'Too many failed attempts. Request a new code.',
        {
          maxAttempts,
          currentAttempts: verificationToken.attempts,
        },
      );
    }
    verificationToken.attempts += 1;

    // ============================================================================
    // Security: Rate limit verification attempts per user (for invalid attempts only)
    // Valid codes should not be blocked by user rate limits
    // ============================================================================
    const maxAttemptsPerUser = this.config.signup?.phoneVerification?.maxAttemptsPerUser ?? 10;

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
      this.logger?.debug?.(
        `Phone verification failed: sub=${sub}, attempts=${verificationToken.attempts}/${maxAttempts}`,
      );

      // ============================================================================
      // Audit: Record phone verification failure (by sub)
      // ============================================================================
      try {
        await this.auditService?.recordEvent({
          userId: user.id,
          eventType: AuthAuditEventType.PHONE_VERIFICATION_FAILED,
          eventStatus: 'FAILURE',
          reason: 'invalid_code',
          // Client info automatically included from context
          description: 'Invalid verification code provided',
          metadata: {
            attempts: verificationToken.attempts,
            phone: this.maskPhone(user.phone || ''),
          },
        });
      } catch (auditError) {
        // Non-blocking: Log but continue
        const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
        this.logger?.error?.(`Failed to record PHONE_VERIFICATION_FAILED audit event (by sub): ${errorMessage}`, {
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

    // Mark the code used. Conditional on it still being unused, so one code cannot be
    // redeemed by two requests at once.
    if (!(await consumeToken(this.verificationTokenRepo, verificationToken.id))) {
      throw new NAuthException(AuthErrorCode.VERIFICATION_CODE_INVALID, 'Invalid or expired verification code');
    }

    // ============================================================================
    // Only update user if phone is not already verified to avoid unnecessary DB write
    // This prevents updating updatedAt timestamp when phone is already verified
    // We use the verification status from when user was loaded at the start
    // ============================================================================
    const phoneWasJustVerified = !wasPhoneVerified;
    if (phoneWasJustVerified) {
      // Use update() with explicit WHERE clause to ensure the change is persisted
      // This bypasses entity tracking issues and ensures the update is committed
      await this.userRepo.update(
        { sub },
        {
          isPhoneVerified: true,
          isActive: true,
        },
      );
      this.logger?.log?.(`Phone verification successful: sub=${sub}, userId=${user.id} - phone marked as verified`);
    } else {
      // Phone already verified - just mark token as used, no user update needed
      this.logger?.log?.(`Phone verification code validated: sub=${sub}, userId=${user.id} - phone already verified`);
    }

    // ============================================================================
    // Audit: Record phone verification success (by sub)
    // ============================================================================
    try {
      // Client info (ipAddress, userAgent) automatically extracted from ClientInfoService
      // Note: ClientInfoService is used transparently by AuditService
      await this.auditService?.recordEvent({
        userId: user.id,
        eventType: AuthAuditEventType.PHONE_VERIFIED,
        eventStatus: 'SUCCESS',
        metadata: {
          verificationMethod: 'code',
          phone: this.maskPhone(user.phone || ''),
        },
        // Client info automatically included from context
      });
    } catch (auditError) {
      // Non-blocking: Log but continue
      const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
      this.logger?.error?.(`Failed to record PHONE_VERIFIED audit event (by sub): ${errorMessage}`, {
        error: auditError,
        userId: user.id,
      });
    }

    // ============================================================================
    // Hook: Execute user profile updated hooks
    // ============================================================================
    // Always fire hook when verification occurs (phone was just verified)
    // This ensures hook fires consistently whenever phone verification succeeds
    if (phoneWasJustVerified) {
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
                fieldName: 'isPhoneVerified',
                oldValue: wasPhoneVerified,
                newValue: true,
              },
            ],
            updateSource: 'phone_verification',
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

          if (!wasOnboardingCompleteBefore && isOnboardingCompleteNow) {
            await this.hookRegistry.executeOnboardingCompleted(updatedUser, {
              verificationMethod,
              source: 'phone_verification',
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

    return { message: 'Phone verified successfully. Please log in to continue.' };
  }

  /**
   * Resend verification SMS
   * Supports both sub and phone-based resend
   *
   * @param dto - Request DTO containing sub or phone
   * @returns Response DTO with verification token ID
   */
  async resendVerificationSMS(dto: ResendVerificationSMSDTO): Promise<ResendVerificationSMSResponseDTO> {
    dto = await ensureValidatedDto(ResendVerificationSMSDTO, dto);
    // Validate that either sub or phone is provided
    if (!dto.sub && !dto.phone) {
      throw new NAuthException(AuthErrorCode.VALIDATION_FAILED, 'Either sub or phone must be provided');
    }

    if (dto.sub) {
      return this.resendVerificationSMSBySub(dto.sub);
    }

    return this.resendVerificationSMSForPhone(dto.phone!);
  }

  /**
   * Resend verification SMS by user sub (private helper)
   *
   * @param sub - External user identifier
   * @returns New verification token id
   */
  private async resendVerificationSMSBySub(sub: string): Promise<ResendVerificationSMSResponseDTO> {
    const user = (await this.userRepo.findOne({ where: { sub } })) as IUser | null;
    if (!user) {
      throw new NAuthException(AuthErrorCode.NOT_FOUND, 'User not found');
    }

    const resendDelay = this.config.signup?.phoneVerification?.resendDelay ?? 60;
    const lastToken = (await this.verificationTokenRepo.findOne({
      where: { userId: user.id, type: 'phone' },
      order: { createdAt: 'DESC' },
    })) as IVerificationToken | null;
    if (lastToken && isIssuedFor(lastToken, user.phone)) {
      const secondsSinceLastSend = (Date.now() - lastToken.createdAt.getTime()) / 1000;
      if (secondsSinceLastSend < resendDelay) {
        const waitSeconds = Math.ceil(resendDelay - secondsSinceLastSend);
        this.logger?.debug?.(`Resend rate limit: sub=${sub}, wait=${waitSeconds}s, delay=${resendDelay}s`);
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

    this.logger?.debug?.(`Resending SMS verification code: sub=${sub}`);
    // Preserve challengeSessionId from the last token to ensure verification succeeds
    const sendDto = Object.assign(new SendVerificationSMSDTO(), {
      sub,
      challengeSessionId: lastToken?.challengeSessionId ?? undefined,
    });
    const result = await this.sendVerificationSMS(sendDto);
    return { tokenId: result.tokenId };
  }

  /**
   * Resend verification SMS by phone number (private helper)
   *
   * @param phone - Phone number
   * @returns New verification token id
   */
  private async resendVerificationSMSForPhone(phone: string): Promise<ResendVerificationSMSResponseDTO> {
    const user = (await this.userRepo.findOne({ where: { phone } })) as IUser | null;
    if (!user) {
      throw new NAuthException(AuthErrorCode.NOT_FOUND, 'User not found');
    }
    if (user.isPhoneVerified) {
      throw new NAuthException(AuthErrorCode.ALREADY_VERIFIED, 'Phone number is already verified');
    }
    return this.resendVerificationSMSBySub(user.sub);
  }

  // ============================================================================
  // Helpers
  // ============================================================================

  /**
   * Generate N-digit OTP code (default 6)
   */
  private generateCode(): string {
    const codeLength = this.config.signup?.phoneVerification?.codeLength || 6;
    const min = Math.pow(10, codeLength - 1);
    const max = Math.pow(10, codeLength) - 1;
    // crypto.randomInt (CSPRNG) over the inclusive [min, max] range (max + 1 exclusive).
    // Math.random() is a non-crypto PRNG whose state leaks, making OTPs predictable.
    return crypto.randomInt(min, max + 1).toString();
  }

  /**
   * Generate secure random token
   */
  private generateToken(): string {
    return crypto.randomBytes(32).toString('hex');
  }

  /**
   * Hash token with SHA-256
   */
  private hashToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  /**
   * Mask phone number for logging (preserves last 4 digits)
   * Respects config.security.maskSensitiveData setting.
   * @private
   */
  private maskPhone(phone: string): string {
    // Check config - default to true (mask by default)
    const shouldMask = this.config?.security?.maskSensitiveData !== false;
    if (!shouldMask) {
      return phone;
    }

    if (!phone || phone.length < 4) return '***';
    return `***${phone.slice(-4)}`;
  }
}
