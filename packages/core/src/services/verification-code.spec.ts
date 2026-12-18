import { IsNull, LessThan, Repository } from 'typeorm';
import { BaseVerificationToken } from '../entities';
import {
  DESTINATION_HASH_KEY,
  codesMatch,
  consumeToken,
  hashDestination,
  isIssuedFor,
  releaseAttempt,
  reserveAttempt,
} from './verification-code';

describe('verification-code', () => {
  describe('hashDestination', () => {
    it('ignores case and surrounding whitespace', () => {
      expect(hashDestination(' Jane@Example.com ')).toBe(hashDestination('jane@example.com'));
    });

    it('differs between addresses and never contains the address', () => {
      const hash = hashDestination('jane@example.com');
      expect(hash).not.toBe(hashDestination('john@example.com'));
      expect(hash).toMatch(/^[0-9a-f]{64}$/);
    });
  });

  describe('isIssuedFor', () => {
    const tokenFor = (destination: string): { metadata: Record<string, unknown> } => ({
      metadata: { [DESTINATION_HASH_KEY]: hashDestination(destination) },
    });

    it('accepts the address the code was sent to', () => {
      expect(isIssuedFor(tokenFor('jane@example.com'), 'Jane@Example.com')).toBe(true);
      expect(isIssuedFor(tokenFor('+61400000001'), '+61400000001')).toBe(true);
    });

    it('rejects a different address', () => {
      expect(isIssuedFor(tokenFor('jane@example.com'), 'victim@example.com')).toBe(false);
      expect(isIssuedFor(tokenFor('+61400000001'), '+61400000002')).toBe(false);
    });

    it('rejects when the account no longer has an address', () => {
      expect(isIssuedFor(tokenFor('+61400000001'), null)).toBe(false);
      expect(isIssuedFor(tokenFor('+61400000001'), undefined)).toBe(false);
    });

    it('accepts a token issued before destinations were recorded', () => {
      expect(isIssuedFor({ metadata: null }, 'jane@example.com')).toBe(true);
      expect(isIssuedFor({}, 'jane@example.com')).toBe(true);
      expect(isIssuedFor({ metadata: { other: 1 } }, 'jane@example.com')).toBe(true);
    });
  });

  describe('codesMatch', () => {
    it('matches equal codes, ignoring whitespace and number/string differences', () => {
      expect(codesMatch('123456', '123456')).toBe(true);
      expect(codesMatch('123456', ' 123456 ')).toBe(true);
      expect(codesMatch('123456', 123456)).toBe(true);
    });

    it('rejects different codes, including different lengths', () => {
      expect(codesMatch('123456', '123457')).toBe(false);
      expect(codesMatch('123456', '12345')).toBe(false);
      expect(codesMatch('123456', '1234567')).toBe(false);
    });

    it('rejects missing or empty values', () => {
      expect(codesMatch(null, '123456')).toBe(false);
      expect(codesMatch(undefined, '123456')).toBe(false);
      expect(codesMatch('123456', undefined)).toBe(false);
      expect(codesMatch('', '')).toBe(false);
    });
  });

  describe('atomic token operations', () => {
    let repository: { increment: jest.Mock; decrement: jest.Mock; update: jest.Mock };
    const asRepository = (): Repository<BaseVerificationToken> =>
      repository as unknown as Repository<BaseVerificationToken>;

    beforeEach(() => {
      repository = {
        increment: jest.fn().mockResolvedValue({ affected: 1 }),
        decrement: jest.fn().mockResolvedValue({ affected: 1 }),
        update: jest.fn().mockResolvedValue({ affected: 1 }),
      };
    });

    it('reserveAttempt increments only while the token is unused and below the limit', async () => {
      await expect(reserveAttempt(asRepository(), 7, 3)).resolves.toBe(true);

      expect(repository.increment).toHaveBeenCalledWith(
        { id: 7, usedAt: IsNull(), attempts: LessThan(3) },
        'attempts',
        1,
      );
    });

    it('reserveAttempt reports no attempt left when no row was updated', async () => {
      repository.increment.mockResolvedValue({ affected: 0 });
      await expect(reserveAttempt(asRepository(), 7, 3)).resolves.toBe(false);
    });

    it('reserveAttempt fails closed when the driver reports no affected count', async () => {
      repository.increment.mockResolvedValue({});
      await expect(reserveAttempt(asRepository(), 7, 3)).resolves.toBe(false);
    });

    it('releaseAttempt gives one attempt back on an unused token', async () => {
      await releaseAttempt(asRepository(), 7);
      expect(repository.decrement).toHaveBeenCalledWith({ id: 7, usedAt: IsNull() }, 'attempts', 1);
    });

    it('consumeToken marks the token used only if it is still unused', async () => {
      await expect(consumeToken(asRepository(), 7)).resolves.toBe(true);
      expect(repository.update).toHaveBeenCalledWith({ id: 7, usedAt: IsNull() }, { usedAt: expect.any(Date) });
    });

    it('consumeToken reports a lost race when no row was updated', async () => {
      repository.update.mockResolvedValue({ affected: 0 });
      await expect(consumeToken(asRepository(), 7)).resolves.toBe(false);
    });
  });
});
