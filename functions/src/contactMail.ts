import type {Firestore} from 'firebase-admin/firestore';
import * as logger from 'firebase-functions/logger';
import type {Fields} from './derive';

/**
 * "Contact Us" messages by email. The app writes `contact_messages/{id}`; this turns each new one
 * into one document in `mail`, which the Trigger Email extension delivers over SMTP. Old app
 * versions write the same document, so they are covered without an update.
 *
 * The mail document id is the id of the Firestore event, which is the same on every redelivery, and
 * it is created with `create()`, so a retried event cannot send the email twice.
 */

export const CONTACT_RECIPIENT = 'me@dhruvchheda.com';

const CATEGORY_LABELS: Record<string, string> = {
  feedback: 'General feedback',
  bug: 'Bug report',
  feature: 'Feature request',
  support: 'Technical support',
};

export interface ContactMail {
  to: string;
  replyTo?: string;
  message: {subject: string; text: string; html: string};
}

const MAX_TEXT = 5000;

const asText = (value: unknown): string =>
  typeof value === 'string' ? value.trim() : '';

export const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const looksLikeEmail = (value: string): boolean =>
  /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(value);

/**
 * An Apple "Hide My Email" address. Apple forwards mail to it only from senders registered with
 * Apple, so a reply sent from this project can bounce. Mirrors src/utils/contactReply.ts.
 */
export const isPrivateRelayEmail = (value: string): boolean =>
  value.trim().toLowerCase().endsWith('@privaterelay.appleid.com');

/** The category as a readable label; anything unknown is shown as general feedback. */
export const categoryLabel = (category: unknown): string =>
  CATEGORY_LABELS[asText(category)] ?? CATEGORY_LABELS.feedback;

/**
 * The email for one message, or null when there is no message text to send. The sender's text is
 * escaped for the HTML part. `replyTo` is the address the person gave in `replyEmail` when it looks
 * valid and is not a relay address, else the account `email` when that looks valid, so a reply goes
 * straight to the person. When the only address is an Apple relay address the email says so, since
 * a reply to it can bounce.
 */
export const buildContactMail = (
  data: Fields,
  recipient: string = CONTACT_RECIPIENT,
): ContactMail | null => {
  const body = asText(data.messageText).slice(0, MAX_TEXT);
  if (!body) {
    return null;
  }
  const label = categoryLabel(data.category);
  const name = asText(data.name).slice(0, 200);
  const email = asText(data.email).slice(0, 320);
  const given = asText(data.replyEmail).slice(0, 320);
  const replyEmail =
    looksLikeEmail(given) && !isPrivateRelayEmail(given) ? given : '';
  const uid = asText(data.userId).slice(0, 128);
  const replyTo = replyEmail || (looksLikeEmail(email) ? email : '');

  const lines = [
    `Category: ${label}`,
    `From: ${name || email || 'unknown'}`,
    `Email: ${email || 'none'}`,
    ...(replyEmail ? [`Reply to: ${replyEmail}`] : []),
    ...(!replyEmail && isPrivateRelayEmail(email)
      ? [
          'Note: Apple private relay address and no other email given, so a reply may bounce.',
        ]
      : []),
    `User id: ${uid || 'none'}`,
  ];
  const text = `${lines.join('\n')}\n\n${body}\n`;
  const html =
    `<p>${lines.map(escapeHtml).join('<br>')}</p>` +
    `<p style="white-space:pre-wrap">${escapeHtml(body)}</p>`;

  return {
    to: recipient,
    ...(replyTo ? {replyTo} : {}),
    message: {
      subject: `TrackaExpense: ${label}`,
      text,
      html,
    },
  };
};

export type ContactMailResult = 'sent' | 'duplicate' | 'skipped';

/**
 * Queues the email for a new contact message and marks the message `emailed`. 'duplicate' means
 * the mail document for this event already exists (a redelivery); 'skipped' means the message had
 * no text.
 */
export const queueContactMail = async (
  db: Firestore,
  messagePath: string,
  data: Fields,
  eventId: string,
): Promise<ContactMailResult> => {
  const mail = buildContactMail(data);
  if (!mail) {
    return 'skipped';
  }
  try {
    await db.collection('mail').doc(`contact-${eventId}`).create(mail);
  } catch (error) {
    if ((error as {code?: number}).code === 6) {
      // ALREADY_EXISTS: this event was already handled.
      return 'duplicate';
    }
    throw error;
  }
  try {
    await db.doc(messagePath).update({status: 'emailed'});
  } catch (error) {
    // The email is queued; failing to mark the message must not cause a second email.
    logger.warn('Could not mark contact message as emailed', {
      path: messagePath,
      error: String(error),
    });
  }
  return 'sent';
};
