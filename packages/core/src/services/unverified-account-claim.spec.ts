import type { Repository } from 'typeorm';
import { claimUnverifiedAccount } from './unverified-account-claim';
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
import { AuthErrorCode } from '../enums/error-codes.enum';

class User extends BaseUser {}
class Session extends BaseSession {}
class VerificationToken extends BaseVerificationToken {}
class ChallengeSession extends BaseChallengeSession {}
class MFADevice extends BaseMFADevice {}
class SocialAccount extends BaseSocialAccount {}
class TrustedDevice extends BaseTrustedDevice {}
class ApiKey extends BaseApiKey {}

/** An unrelated entity a host app might register under the same class name. */
const HostAppSession = { Session: class Session {} }.Session;

type Target = new () => object;

interface Harness {
  userRepository: Repository<BaseUser>;
  calls: Array<{ target: Target; op: 'update' | 'delete'; criteria: unknown; values?: unknown }>;
}

const ALL: Target[] = [
  User,
  Session,
  VerificationToken,
  ChallengeSession,
  MFADevice,
  SocialAccount,
  TrustedDevice,
  ApiKey,
];

const harness = (targets: Target[], claimed = 1): Harness => {
  const calls: Harness['calls'] = [];
  const trx = {
    connection: { entityMetadatas: targets.map((target) => ({ target, tableName: `custom_${target.name}` })) },
    getRepository: (target: Target): unknown => ({
      update: async (criteria: unknown, values: unknown): Promise<{ affected: number }> => {
        calls.push({ target, op: 'update', criteria, values });
        return { affected: target === User ? claimed : 2 };
      },
      delete: async (criteria: unknown): Promise<{ affected: number }> => {
        calls.push({ target, op: 'delete', criteria });
        return { affected: 3 };
      },
    }),
  };
  const userRepository = {
    target: User,
    manager: { transaction: async (work: (t: unknown) => Promise<unknown>): Promise<unknown> => await work(trx) },
  } as unknown as Repository<BaseUser>;
  return { userRepository, calls };
};

const user = {
  id: 7,
  email: 'victim@example.com',
  isEmailVerified: false,
  passwordHash: 'hash',
  phone: '+61400000666',
} as IUser;

describe('claimUnverifiedAccount', () => {
  it('clears every credential on the user row, only while the email is still unverified', async () => {
    const { userRepository, calls } = harness(ALL);

    await claimUnverifiedAccount(userRepository, user);

    expect(calls[0].target).toBe(User);
    expect(calls[0].criteria).toEqual({ id: 7, email: 'victim@example.com', isEmailVerified: false });
    expect(calls[0].values).toEqual(
      expect.objectContaining({
        isEmailVerified: true,
        passwordHash: null,
        phone: null,
        isPhoneVerified: false,
        mfaEnabled: false,
        totpSecret: null,
        backupCodes: null,
      }),
    );
  });

  it('removes sessions, codes, challenges, MFA, social links, trusted devices and API keys', async () => {
    const { userRepository, calls } = harness(ALL);

    const removed = await claimUnverifiedAccount(userRepository, user);

    const deleted = calls.filter((call) => call.op === 'delete').map((call) => call.target);
    expect(deleted).toEqual([VerificationToken, ChallengeSession, MFADevice, SocialAccount, TrustedDevice]);
    expect(calls.find((call) => call.target === Session)?.values).toEqual(expect.objectContaining({ isRevoked: true }));
    expect(calls.find((call) => call.target === ApiKey)?.values).toEqual(expect.objectContaining({ isActive: false }));
    for (const call of calls.slice(1)) {
      expect(call.criteria).toEqual(expect.objectContaining({ userId: 7 }));
    }
    expect(removed).toEqual({
      password: true,
      phone: true,
      sessions: 2,
      mfaDevices: 3,
      trustedDevices: 3,
      socialAccounts: 3,
      apiKeys: 2,
    });
  });

  it('touches nothing else when the account changed since it was read', async () => {
    const { userRepository, calls } = harness(ALL, 0);

    await expect(claimUnverifiedAccount(userRepository, user)).resolves.toBeNull();

    expect(calls).toHaveLength(1);
  });

  it('uses the toolkit entity when the host app registers one with the same name', async () => {
    const { userRepository, calls } = harness([HostAppSession as Target, ...ALL]);

    await claimUnverifiedAccount(userRepository, user);

    expect(calls.some((call) => call.target === Session)).toBe(true);
    expect(calls.some((call) => call.target === HostAppSession)).toBe(false);
  });

  it('works without the optional trusted device and API key entities', async () => {
    const { userRepository } = harness(ALL.filter((target) => target !== TrustedDevice && target !== ApiKey));

    await expect(claimUnverifiedAccount(userRepository, user)).resolves.toEqual(
      expect.objectContaining({ trustedDevices: 0, apiKeys: 0 }),
    );
  });

  it.each([Session, VerificationToken, ChallengeSession, MFADevice, SocialAccount])(
    'fails instead of leaving credentials behind when %p is not registered',
    async (missing) => {
      const { userRepository } = harness(ALL.filter((target) => target !== missing));

      await expect(claimUnverifiedAccount(userRepository, user)).rejects.toMatchObject({
        code: AuthErrorCode.INTERNAL_ERROR,
      });
    },
  );
});
