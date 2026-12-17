import {describe, expect, it} from '@jest/globals';
import {
  checkReplyEmail,
  isPrivateRelayEmail,
  isValidEmail,
  relayNotice,
  replyTarget,
} from '../src/utils/contactReply';

const RELAY = 'abc123@privaterelay.appleid.com';

describe('isPrivateRelayEmail', () => {
  it('recognises Apple relay addresses in any case and with spaces', () => {
    expect(isPrivateRelayEmail(RELAY)).toBe(true);
    expect(isPrivateRelayEmail(`  ${RELAY.toUpperCase()} `)).toBe(true);
  });

  it('is false for other addresses and empty values', () => {
    expect(isPrivateRelayEmail('sam@example.com')).toBe(false);
    expect(isPrivateRelayEmail('sam@appleid.com')).toBe(false);
    expect(isPrivateRelayEmail('privaterelay.appleid.com@example.com')).toBe(
      false,
    );
    expect(isPrivateRelayEmail('')).toBe(false);
    expect(isPrivateRelayEmail(null)).toBe(false);
    expect(isPrivateRelayEmail(undefined)).toBe(false);
  });
});

describe('isValidEmail', () => {
  it('accepts normal addresses', () => {
    expect(isValidEmail('sam@example.com')).toBe(true);
    expect(isValidEmail('sam.lee+tag@mail.example.co.in')).toBe(true);
  });

  it('rejects malformed and overlong addresses', () => {
    expect(isValidEmail('sam')).toBe(false);
    expect(isValidEmail('sam@example')).toBe(false);
    expect(isValidEmail('sam @example.com')).toBe(false);
    expect(isValidEmail('a@b.com, c@d.com')).toBe(false);
    expect(isValidEmail(`${'x'.repeat(250)}@example.com`)).toBe(false);
  });
});

describe('checkReplyEmail', () => {
  it('treats an empty field as "use the account email"', () => {
    expect(checkReplyEmail('', RELAY)).toEqual({ok: true, replyEmail: null});
    expect(checkReplyEmail('   ', RELAY)).toEqual({
      ok: true,
      replyEmail: null,
    });
  });

  it('returns a valid address, trimmed', () => {
    expect(checkReplyEmail('  me@example.com ', RELAY)).toEqual({
      ok: true,
      replyEmail: 'me@example.com',
    });
  });

  it('does not store the account email again', () => {
    expect(checkReplyEmail('Sam@Example.com', 'sam@example.com')).toEqual({
      ok: true,
      replyEmail: null,
    });
  });

  it('refuses an invalid address', () => {
    const result = checkReplyEmail('not an email', 'sam@example.com');
    expect(result.ok).toBe(false);
  });

  it('refuses another relay address, which has the same problem', () => {
    const result = checkReplyEmail('other@privaterelay.appleid.com', RELAY);
    expect(result.ok).toBe(false);
  });
});

describe('relayNotice and replyTarget', () => {
  it('shows the note only for relay account emails', () => {
    expect(relayNotice(RELAY)).toMatch(/Apple private email/);
    expect(relayNotice('sam@example.com')).toBeNull();
    expect(relayNotice(null)).toBeNull();
  });

  it('replies to the given address, else the account email', () => {
    expect(replyTarget('sam@example.com', 'me@example.com')).toBe(
      'me@example.com',
    );
    expect(replyTarget('sam@example.com', null)).toBe('sam@example.com');
    expect(replyTarget(null, null)).toBeNull();
    expect(replyTarget('', null)).toBeNull();
  });
});
