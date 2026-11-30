/**
 * Auth Service Internal Helpers - updateUserPassword Tests
 *
 * Covers the passwordChanged lifecycle hook payload produced by `updateUserPassword`:
 * - `changedBy` is derived from the audit event type (not the free-text reason)
 * - `sessionsRevoked` reports the LIVE session count captured before the revoke
 */

import { AuthServiceInternalHelpers } from './auth-service-internal-helpers';
import { Repository } from 'typeorm';
import { BaseUser, BaseLoginAttempt } from '../entities';
import { EmailVerificationService } from './email-verification.service';
import { ChallengeService } from './challenge.service';
import { AuthChallengeHelperService } from './auth-challenge-helper.service';
import { ClientInfoService } from './client-info.service';
import { SessionService } from './session.service';
import { AccountLockoutStorageService } from '../storage/account-lockout-storage.service';
import { NAuthConfig } from '../interfaces/config.interface';
import { NAuthLogger } from '../utils/nauth-logger';
import { HookRegistryService } from './hook-registry.service';
import { PasswordService } from './password.service';
import { InternalAuthAuditService } from './auth-audit.service';
import { AuthAuditEventType } from '../enums/auth-audit-event-type.enum';
import { IUser } from '../interfaces/entities.interface';

describe('AuthServiceInternalHelpers - updateUserPassword', () => {
  let helpers: AuthServiceInternalHelpers;
  let mockUserRepository: { findOne: jest.Mock; save: jest.Mock };
  let mockClientInfoService: { get: jest.Mock };
  let mockSessionService: { countUserSessions: jest.Mock; revokeAllUserSessions: jest.Mock };
  let mockHookRegistry: { executePasswordChanged: jest.Mock };
  let mockPasswordService: jest.Mocked<PasswordService>;
  let mockAuditService: { recordEvent: jest.Mock };
  let mockLogger: jest.Mocked<NAuthLogger>;
  let userEntity: IUser;

  /** Run updateUserPassword with sensible defaults, overridable per test. */
  const run = async (
    overrides: {
      revokeSessions?: boolean;
      audit?: { eventType: AuthAuditEventType; eventStatus: 'SUCCESS'; reason?: string };
    } = {},
  ): Promise<{ sessionsRevoked: number }> =>
    helpers.updateUserPassword(
      {
        user: userEntity,
        newPassword: 'NewPassword456!',
        mustChangePassword: false,
        revokeSessions: overrides.revokeSessions ?? true,
        revokeReason: 'Password changed',
        audit: overrides.audit,
      },
      mockPasswordService,
      mockAuditService as unknown as InternalAuthAuditService,
    );

  /** Return the single payload the passwordChanged hook was invoked with. */
  const hookPayload = (): { changedBy: string; sessionsRevoked: number } => {
    expect(mockHookRegistry.executePasswordChanged).toHaveBeenCalledTimes(1);
    return mockHookRegistry.executePasswordChanged.mock.calls[0][0] as { changedBy: string; sessionsRevoked: number };
  };

  beforeEach(() => {
    userEntity = {
      id: 1,
      sub: 'user-123',
      email: 'user@example.com',
      passwordHash: 'old-hash',
      passwordHistory: [],
    } as unknown as IUser;

    mockUserRepository = {
      findOne: jest.fn().mockResolvedValue(userEntity),
      save: jest.fn().mockResolvedValue(userEntity),
    };
    mockClientInfoService = {
      get: jest.fn().mockReturnValue({ ipAddress: '10.0.0.1', userAgent: 'jest', ipCountry: 'US', ipCity: 'NYC' }),
    };
    mockSessionService = {
      countUserSessions: jest.fn().mockResolvedValue(2),
      revokeAllUserSessions: jest.fn().mockResolvedValue(4),
    };
    mockHookRegistry = { executePasswordChanged: jest.fn().mockResolvedValue(undefined) };
    mockAuditService = { recordEvent: jest.fn().mockResolvedValue(undefined) };
    mockPasswordService = {
      validatePassword: jest.fn().mockResolvedValue({ valid: true, errors: [] }),
      isPasswordInHistory: jest.fn().mockResolvedValue(false),
      hashPassword: jest.fn().mockResolvedValue('new-hash'),
      addToHistory: jest.fn().mockReturnValue(['old-hash']),
    } as unknown as jest.Mocked<PasswordService>;
    mockLogger = {
      log: jest.fn(),
      debug: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      verbose: jest.fn(),
    } as unknown as jest.Mocked<NAuthLogger>;

    helpers = new AuthServiceInternalHelpers(
      mockUserRepository as unknown as Repository<BaseUser>,
      {} as Repository<BaseLoginAttempt>,
      {} as EmailVerificationService,
      undefined,
      {} as ChallengeService,
      {} as AuthChallengeHelperService,
      mockClientInfoService as unknown as ClientInfoService,
      mockSessionService as unknown as SessionService,
      {} as AccountLockoutStorageService,
      { password: {} } as NAuthConfig,
      mockLogger,
      mockHookRegistry as unknown as HookRegistryService,
    );
  });

  describe('passwordChanged hook: changedBy', () => {
    it("is 'reset' when the audit event is PASSWORD_RESET_COMPLETED (even with reason 'forgot_password')", async () => {
      await run({
        audit: {
          eventType: AuthAuditEventType.PASSWORD_RESET_COMPLETED,
          eventStatus: 'SUCCESS',
          reason: 'forgot_password',
        },
      });

      expect(hookPayload().changedBy).toBe('reset');
    });

    it("is 'admin' when the audit event is PASSWORD_RESET_COMPLETED with reason 'admin_reset' (GH #7: AdminAuthService.setPassword)", async () => {
      await run({
        audit: {
          eventType: AuthAuditEventType.PASSWORD_RESET_COMPLETED,
          eventStatus: 'SUCCESS',
          reason: 'admin_reset',
        },
      });

      expect(hookPayload().changedBy).toBe('admin');
    });

    it("is 'admin' when the audit event is ADMIN_PASSWORD_RESET_COMPLETED (no reason set)", async () => {
      await run({
        audit: { eventType: AuthAuditEventType.ADMIN_PASSWORD_RESET_COMPLETED, eventStatus: 'SUCCESS' },
      });

      expect(hookPayload().changedBy).toBe('admin');
    });

    it("is 'user' when the audit event is PASSWORD_CHANGED", async () => {
      await run({
        audit: { eventType: AuthAuditEventType.PASSWORD_CHANGED, eventStatus: 'SUCCESS' },
      });

      expect(hookPayload().changedBy).toBe('user');
    });

    it("is 'user' when no audit info is supplied", async () => {
      await run();

      expect(hookPayload().changedBy).toBe('user');
    });

    it('ignores free-text reason substrings: a PASSWORD_CHANGED event with an "admin reset" reason is still user', async () => {
      await run({
        audit: {
          eventType: AuthAuditEventType.PASSWORD_CHANGED,
          eventStatus: 'SUCCESS',
          reason: 'admin reset requested',
        },
      });

      expect(hookPayload().changedBy).toBe('user');
    });
  });

  describe('passwordChanged hook: sessionsRevoked', () => {
    it('reports the LIVE session count (captured before revoke), not the revokeAllUserSessions count', async () => {
      mockSessionService.countUserSessions.mockResolvedValue(2);
      mockSessionService.revokeAllUserSessions.mockResolvedValue(4);

      const result = await run({
        audit: { eventType: AuthAuditEventType.PASSWORD_CHANGED, eventStatus: 'SUCCESS' },
      });

      expect(hookPayload().sessionsRevoked).toBe(2);
      expect(hookPayload().sessionsRevoked).not.toBe(4);
      // The method's own return value and audit metadata keep the revoke count
      expect(result).toEqual({ sessionsRevoked: 4 });
      expect(mockAuditService.recordEvent).toHaveBeenCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining({ sessionsRevoked: 4 }) }),
      );
    });

    it('counts live sessions for the internal user id before revoking them', async () => {
      const order: string[] = [];
      mockSessionService.countUserSessions.mockImplementation(async () => {
        order.push('count');
        return 2;
      });
      mockSessionService.revokeAllUserSessions.mockImplementation(async () => {
        order.push('revoke');
        return 4;
      });

      await run();

      expect(order).toEqual(['count', 'revoke']);
      expect(mockSessionService.countUserSessions).toHaveBeenCalledWith(userEntity.id);
      expect(mockSessionService.revokeAllUserSessions).toHaveBeenCalledWith(userEntity.id, 'Password changed');
    });

    it('is 0 and does not count or revoke sessions when revokeSessions is false', async () => {
      const result = await run({ revokeSessions: false });

      expect(hookPayload().sessionsRevoked).toBe(0);
      expect(mockSessionService.countUserSessions).not.toHaveBeenCalled();
      expect(mockSessionService.revokeAllUserSessions).not.toHaveBeenCalled();
      expect(result).toEqual({ sessionsRevoked: 0 });
    });
  });
});
