import { rejoinHashList } from './hash-list';

describe('rejoinHashList', () => {
  const a = '$argon2id$v=19$m=65536,t=3,p=4$c2FsdEE$aGFzaEE';
  const b = '$argon2id$v=19$m=65536,t=3,p=4$c2FsdEI$aGFzaEI+/w';
  /** What a comma-joined (`simple-array`) column returns for these hashes. */
  const split = (...hashes: string[]): string[] => hashes.join(',').split(',');

  it('puts hashes that were split on their commas back together', () => {
    expect(split(a)).toHaveLength(3);
    expect(rejoinHashList(split(a))).toEqual([a]);
    expect(rejoinHashList(split(a, b))).toEqual([a, b]);
  });

  it('returns a list that was never split unchanged', () => {
    expect(rejoinHashList([a, b])).toEqual([a, b]);
  });

  it('returns an empty list for null, undefined or empty input', () => {
    expect(rejoinHashList(null)).toEqual([]);
    expect(rejoinHashList(undefined)).toEqual([]);
    expect(rejoinHashList([])).toEqual([]);
  });

  it('drops a hash cut off at the start of the list', () => {
    // A history trimmed to N entries while in pieces can begin mid-hash
    const trimmed = split(a, b).slice(1);
    expect(rejoinHashList(trimmed)).toEqual([b]);
  });

  it('drops a hash cut off at the end of the list', () => {
    const trimmed = split(a, b).slice(0, 4);
    expect(rejoinHashList(trimmed)).toEqual([a]);
  });

  it('keeps hashes of other formats, which contain no commas', () => {
    const bcrypt = '$2b$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy';
    expect(rejoinHashList([bcrypt, ...split(a)])).toEqual([bcrypt, a]);
  });

  it('ignores empty and non-string entries', () => {
    expect(rejoinHashList(['', ...split(a), null as unknown as string])).toEqual([a]);
  });

  it('does not change its input', () => {
    const input = split(a);
    const copy = [...input];
    rejoinHashList(input);
    expect(input).toEqual(copy);
  });
});
