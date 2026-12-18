/**
 * Auth Service Internal Helpers - challenge attempt counting
 *
 * A challenge session allows `maxAttempts` tries. Email, SMS and MFA codes are rejected by a
 * thrown error, so each handler must count the attempt before that error leaves it. These
 * tests pin that down: before the fix nothing was counted and one session allowed unlimited
 * guesses.
 */

import { Repository } from 'typeorm';
import { AuthServiceInternalHelpers } from './auth-service-internal-helpers';
import { BaseChallengeSession, BaseLoginAttempt, BaseUser } from '../entities';
import { EmailVerificationService } from './email-verification.service';
import { PhoneVerificationService } from './phone-verification.service';
import { ChallengeService } from './challenge.service';
import { AuthChallengeHelperService } from './auth-challenge-helper.service';
import { ClientInfoService } from './client-info.service';
import { SessionService } from './session.service';
import { AccountLockoutStorageService } from '../storage/account-lockout-storage.service';
import { MFAService } from './mfa.service';
import { NAuthConfig } from '../interfaces/config.interface';
import { NAuthLogger } from '../utils/nauth-logger';
import { HookRegistryService } from './hook-registry.service';
import { NAuthException } from '../exceptions/nauth.exception';
import { AuthErrorCode } from '../enums/error-codes.enum';
import { AuthAuditEventType } from '../enums/auth-audit-event-type.enum';
import { InternalAuthAuditService } from './auth-audit.service';

describe('AuthServiceInternalHelpers - challenge attempt counting', () => {
  let helpers: AuthServiceInternalHelpers;
  let emailVerification: { verifyEmailWithCode: jest.Mock };
  let phoneVerification: { verifyPhoneWithCodeBySub: jest.Mock };
  let challengeService: { incrementAttempts: jest.Mock; validateAndConsumeSession: jest.Mock };
  let mfaService: { verifyCode: jest.Mock };
  let auditService: { recordEvent: jest.Mock };
  let challengeSession: BaseChallengeSession & { user?: BaseUser };

  const rejected = (code: AuthErrorCode): NAuthException => new NAuthException(code, 'rejected');

  beforeEach(() => {
    emailVerification = { verifyEmailWithCode: jest.fn() };
    phoneVerification = { verifyPhoneWithCodeBySub: jest.fn() };
    challengeService = {
      incrementAttempts: jest.fn().mockResolvedValue(undefined),
      validateAndConsumeSession: jest.fn(),
    };
    mfaService = { verifyCode: jest.fn() };
    auditService = { recordEvent: jest.fn().mockResolvedValue(undefined) };
    challengeSession = {
      id: 11,
      sessionToken: 'session-token',
      metadata: {},
      user: { id: 1, sub: 'user-sub', email: 'user@example.com', phone: '+61400000001' },
    } as unknown as BaseChallengeSession & { user?: BaseUser };

    helpers = new AuthServiceInternalHelpers(
      {} as Repository<BaseUser>,
      {} as Repository<BaseLoginAttempt>,
      emailVerification as unknown as EmailVerificationService,
      phoneVerification as unknown as PhoneVerificationService,
      challengeService as unknown as ChallengeService,
      {} as AuthChallengeHelperService,
      { get: jest.fn().mockReturnValue({ ipAddress: '10.0.0.1' }) } as unknown as ClientInfoService,
      {} as SessionService,
      {} as AccountLockoutStorageService,
      { auditLogs: { fireAndForget: false } } as NAuthConfig,
      { log: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() } as unknown as NAuthLogger,
      {} as HookRegistryService,
    );
  });

  describe.each([
    AuthErrorCode.VERIFICATION_CODE_INVALID,
    AuthErrorCode.VERIFICATION_CODE_EXPIRED,
    AuthErrorCode.VERIFICATION_TOO_MANY_ATTEMPTS,
  ])('a code rejected with %s', (code) => {
    it('counts against a VERIFY_EMAIL challenge and keeps the error', async () => {
      emailVerification.verifyEmailWithCode.mockRejectedValue(rejected(code));

      await expect(helpers.handleVerifyEmail(challengeSession, '000000')).rejects.toMatchObject({ code });

      expect(challengeService.incrementAttempts).toHaveBeenCalledTimes(1);
      expect(challengeService.incrementAttempts).toHaveBeenCalledWith(challengeSession);
      expect(challengeService.validateAndConsumeSession).not.toHaveBeenCalled();
    });

    it('counts against a VERIFY_PHONE challenge and keeps the error', async () => {
      phoneVerification.verifyPhoneWithCodeBySub.mockRejectedValue(rejected(code));

      await expect(helpers.handleVerifyPhone(challengeSession, { code: '000000' } as never)).rejects.toMatchObject({
        code,
      });

      expect(challengeService.incrementAttempts).toHaveBeenCalledTimes(1);
      expect(challengeService.validateAndConsumeSession).not.toHaveBeenCalled();
    });

    it('counts against an MFA_REQUIRED challenge, audits it, and keeps the error', async () => {
      // SMS and email MFA providers reject a code by throwing
      mfaService.verifyCode.mockRejectedValue(rejected(code));

      await expect(
        helpers.handleMFAVerification(
          challengeSession,
          { method: 'sms', code: '000000' } as never,
          mfaService as unknown as MFAService,
          undefined,
          auditService as unknown as InternalAuthAuditService,
        ),
      ).rejects.toMatchObject({ code });

      expect(challengeService.incrementAttempts).toHaveBeenCalledTimes(1);
      expect(auditService.recordEvent).toHaveBeenCalledWith(
        expect.objectContaining({ eventType: AuthAuditEventType.MFA_VERIFICATION_FAILED, eventStatus: 'FAILURE' }),
      );
      expect(challengeService.validateAndConsumeSession).not.toHaveBeenCalled();
    });
  });

  it('still counts an MFA code the provider reports as wrong without throwing (TOTP)', async () => {
    mfaService.verifyCode.mockResolvedValue({ valid: false });

    await expect(
      helpers.handleMFAVerification(
        challengeSession,
        { method: 'totp', code: '000000' } as never,
        mfaService as unknown as MFAService,
        undefined,
        auditService as unknown as InternalAuthAuditService,
      ),
    ).rejects.toMatchObject({ code: AuthErrorCode.VERIFICATION_CODE_INVALID });

    expect(challengeService.incrementAttempts).toHaveBeenCalledTimes(1);
  });

  it('does not count failures that are not about the code', async () => {
    emailVerification.verifyEmailWithCode.mockRejectedValue(rejected(AuthErrorCode.NOT_FOUND));
    await expect(helpers.handleVerifyEmail(challengeSession, '000000')).rejects.toMatchObject({
      code: AuthErrorCode.NOT_FOUND,
    });

    phoneVerification.verifyPhoneWithCodeBySub.mockRejectedValue(new Error('database unavailable'));
    await expect(helpers.handleVerifyPhone(challengeSession, { code: '000000' } as never)).rejects.toThrow(
      'database unavailable',
    );

    mfaService.verifyCode.mockRejectedValue(rejected(AuthErrorCode.INTERNAL_ERROR));
    await expect(
      helpers.handleMFAVerification(
        challengeSession,
        { method: 'sms', code: '000000' } as never,
        mfaService as unknown as MFAService,
        undefined,
        auditService as unknown as InternalAuthAuditService,
      ),
    ).rejects.toMatchObject({ code: AuthErrorCode.INTERNAL_ERROR });

    expect(challengeService.incrementAttempts).not.toHaveBeenCalled();
  });

  it('returns the verification error even if counting the attempt fails', async () => {
    emailVerification.verifyEmailWithCode.mockRejectedValue(rejected(AuthErrorCode.VERIFICATION_CODE_INVALID));
    challengeService.incrementAttempts.mockRejectedValue(new Error('session gone'));

    await expect(helpers.handleVerifyEmail(challengeSession, '000000')).rejects.toMatchObject({
      code: AuthErrorCode.VERIFICATION_CODE_INVALID,
    });
  });
});
