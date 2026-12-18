/**
 * Auth Service Internal Helpers - updateUserPassword Tests
 *
 * Covers the passwordChanged lifecycle hook payload produced by `updateUserPassword`:
 * - `changedBy` is derived from the audit event type (not the free-text reason)
 * - `sessionsRevoked` reports the LIVE session count captured before the revoke
 */

import { AuthServiceInternalHelpers } from './auth-service-internal-helpers';
import { IsNull, Repository } from 'typeorm';
import { BaseUser, BaseLoginAttempt, BaseSession } from '../entities';
import { ContextStorage } from '../utils/context-storage';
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
import { AuthErrorCode } from '../enums/error-codes.enum';

describe('AuthServiceInternalHelpers - updateUserPassword', () => {
  let helpers: AuthServiceInternalHelpers;
  let mockUserRepository: { findOne: jest.Mock; save: jest.Mock; update: jest.Mock };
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
      // The password is written with a conditional update; one row affected means it applied
      update: jest.fn().mockResolvedValue({ affected: 1 }),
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

  describe('persisting the new password', () => {
    it('writes only the password columns, conditional on the password read at the start', async () => {
      await run();

      // Never a save of the whole entity: it was read before hashing and may be stale
      expect(mockUserRepository.save).not.toHaveBeenCalled();
      expect(mockUserRepository.update).toHaveBeenCalledTimes(1);
      expect(mockUserRepository.update).toHaveBeenCalledWith(
        { id: 1, passwordHash: 'old-hash' },
        {
          passwordHash: 'new-hash',
          passwordChangedAt: expect.any(Date),
          passwordHistory: ['old-hash'],
          mustChangePassword: false,
        },
      );
    });

    it('requires the account to still have no password when a first password is being set', async () => {
      (userEntity as unknown as { passwordHash: string | null }).passwordHash = null;

      await run();

      const [criteria] = mockUserRepository.update.mock.calls[0];
      expect(criteria).toEqual({ id: 1, passwordHash: IsNull() });
    });

    it('aborts, revokes nothing and fires no hook when the account changed while the password was hashed', async () => {
      // No row matched: a reset, an account claim or another change committed in between
      mockUserRepository.update.mockResolvedValue({ affected: 0 });

      await expect(run()).rejects.toMatchObject({ code: AuthErrorCode.VALIDATION_FAILED });

      expect(mockSessionService.revokeAllUserSessions).not.toHaveBeenCalled();
      expect(mockHookRegistry.executePasswordChanged).not.toHaveBeenCalled();
      expect(mockAuditService.recordEvent).not.toHaveBeenCalled();
    });
  });

  describe('the password the caller verified must still be the account password', () => {
    const update = (expectedPasswordHash?: string | null): Promise<{ sessionsRevoked: number }> =>
      helpers.updateUserPassword(
        {
          user: userEntity,
          newPassword: 'NewPassword456!',
          mustChangePassword: false,
          revokeSessions: true,
          revokeReason: 'Password changed',
          expectedPasswordHash,
        },
        mockPasswordService,
        mockAuditService as unknown as InternalAuthAuditService,
      );

    it('proceeds when the account still has the verified password', async () => {
      await expect(update('old-hash')).resolves.toEqual({ sessionsRevoked: 4 });
      expect(mockUserRepository.update).toHaveBeenCalledTimes(1);
    });

    it('refuses, before hashing anything, when the password was removed since it was verified', async () => {
      // e.g. the account was claimed by its email owner while this request was in flight
      (userEntity as unknown as { passwordHash: string | null }).passwordHash = null;

      await expect(update('old-hash')).rejects.toMatchObject({ code: AuthErrorCode.VALIDATION_FAILED });

      expect(mockPasswordService.hashPassword).not.toHaveBeenCalled();
      expect(mockUserRepository.update).not.toHaveBeenCalled();
      expect(mockSessionService.revokeAllUserSessions).not.toHaveBeenCalled();
    });

    it('refuses when the password was replaced since it was verified', async () => {
      (userEntity as unknown as { passwordHash: string | null }).passwordHash = 'hash-set-by-a-concurrent-reset';

      await expect(update('old-hash')).rejects.toMatchObject({ code: AuthErrorCode.VALIDATION_FAILED });
      expect(mockUserRepository.update).not.toHaveBeenCalled();
    });

    it('refuses a first password when the account has gained one in the meantime', async () => {
      await expect(update(null)).rejects.toMatchObject({ code: AuthErrorCode.VALIDATION_FAILED });
    });

    it('allows a first password when the account still has none', async () => {
      (userEntity as unknown as { passwordHash: string | null }).passwordHash = null;

      await expect(update(null)).resolves.toBeDefined();
    });

    it('applies no such check when the caller states no expectation (administrator set)', async () => {
      (userEntity as unknown as { passwordHash: string | null }).passwordHash = 'whatever-it-is-now';

      await expect(update(undefined)).resolves.toBeDefined();
    });
  });

  describe('password history read from a comma-joined column', () => {
    // What a `simple-array` column returns for two stored argon2 hashes
    const first = '$argon2id$v=19$m=65536,t=3,p=4$c2FsdEE$aGFzaEE';
    const second = '$argon2id$v=19$m=65536,t=3,p=4$c2FsdEI$aGFzaEI';
    const inPieces = [...first.split(','), ...second.split(',')];

    beforeEach(() => {
      (userEntity as unknown as { passwordHistory: string[] }).passwordHistory = inPieces;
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
        { password: { historyCount: 5 } } as NAuthConfig,
        mockLogger,
        mockHookRegistry as unknown as HookRegistryService,
      );
    });

    it('checks the new password against whole hashes, not pieces of them', async () => {
      await run();

      expect(mockPasswordService.isPasswordInHistory).toHaveBeenCalledWith('NewPassword456!', [
        'old-hash',
        first,
        second,
      ]);
    });

    it('builds the new history from whole hashes', async () => {
      await run();

      expect(mockPasswordService.addToHistory).toHaveBeenCalledWith([first, second], 'old-hash');
    });

    it('refuses a password found in the history', async () => {
      mockPasswordService.isPasswordInHistory.mockResolvedValue(true);

      await expect(run()).rejects.toMatchObject({ code: AuthErrorCode.PASSWORD_REUSED });
      expect(mockUserRepository.update).not.toHaveBeenCalled();
    });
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

  describe('the write only lands if whoever authorised it still stands', () => {
    /** Give the user repository a transaction whose repositories are the given ones. */
    const withTransaction = (
      sessionRow: { id: number } | null,
    ): { events: string[]; trxUsers: { update: jest.Mock }; sessions: { findOne: jest.Mock } } => {
      const events: string[] = [];
      const trxUsers = {
        update: jest.fn(async () => {
          events.push('password written');
          return { affected: 1 };
        }),
      };
      const sessions = {
        findOne: jest.fn(async () => {
          events.push('session re-read');
          return sessionRow;
        }),
      };
      class Session extends BaseSession {}
      const trx = {
        connection: { entityMetadatas: [{ target: Session, tableName: 'nauth_sessions' }] },
        getRepository: (target: unknown) => (target === Session ? sessions : trxUsers),
      };
      Object.assign(mockUserRepository, {
        target: 'User',
        manager: {
          transaction: jest.fn(async (work: (manager: unknown) => Promise<unknown>) => {
            events.push('begin');
            try {
              const result = await work(trx);
              events.push('commit');
              return result;
            } catch (error) {
              events.push('rollback');
              throw error;
            }
          }),
        },
      });
      return { events, trxUsers, sessions };
    };
    const signedIn = <T>(work: () => Promise<T>): Promise<T> =>
      ContextStorage.run(async () => {
        ContextStorage.set('CURRENT_SESSION', 7);
        return await work();
      });

    it('a signed-in caller: the password is written, then their session is read again, in one transaction', async () => {
      const { events, sessions } = withTransaction({ id: 7 });

      await signedIn(() => run({ revokeSessions: false }));

      expect(events).toEqual(['begin', 'password written', 'session re-read', 'commit']);
      expect(sessions.findOne).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 7, isRevoked: false }, lock: { mode: 'pessimistic_read' } }),
      );
    });

    it('a signed-in caller whose session was revoked meanwhile: the write is rolled back', async () => {
      const { events } = withTransaction(null);

      await expect(signedIn(() => run({ revokeSessions: false }))).rejects.toMatchObject({
        code: AuthErrorCode.SESSION_NOT_FOUND,
      });

      expect(events).toEqual(['begin', 'password written', 'session re-read', 'rollback']);
      // Nothing that follows a successful change happened
      expect(mockSessionService.revokeAllUserSessions).not.toHaveBeenCalled();
      expect(mockHookRegistry.executePasswordChanged).not.toHaveBeenCalled();
      expect(mockAuditService.recordEvent).not.toHaveBeenCalled();
    });

    it('a caller acting on a reset code gets a last look at it in the same transaction', async () => {
      const { events } = withTransaction(null);
      const confirmInTransaction = jest.fn(async () => {
        events.push('code re-checked');
      });

      await helpers.updateUserPassword(
        {
          user: userEntity,
          newPassword: 'NewPassword456!',
          mustChangePassword: false,
          revokeSessions: false,
          revokeReason: 'Password reset',
          confirmInTransaction,
        },
        mockPasswordService,
        mockAuditService as unknown as InternalAuthAuditService,
      );

      // No signed-in caller, so no session to read: the transaction exists for the code check
      expect(events).toEqual(['begin', 'password written', 'code re-checked', 'commit']);
    });

    it('and the write is rolled back when that code is gone', async () => {
      const { events } = withTransaction(null);

      await expect(
        helpers.updateUserPassword(
          {
            user: userEntity,
            newPassword: 'NewPassword456!',
            mustChangePassword: false,
            revokeSessions: true,
            revokeReason: 'Password reset',
            confirmInTransaction: async () => {
              throw new Error('reset code no longer on record');
            },
          },
          mockPasswordService,
          mockAuditService as unknown as InternalAuthAuditService,
        ),
      ).rejects.toThrow('reset code no longer on record');

      expect(events).toEqual(['begin', 'password written', 'rollback']);
      expect(mockSessionService.revokeAllUserSessions).not.toHaveBeenCalled();
    });

    it('server code with no signed-in caller writes directly, as before', async () => {
      const { events } = withTransaction(null);

      await run({ revokeSessions: false });

      expect(events).toEqual([]);
      expect(mockUserRepository.update).toHaveBeenCalledTimes(1);
    });
  });
});
