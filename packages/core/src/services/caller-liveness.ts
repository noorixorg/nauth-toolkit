import type { EntityManager, EntityTarget, FindOptionsWhere, ObjectLiteral, Repository } from 'typeorm';
import { BaseApiKey, BaseSession, BaseUser } from '../entities';
import { AuthErrorCode } from '../enums/error-codes.enum';
import { NAuthException } from '../exceptions/nauth.exception';
import { ContextStorage } from '../utils/context-storage';

/**
 * Context key naming the account a challenge is being answered for, set only while that
 * account's email is still unproven. Such an account can be claimed by the owner of the email
 * at any moment, which is the challenge flow's equivalent of a session being revoked.
 */
export const CHALLENGE_UNPROVEN_ACCOUNT = 'CHALLENGE_UNPROVEN_ACCOUNT';

/**
 * Context key naming an account whose email the current request has itself just proven, by
 * presenting the code sent to it. That is the account's owner acting, not someone else claiming
 * it, so the request is not treated as having been overtaken.
 */
export const EMAIL_PROVEN_IN_REQUEST = 'EMAIL_PROVEN_IN_REQUEST';

/**
 * Record that the current request has proven the account's email itself.
 *
 * @param userId - Account whose email was just verified with a code from its mailbox
 * @internal
 */
export function noteEmailProvenInRequest(userId: number): void {
  if (ContextStorage.getStore()) {
    ContextStorage.set(EMAIL_PROVEN_IN_REQUEST, userId);
  }
}

/**
 * Whether the current request has itself proven this account's email.
 *
 * @param userId - Account to ask about
 * @returns `true` when this request verified the account's email with a code
 * @internal
 */
export function emailProvenInRequest(userId: number): boolean {
  return ContextStorage.get<number>(EMAIL_PROVEN_IN_REQUEST) === userId;
}

/**
 * Gives the repository to use for an entity inside the current unit of work.
 *
 * Inside {@link writeAsLiveCaller} it returns the transaction's repository for the same entity;
 * outside one it returns the repository it was given.
 */
export type RepositoryScope = <E extends ObjectLiteral>(repository: Repository<E>) => Repository<E>;

/** A scope that leaves every repository as it is, for work that runs outside a transaction. */
export const unscoped: RepositoryScope = (repository) => repository;

/**
 * Run a credential write so that it only takes effect if the caller is still signed in when it
 * lands.
 *
 * A request is authenticated once, at the door. If the account is taken away from the caller
 * while the request is running (its sessions are revoked because the real owner of the email
 * claimed it, an administrator disabled it, or the user signed out everywhere), a write that
 * was already past the door would still land, and leave behind an API key, a password or a
 * linked login that outlives the revocation.
 *
 * The work runs in a transaction, and the caller's session (or API key) is read again under a
 * shared lock as its last step. Whoever revokes takes that row first and removes credentials
 * afterwards, so either the revocation waits for this write and then removes it, or this read
 * waits for the revocation, finds the session gone and rolls the write back.
 *
 * A challenge answered for an account whose email is still unproven is treated the same way:
 * the account row is read again, and the write is rolled back if the email has been proven by
 * someone else in the meantime. Calls with no request behind them (server code) have nothing to
 * re-check and run the work as it is.
 *
 * @param anchor - Any repository of the DataSource the work writes to
 * @param work - The write. Use the scope it is given for every repository it touches
 * @param options - `alwaysTransactional` runs the work in a transaction even when there is no
 *   signed-in caller to re-check, for work that ends with a check of its own and must be able
 *   to roll back
 * @returns Whatever the work returns
 * @throws {NAuthException} SESSION_NOT_FOUND when the caller's session ended while the work ran
 * @throws {NAuthException} API_KEY_INVALID when the caller's API key was revoked while the work ran
 * @throws {NAuthException} CHALLENGE_INVALID when the challenged account was claimed while the work ran
 * @internal
 */
export async function writeAsLiveCaller<T, A extends ObjectLiteral>(
  anchor: Repository<A>,
  work: (scope: RepositoryScope) => Promise<T>,
  options: { alwaysTransactional?: boolean } = {},
): Promise<T> {
  const caller = currentCaller();
  const manager = anchor.manager as EntityManager | undefined;

  if ((!hasAuthority(caller) && !options.alwaysTransactional) || typeof manager?.transaction !== 'function') {
    return await work(unscoped);
  }

  return await manager.transaction(async (trx) => {
    const result = await work((repository) => trx.getRepository(repository.target));
    await assertCallerStillStands(trx, caller);
    return result;
  });
}

/** What the current request's right to write rests on. */
interface Caller {
  /** Session the request was authenticated with, when it used one */
  sessionId?: number;
  /** API key the request was authenticated with, when it used one */
  apiKeyId?: string;
  /** Account whose challenge is being answered while its email is still unproven */
  unprovenAccountId?: number;
}

/**
 * Read what the current request's right to write rests on from request context.
 *
 * @returns The caller's session, API key, or challenged account, where there is one
 */
function currentCaller(): Caller {
  const challenged = ContextStorage.get<number>(CHALLENGE_UNPROVEN_ACCOUNT);
  return {
    sessionId: ContextStorage.get<number>('CURRENT_SESSION'),
    apiKeyId: ContextStorage.get<string>('CURRENT_API_KEY'),
    // Once this request has proven the email itself, there is nothing left for anyone to claim.
    unprovenAccountId:
      challenged !== undefined && challenged !== null && !emailProvenInRequest(challenged) ? challenged : undefined,
  };
}

/**
 * Whether there is anything to re-check for this caller.
 *
 * @param caller - The caller, as read from request context
 * @returns `false` for server code that no request is behind
 */
function hasAuthority(caller: Caller): boolean {
  return (
    (caller.sessionId !== undefined && caller.sessionId !== null) ||
    Boolean(caller.apiKeyId) ||
    (caller.unprovenAccountId !== undefined && caller.unprovenAccountId !== null)
  );
}

/**
 * Read a row under a shared lock, so the read waits for any transaction that is changing it.
 *
 * Falls back to a plain read on a database that has no shared row locks.
 *
 * @param repository - Repository for the row, bound to the current transaction
 * @param where - Conditions the row must meet
 * @returns Whether a matching row exists once concurrent changes to it have settled
 * @internal
 */
export async function existsLocked<E extends ObjectLiteral>(
  repository: Repository<E>,
  where: FindOptionsWhere<E>,
): Promise<boolean> {
  // Only the row itself: a host entity with eager relations would otherwise be read through an
  // outer join, which a row lock cannot be taken on.
  const select = { id: true } as unknown as Parameters<Repository<E>['findOne']>[0]['select'];
  const row = { where, select, loadEagerRelations: false };
  try {
    return (await repository.findOne({ ...row, lock: { mode: 'pessimistic_read' } })) !== null;
  } catch (error) {
    if (error instanceof Error && error.name === 'LockNotSupportedOnGivenDriverError') {
      return (await repository.findOne(row)) !== null;
    }
    throw error;
  }
}

/**
 * The same re-check as {@link writeAsLiveCaller}, for a write that already runs in a transaction
 * of its own. Call it as the last step of that transaction.
 *
 * @param trx - Transaction the write is running in
 * @throws {NAuthException} SESSION_NOT_FOUND when the caller's session ended while the work ran
 * @throws {NAuthException} API_KEY_INVALID when the caller's API key was revoked while the work ran
 * @throws {NAuthException} CHALLENGE_INVALID when the challenged account was claimed while the work ran
 * @internal
 */
export async function assertLiveCaller(trx: EntityManager): Promise<void> {
  await assertCallerStillStands(trx, currentCaller());
}

/**
 * Refuse to continue when what the request's right to write rested on is gone.
 *
 * @param trx - Transaction the write ran in
 * @param caller - The caller, as read from request context before the write
 * @throws {NAuthException} SESSION_NOT_FOUND, API_KEY_INVALID or CHALLENGE_INVALID
 */
async function assertCallerStillStands(trx: EntityManager, caller: Caller): Promise<void> {
  const { sessionId, apiKeyId, unprovenAccountId } = caller;

  if (unprovenAccountId !== undefined && unprovenAccountId !== null) {
    // Answering a challenge on an account whose email nobody had proven. If it has been proven
    // since, the owner of the email claimed the account and this answer no longer counts.
    const users = findToolkitRepository(trx, BaseUser, 'nauth_users');
    if (users && !(await existsLocked(users, { id: unprovenAccountId, isEmailVerified: false }))) {
      throw new NAuthException(AuthErrorCode.CHALLENGE_INVALID, 'This account just changed. Please sign in again.');
    }
  }

  if (sessionId !== undefined && sessionId !== null) {
    const sessions = findToolkitRepository(trx, BaseSession, 'nauth_sessions');
    if (sessions && !(await existsLocked(sessions, { id: sessionId, isRevoked: false }))) {
      throw new NAuthException(AuthErrorCode.SESSION_NOT_FOUND, 'Your session has ended. Please sign in again.');
    }
  }

  if (apiKeyId) {
    const apiKeys = findToolkitRepository(trx, BaseApiKey, 'nauth_api_keys');
    if (apiKeys && !(await existsLocked(apiKeys, { keyId: apiKeyId, isActive: true }))) {
      throw new NAuthException(AuthErrorCode.API_KEY_INVALID, 'Invalid API key');
    }
  }
}

/**
 * Find the registered repository for a toolkit entity.
 *
 * Matches on the base class first: host apps often register their own `Session`, and table names
 * change with `tablePrefix`.
 *
 * @param trx - Transaction entity manager
 * @param base - Toolkit base entity class
 * @param tableName - Default table name, used when the base class cannot be matched
 * @returns The repository, or null when the entity is not registered
 */
function findToolkitRepository<E extends ObjectLiteral>(
  trx: EntityManager,
  base: abstract new () => E,
  tableName: string,
): Repository<E> | null {
  const entities = trx.connection?.entityMetadatas ?? [];
  const match =
    entities.find((m) => typeof m.target === 'function' && m.target.prototype instanceof base) ??
    entities.find((m) => m.tableName === tableName);
  return match ? trx.getRepository<E>(match.target as EntityTarget<E>) : null;
}
