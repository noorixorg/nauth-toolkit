import type { Repository } from 'typeorm';
import { BaseApiKey, BaseSession, BaseUser } from '../entities';
import { AuthErrorCode } from '../enums/error-codes.enum';
import { ContextStorage } from '../utils/context-storage';
import {
  CHALLENGE_UNPROVEN_ACCOUNT,
  assertLiveCaller,
  emailProvenInRequest,
  existsLocked,
  noteEmailProvenInRequest,
  unscoped,
  writeAsLiveCaller,
} from './caller-liveness';

/**
 * Unit tests for the re-check that makes a credential write conditional on its caller still
 * being signed in.
 *
 * The locking itself is exercised against a real database by the attack simulations; these pin
 * the order of operations and which callers are re-checked at all.
 */
describe('writeAsLiveCaller', () => {
  class Session extends BaseSession {}
  class ApiKey extends BaseApiKey {}

  type Row = { id: number } | null;

  /** A DataSource stand-in whose session and API key lookups are scripted. */
  const build = (
    rows: { session?: Row; apiKey?: Row } = {},
  ): {
    anchor: Repository<{ id: number }>;
    transaction: jest.Mock;
    sessions: { findOne: jest.Mock };
    apiKeys: { findOne: jest.Mock };
    transactional: { save: jest.Mock };
    plain: { save: jest.Mock };
    events: string[];
  } => {
    const events: string[] = [];
    const sessions = {
      findOne: jest.fn(async () => {
        events.push('session re-read');
        return rows.session === undefined ? { id: 7 } : rows.session;
      }),
    };
    const apiKeys = {
      findOne: jest.fn(async () => {
        events.push('api key re-read');
        return rows.apiKey === undefined ? { id: 3 } : rows.apiKey;
      }),
    };
    const transactional = {
      save: jest.fn(async (value: unknown) => {
        events.push('write');
        return value;
      }),
    };
    const plain = {
      target: 'Thing',
      save: jest.fn(async (value: unknown) => {
        events.push('write outside a transaction');
        return value;
      }),
    };
    const trx = {
      connection: {
        entityMetadatas: [
          { target: Session, tableName: 'sessions' },
          { target: ApiKey, tableName: 'api_keys' },
        ],
      },
      getRepository: (target: unknown) => (target === Session ? sessions : target === ApiKey ? apiKeys : transactional),
    };
    const transaction = jest.fn(async (work: (manager: unknown) => Promise<unknown>) => {
      events.push('begin');
      try {
        const result = await work(trx);
        events.push('commit');
        return result;
      } catch (error) {
        events.push('rollback');
        throw error;
      }
    });
    const anchor = Object.assign(plain, { manager: { transaction } }) as unknown as Repository<{ id: number }>;
    return { anchor, transaction, sessions, apiKeys, transactional, plain, events };
  };

  const asSession = <T>(sessionId: number, work: () => Promise<T>): Promise<T> =>
    ContextStorage.run(async () => {
      ContextStorage.set('CURRENT_SESSION', sessionId);
      return await work();
    });

  it('writes first and re-reads the session last, in one transaction', async () => {
    const { anchor, sessions, events } = build();

    const result = await asSession(7, () => writeAsLiveCaller(anchor, (scope) => scope(anchor).save({ id: 1 })));

    expect(result).toEqual({ id: 1 });
    // Write before lock: whoever revokes takes the account row first, then the sessions. Taking
    // the session lock first would deadlock against it.
    expect(events).toEqual(['begin', 'write', 'session re-read', 'commit']);
    expect(sessions.findOne).toHaveBeenCalledWith({
      where: { id: 7, isRevoked: false },
      select: { id: true },
      loadEagerRelations: false,
      lock: { mode: 'pessimistic_read' },
    });
  });

  it('rolls the write back when the session was revoked while it ran', async () => {
    const { anchor, events } = build({ session: null });

    await expect(
      asSession(7, () => writeAsLiveCaller(anchor, (scope) => scope(anchor).save({ id: 1 }))),
    ).rejects.toMatchObject({ code: AuthErrorCode.SESSION_NOT_FOUND });

    expect(events).toEqual(['begin', 'write', 'session re-read', 'rollback']);
  });

  it('re-reads the API key for a request that was authenticated with one', async () => {
    const { anchor, apiKeys, sessions } = build();

    await ContextStorage.run(async () => {
      ContextStorage.set('CURRENT_API_KEY', 'key-uuid');
      await writeAsLiveCaller(anchor, (scope) => scope(anchor).save({ id: 1 }));
    });

    expect(sessions.findOne).not.toHaveBeenCalled();
    expect(apiKeys.findOne).toHaveBeenCalledWith({
      where: { keyId: 'key-uuid', isActive: true },
      select: { id: true },
      loadEagerRelations: false,
      lock: { mode: 'pessimistic_read' },
    });
  });

  it('rolls the write back when the API key was revoked while it ran', async () => {
    const { anchor, events } = build({ apiKey: null });

    await expect(
      ContextStorage.run(async () => {
        ContextStorage.set('CURRENT_API_KEY', 'key-uuid');
        await writeAsLiveCaller(anchor, (scope) => scope(anchor).save({ id: 1 }));
      }),
    ).rejects.toMatchObject({ code: AuthErrorCode.API_KEY_INVALID });

    expect(events).toEqual(['begin', 'write', 'api key re-read', 'rollback']);
  });

  it('runs the write as it is when no signed-in request is behind it', async () => {
    const { anchor, transaction, plain } = build();

    // Server code and challenge flows: nobody to re-check
    await writeAsLiveCaller(anchor, (scope) => scope(anchor).save({ id: 1 }));
    await ContextStorage.run(() => writeAsLiveCaller(anchor, (scope) => scope(anchor).save({ id: 2 })));

    expect(transaction).not.toHaveBeenCalled();
    expect(plain.save).toHaveBeenCalledTimes(2);
  });

  it('still opens a transaction without a caller when the work ends with a check of its own', async () => {
    const { anchor, events } = build();

    await expect(
      writeAsLiveCaller(
        anchor,
        async (scope) => {
          await scope(anchor).save({ id: 1 });
          throw new Error('the reset code is gone');
        },
        { alwaysTransactional: true },
      ),
    ).rejects.toThrow('the reset code is gone');

    expect(events).toEqual(['begin', 'write', 'rollback']);
  });

  it('does not re-read anything when the work itself fails', async () => {
    const { anchor, sessions, events } = build();

    await expect(
      asSession(7, () =>
        writeAsLiveCaller(anchor, async () => {
          throw new Error('unique violation');
        }),
      ),
    ).rejects.toThrow('unique violation');

    expect(sessions.findOne).not.toHaveBeenCalled();
    expect(events).toEqual(['begin', 'rollback']);
  });

  it('leaves repositories alone when they cannot open a transaction', async () => {
    const save = jest.fn(async (value: unknown) => value);
    const bare = { save } as unknown as Repository<{ id: number }>;

    await asSession(7, () => writeAsLiveCaller(bare, (scope) => scope(bare).save({ id: 1 })));

    expect(save).toHaveBeenCalledWith({ id: 1 });
  });

  it('unscoped hands back the repository it was given', () => {
    const repository = {} as Repository<{ id: number }>;

    expect(unscoped(repository)).toBe(repository);
  });
});

describe('assertLiveCaller', () => {
  class Session extends BaseSession {}
  const trxWith = (sessionRow: { id: number } | null): { trx: never; findOne: jest.Mock } => {
    const findOne = jest.fn().mockResolvedValue(sessionRow);
    const trx = {
      connection: { entityMetadatas: [{ target: Session, tableName: 'sessions' }] },
      getRepository: () => ({ findOne }),
    } as never;
    return { trx, findOne };
  };

  it('passes when the session behind the request is still live', async () => {
    const { trx, findOne } = trxWith({ id: 7 });

    await ContextStorage.run(async () => {
      ContextStorage.set('CURRENT_SESSION', 7);
      await expect(assertLiveCaller(trx)).resolves.toBeUndefined();
    });

    expect(findOne).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 7, isRevoked: false } }));
  });

  it('throws when that session has been revoked, so the surrounding transaction rolls back', async () => {
    const { trx } = trxWith(null);

    await ContextStorage.run(async () => {
      ContextStorage.set('CURRENT_SESSION', 7);
      await expect(assertLiveCaller(trx)).rejects.toMatchObject({ code: AuthErrorCode.SESSION_NOT_FOUND });
    });
  });

  it('has nothing to check for work that no signed-in request is behind', async () => {
    const { trx, findOne } = trxWith(null);

    await expect(assertLiveCaller(trx)).resolves.toBeUndefined();

    expect(findOne).not.toHaveBeenCalled();
  });
});

describe('a challenge answered for an account whose email is still unproven', () => {
  class User extends BaseUser {}
  const trxWith = (userRow: { id: number } | null): { trx: never; findOne: jest.Mock } => {
    const findOne = jest.fn().mockResolvedValue(userRow);
    const trx = {
      connection: { entityMetadatas: [{ target: User, tableName: 'users' }] },
      getRepository: () => ({ findOne }),
    } as never;
    return { trx, findOne };
  };
  const answering = <T>(userId: number, work: () => Promise<T>): Promise<T> =>
    ContextStorage.run(async () => {
      ContextStorage.set(CHALLENGE_UNPROVEN_ACCOUNT, userId);
      return await work();
    });

  it('passes while the email is still unproven', async () => {
    const { trx, findOne } = trxWith({ id: 4 });

    await answering(4, () => assertLiveCaller(trx));

    expect(findOne).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 4, isEmailVerified: false } }));
  });

  it('rolls the write back once someone else has proven the email: the account was claimed', async () => {
    const { trx } = trxWith(null);

    await expect(answering(4, () => assertLiveCaller(trx))).rejects.toMatchObject({
      code: AuthErrorCode.CHALLENGE_INVALID,
    });
  });

  it('has nothing to check when this request proved the email itself', async () => {
    // Enrolling email MFA inside the challenge verifies a code sent to the address
    const { trx, findOne } = trxWith(null);

    await answering(4, async () => {
      noteEmailProvenInRequest(4);
      await assertLiveCaller(trx);
    });

    expect(findOne).not.toHaveBeenCalled();
  });

  it('still checks when the email that was proven belongs to another account', async () => {
    const { trx } = trxWith(null);

    await expect(
      answering(4, async () => {
        noteEmailProvenInRequest(5);
        await assertLiveCaller(trx);
      }),
    ).rejects.toMatchObject({ code: AuthErrorCode.CHALLENGE_INVALID });
  });

  it('remembers a proven email for the rest of the request only', async () => {
    await ContextStorage.run(async () => {
      expect(emailProvenInRequest(4)).toBe(false);
      noteEmailProvenInRequest(4);
      expect(emailProvenInRequest(4)).toBe(true);
    });

    expect(emailProvenInRequest(4)).toBe(false);
    // Outside a request there is nowhere to record it, and that is not an error
    expect(() => noteEmailProvenInRequest(4)).not.toThrow();
  });
});

describe('existsLocked', () => {
  it('reads under a shared lock', async () => {
    const findOne = jest.fn().mockResolvedValue({ id: 1 });
    const repository = { findOne } as unknown as Repository<{ id: number }>;

    expect(await existsLocked(repository, { id: 1 })).toBe(true);
    expect(findOne).toHaveBeenCalledWith({
      where: { id: 1 },
      select: { id: true },
      loadEagerRelations: false,
      lock: { mode: 'pessimistic_read' },
    });
  });

  it('is false when no row matches', async () => {
    const repository = { findOne: jest.fn().mockResolvedValue(null) } as unknown as Repository<{ id: number }>;

    expect(await existsLocked(repository, { id: 1 })).toBe(false);
  });

  it('falls back to a plain read on a database without shared row locks', async () => {
    const unsupported = Object.assign(new Error('lock not supported'), { name: 'LockNotSupportedOnGivenDriverError' });
    const findOne = jest.fn().mockRejectedValueOnce(unsupported).mockResolvedValueOnce({ id: 1 });
    const repository = { findOne } as unknown as Repository<{ id: number }>;

    expect(await existsLocked(repository, { id: 1 })).toBe(true);
    expect(findOne).toHaveBeenLastCalledWith({ where: { id: 1 }, select: { id: true }, loadEagerRelations: false });
  });

  it('does not swallow any other database error', async () => {
    const repository = {
      findOne: jest.fn().mockRejectedValue(new Error('connection lost')),
    } as unknown as Repository<{ id: number }>;

    await expect(existsLocked(repository, { id: 1 })).rejects.toThrow('connection lost');
  });
});
