/**
 * Rules for the optional "reply to a different email" on Contact Us.
 *
 * An Apple "Hide My Email" address (privaterelay.appleid.com) only forwards mail from senders that
 * are registered with Apple, so a reply to it can bounce. A person can give another address that
 * can be reached. The server mirrors the relay check in functions/src/contactMail.ts.
 */

export const MAX_EMAIL_LENGTH = 254;

const RELAY_DOMAIN = 'privaterelay.appleid.com';
const EMAIL_PATTERN = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;

export const isValidEmail = (value: string): boolean =>
  value.length <= MAX_EMAIL_LENGTH && EMAIL_PATTERN.test(value);

/** True for an Apple "Hide My Email" relay address. */
export const isPrivateRelayEmail = (
  email: string | null | undefined,
): boolean => {
  const value = (email ?? '').trim().toLowerCase();
  return value.endsWith(`@${RELAY_DOMAIN}`);
};

/** A short note for people whose account email is a relay address, otherwise null. */
export const relayNotice = (
  accountEmail: string | null | undefined,
): string | null =>
  isPrivateRelayEmail(accountEmail)
    ? 'Your account uses an Apple private email address, which may not receive our replies. Add an email we can reach you at.'
    : null;

export type ReplyEmailCheck =
  | {ok: true; replyEmail: string | null}
  | {ok: false; message: string};

/**
 * Checks what was typed. Empty means "use the account email" (replyEmail null). The same address
 * as the account email is not stored again. A relay address is refused: it has the same problem.
 */
export const checkReplyEmail = (
  typed: string,
  accountEmail: string | null | undefined,
): ReplyEmailCheck => {
  const value = typed.trim();
  if (value === '') {
    return {ok: true, replyEmail: null};
  }
  if (!isValidEmail(value)) {
    return {ok: false, message: 'Please enter a valid email address.'};
  }
  if (isPrivateRelayEmail(value)) {
    return {
      ok: false,
      message:
        'An Apple private email address may not receive our replies. Please use a different email.',
    };
  }
  if (value.toLowerCase() === (accountEmail ?? '').trim().toLowerCase()) {
    return {ok: true, replyEmail: null};
  }
  return {ok: true, replyEmail: value};
};

/** The address replies go to: the one the person gave, else the account email. */
export const replyTarget = (
  accountEmail: string | null | undefined,
  replyEmail: string | null,
): string | null => replyEmail ?? (accountEmail ? accountEmail : null);
