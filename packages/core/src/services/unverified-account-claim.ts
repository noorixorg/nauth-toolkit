import type { EntityManager, EntityTarget, ObjectLiteral, Repository } from 'typeorm';
import {
  BaseApiKey,
  BaseChallengeSession,
  BaseMFADevice,
  BaseSession,
  BaseSocialAccount,
  BaseTrustedDevice,
  BaseUser,
  BaseVerificationToken,
} from '../entities';
import { IUser } from '../interfaces/entities.interface';
import { NAuthException } from '../exceptions/nauth.exception';
import { AuthErrorCode } from '../enums/error-codes.enum';

/**
 * What was removed from an account when its email owner claimed it.
 */
export interface UnverifiedAccountClaimResult {
  /** Whether a password was set */
  password: boolean;
  /** Whether a phone number was set */
  phone: boolean;
  /** Sessions revoked */
  sessions: number;
  /** MFA devices deleted */
  mfaDevices: number;
  /** Trusted devices deleted */
  trustedDevices: number;
  /** Linked social accounts deleted */
  socialAccounts: number;
  /** API keys revoked */
  apiKeys: number;
}

/**
 * Hand an account with an unproven email to the person who just proved they own that email.
 *
 * Anyone can create an account with someone else's address, or change their own account to it,
 * and leave it unverified. Marking the email verified while keeping what is on the account would
 * leave that person signed in to the real owner's account. So every way in that predates the
 * proof is removed: password, phone (it receives login and reset codes), MFA, sessions, trusted
 * devices, API keys, linked social accounts, and pending challenges and codes.
 *
 * Runs in one transaction. The first statement only matches while the account still has this
 * email unverified, and locks the row, so concurrent logins claim it once.
 *
 * @param userRepository - User repository; its DataSource supplies the related repositories
 * @param user - Account whose email is being claimed
 * @returns What was removed, or null when the account changed since it was read
 * @throws {NAuthException} INTERNAL_ERROR when a required entity is not registered
 * @internal
 */
export async function claimUnverifiedAccount(
  userRepository: Repository<BaseUser>,
  user: IUser,
): Promise<UnverifiedAccountClaimResult | null> {
  return await userRepository.manager.transaction(async (trx) => {
    const userId = user.id as number;

    const claimed = await trx.getRepository<BaseUser>(userRepository.target).update(
      { id: userId, email: user.email, isEmailVerified: false },
      {
        isEmailVerified: true,
        passwordHash: null,
        passwordChangedAt: null,
        passwordHistory: null,
        mustChangePassword: false,
        phone: null,
        isPhoneVerified: false,
        mfaEnabled: false,
        mfaMethods: [],
        preferredMfaMethod: null,
        totpSecret: null,
        backupCodes: null,
        hasSocialAuth: false,
        socialProviders: null,
      },
    );
    if (!claimed.affected) {
      return null;
    }

    const now = new Date();
    const revokeReason = 'Account claimed by verified email owner';

    // Sessions and API keys are what a request is authenticated with, so they are revoked before
    // anything is deleted. A credential write that is still running reads its own session or key
    // again, under a lock, as its last step (see `writeAsLiveCaller`). It therefore either
    // finishes before this point, and what it wrote is removed below, or it waits here, sees the
    // revocation and rolls back. Deleting first would let it slip in between.
    const sessions = await required(trx, BaseSession, 'nauth_sessions').update(
      { userId, isRevoked: false },
      { isRevoked: true, revokedAt: now, revokeReason },
    );
    // Optional entity: absent means the feature is not in use.
    const apiKeys = await find(trx, BaseApiKey, 'nauth_api_keys')?.update(
      { userId, isActive: true },
      { isActive: false, revokedAt: now, revokeReason },
    );
    // Codes reference challenge sessions, so they go first.
    await required(trx, BaseVerificationToken, 'nauth_verification_tokens').delete({ userId });
    await required(trx, BaseChallengeSession, 'nauth_challenge_sessions').delete({ userId });
    const mfaDevices = await required(trx, BaseMFADevice, 'nauth_mfa_devices').delete({ userId });
    const socialAccounts = await required(trx, BaseSocialAccount, 'nauth_social_accounts').delete({ userId });
    // Optional entity: absent means the feature is not in use.
    const trustedDevices = await find(trx, BaseTrustedDevice, 'nauth_trusted_devices')?.delete({ userId });

    return {
      password: Boolean(user.passwordHash),
      phone: Boolean(user.phone),
      sessions: sessions.affected ?? 0,
      mfaDevices: mfaDevices.affected ?? 0,
      trustedDevices: trustedDevices?.affected ?? 0,
      socialAccounts: socialAccounts.affected ?? 0,
      apiKeys: apiKeys?.affected ?? 0,
    };
  });
}

/**
 * Find the registered repository for a toolkit entity.
 *
 * Matches on the base class first: host apps often register their own `User` or `Session`, and
 * table names change with `tablePrefix`.
 *
 * @param trx - Transaction entity manager
 * @param base - Toolkit base entity class
 * @param tableName - Default table name, used when the base class cannot be matched
 * @returns The repository, or null when the entity is not registered
 */
function find<T extends ObjectLiteral>(
  trx: EntityManager,
  base: abstract new () => T,
  tableName: string,
): Repository<T> | null {
  const entities = trx.connection.entityMetadatas;
  const match =
    entities.find((m) => typeof m.target === 'function' && m.target.prototype instanceof base) ??
    entities.find((m) => m.tableName === tableName);
  return match ? trx.getRepository<T>(match.target as EntityTarget<T>) : null;
}

/**
 * Like {@link find}, but refuses to continue without the entity, so an account is never claimed
 * with credentials left behind.
 *
 * @param trx - Transaction entity manager
 * @param base - Toolkit base entity class
 * @param tableName - Default table name
 * @returns The repository
 * @throws {NAuthException} INTERNAL_ERROR when the entity is not registered
 */
function required<T extends ObjectLiteral>(
  trx: EntityManager,
  base: abstract new () => T,
  tableName: string,
): Repository<T> {
  const repository = find(trx, base, tableName);
  if (!repository) {
    throw new NAuthException(AuthErrorCode.INTERNAL_ERROR, `Entity for ${tableName} is not registered`);
  }
  return repository;
}
