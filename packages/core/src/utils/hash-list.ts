/**
 * Matches a complete argon2 hash, e.g. `$argon2id$v=19$m=65536,t=3,p=4$<salt>$<hash>`.
 */
const COMPLETE_ARGON2_HASH = /^\$argon2(id|i|d)\$v=\d+\$m=\d+,t=\d+,p=\d+\$[A-Za-z0-9+/]+\$[A-Za-z0-9+/]+$/;

/**
 * Matches a piece of an argon2 hash that was cut off from its beginning: `t=3` or `p=4$<salt>$<hash>`.
 */
const ARGON2_TAIL_FRAGMENT = /^(t=\d+$|p=\d+\$)/;

/**
 * Rebuild a list of password hashes that was split on the commas inside the hashes.
 *
 * Argon2 hashes contain commas (`$argon2id$v=19$m=65536,t=3,p=4$...`). A column that stores a
 * string array comma-joined, as TypeORM's `simple-array` does, therefore hands every hash back
 * as three pieces. Nothing verifies against a piece, so backup codes never matched and reused
 * passwords were never found in the history.
 *
 * The stored text is intact, so the pieces are put back together: a piece that does not start
 * with `$` continues the entry before it. Entries left incomplete (a history trimmed while it
 * was in pieces can begin or end mid-hash) are dropped. A list that was never split, such as
 * one read from a JSON column, is returned unchanged.
 *
 * @param list - Hash list as read from storage
 * @returns The hashes, whole
 *
 * @example
 * ```typescript
 * rejoinHashList(['$argon2id$v=19$m=65536', 't=3', 'p=4$c2FsdA$aGFzaA']);
 * // ['$argon2id$v=19$m=65536,t=3,p=4$c2FsdA$aGFzaA']
 * ```
 */
export function rejoinHashList(list: readonly string[] | null | undefined): string[] {
  if (!Array.isArray(list)) {
    return [];
  }

  const entries: string[] = [];
  for (const piece of list) {
    if (typeof piece !== 'string' || piece === '') {
      continue;
    }
    const continuesPrevious = !piece.startsWith('$') && entries.length > 0;
    if (continuesPrevious && entries[entries.length - 1].startsWith('$argon2')) {
      entries[entries.length - 1] += `,${piece}`;
    } else {
      entries.push(piece);
    }
  }

  return entries.filter((entry) =>
    entry.startsWith('$argon2') ? COMPLETE_ARGON2_HASH.test(entry) : !ARGON2_TAIL_FRAGMENT.test(entry),
  );
}
