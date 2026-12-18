import { createHash, timingSafeEqual } from 'crypto';
import { IsNull, LessThan, Repository } from 'typeorm';
import { BaseVerificationToken } from '../entities';

/**
 * Metadata key under which a verification token records the address its code was sent to.
 */
export const DESTINATION_HASH_KEY = 'destinationHash';

/**
 * Hash the email or phone a code is sent to.
 *
 * The hash, not the address, is stored on the token so the address is not duplicated outside
 * the user row.
 *
 * @param destination - Email address or phone number
 * @returns SHA-256 hex digest of the trimmed, lowercased address
 */
export function hashDestination(destination: string): string {
  return createHash('sha256').update(destination.trim().toLowerCase()).digest('hex');
}

/**
 * Whether a token's code was sent to the given address.
 *
 * A code proves control of the address it was delivered to and nothing else. Without this
 * check a user could request a code at one address, change the account to another, and have
 * the old code mark the new address verified. Tokens issued before destinations were
 * recorded carry no hash and match any address; they expire within the hour.
 *
 * @param token - Verification token
 * @param destination - Address the account has now
 * @returns False when the token was issued for a different address
 */
export function isIssuedFor(
  token: { metadata?: Record<string, unknown> | null },
  destination: string | null | undefined,
): boolean {
  const recorded = token.metadata?.[DESTINATION_HASH_KEY];
  if (typeof recorded !== 'string') {
    return true;
  }
  return Boolean(destination) && recorded === hashDestination(destination as string);
}

/**
 * Compare a stored code with a submitted one in constant time.
 *
 * @param stored - Code held on the token
 * @param submitted - Code supplied by the caller
 * @returns True when they are equal, ignoring surrounding whitespace
 */
export function codesMatch(stored: string | null | undefined, submitted: unknown): boolean {
  if (stored === null || stored === undefined || submitted === null || submitted === undefined) {
    return false;
  }
  const a = Buffer.from(String(stored).trim());
  const b = Buffer.from(String(submitted).trim());
  return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Count one attempt against a token, atomically.
 *
 * Runs `attempts = attempts + 1` only while the token is unused and below the limit, so the
 * limit holds however many guesses arrive at once. Call it before comparing the code: a
 * guess that is compared first and counted afterwards is not limited under concurrency.
 *
 * @param repository - Verification token repository
 * @param tokenId - Token to count the attempt against
 * @param maxAttempts - Attempts allowed per token
 * @returns False when the token has no attempts left or has already been used
 */
export async function reserveAttempt(
  repository: Repository<BaseVerificationToken>,
  tokenId: number,
  maxAttempts: number,
): Promise<boolean> {
  const result = await repository.increment(
    { id: tokenId, usedAt: IsNull(), attempts: LessThan(maxAttempts) },
    'attempts',
    1,
  );
  return result.affected === 1;
}

/**
 * Give back an attempt taken by {@link reserveAttempt} after the code turned out to be right.
 *
 * Used where a correct code is checked without being consumed, so only wrong guesses count.
 *
 * @param repository - Verification token repository
 * @param tokenId - Token the attempt was counted against
 */
export async function releaseAttempt(repository: Repository<BaseVerificationToken>, tokenId: number): Promise<void> {
  await repository.decrement({ id: tokenId, usedAt: IsNull() }, 'attempts', 1);
}

/**
 * Mark a token used, atomically.
 *
 * @param repository - Verification token repository
 * @param tokenId - Token to consume
 * @returns False when another request consumed it first
 */
export async function consumeToken(repository: Repository<BaseVerificationToken>, tokenId: number): Promise<boolean> {
  const result = await repository.update({ id: tokenId, usedAt: IsNull() }, { usedAt: new Date() });
  return result.affected === 1;
}
