import { Repository } from 'typeorm';
import { BaseRateLimit, BaseStorageLock } from '@nauth-toolkit/core';
import { DatabaseStorageAdapter } from './database-storage.adapter';

/**
 * Unit tests for the counter in DatabaseStorageAdapter.
 *
 * The row lock cannot protect a counter that does not exist yet, so the first increments of a
 * key race each other. These tests pin what happens to the loser of that race.
 */
describe('DatabaseStorageAdapter.incr', () => {
  const uniqueViolation = (): Error => Object.assign(new Error('duplicate key value'), { code: '23505' });

  /** A repository whose transaction outcomes are scripted, one per call. */
  const build = (outcomes: Array<number | Error>): { adapter: DatabaseStorageAdapter; transaction: jest.Mock } => {
    const transaction = jest.fn(async () => {
      const outcome = outcomes.shift();
      if (outcome instanceof Error) {
        throw outcome;
      }
      return outcome;
    });
    const repo = { manager: { transaction }, target: 'nauth_rate_limits' } as unknown as Repository<BaseRateLimit>;
    const adapter = new DatabaseStorageAdapter(repo, repo as unknown as Repository<BaseStorageLock>);
    return { adapter, transaction };
  };

  it('returns the new value when the increment succeeds first time', async () => {
    const { adapter, transaction } = build([4]);

    expect(await adapter.incr('nauth:mfa-attempts:user:1', 3600)).toBe(4);
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it('tries again when another request created the counter first', async () => {
    // The loser of the race used to surface a unique-key error to its caller
    const { adapter, transaction } = build([uniqueViolation(), 2]);

    expect(await adapter.incr('nauth:mfa-attempts:user:1', 3600)).toBe(2);
    expect(transaction).toHaveBeenCalledTimes(2);
  });

  it('gives up after three tries and reports the database error', async () => {
    const { adapter, transaction } = build([uniqueViolation(), uniqueViolation(), new Error('connection lost')]);

    await expect(adapter.incr('nauth:mfa-attempts:user:1', 3600)).rejects.toThrow('connection lost');
    expect(transaction).toHaveBeenCalledTimes(3);
  });
});
