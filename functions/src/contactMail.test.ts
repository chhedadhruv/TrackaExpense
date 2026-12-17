import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import type {Firestore} from 'firebase-admin/firestore';
import {
  CONTACT_RECIPIENT,
  buildContactMail,
  categoryLabel,
  escapeHtml,
  queueContactMail,
} from './contactMail';

const message = {
  userId: 'u1',
  name: 'Sam',
  email: 'sam@example.com',
  category: 'bug',
  messageText: 'Income older than a month is missing',
};

describe('buildContactMail', () => {
  it('addresses the owner and replies to the sender', () => {
    const mail = buildContactMail(message);
    assert.ok(mail);
    assert.equal(mail.to, CONTACT_RECIPIENT);
    assert.equal(mail.replyTo, 'sam@example.com');
    assert.equal(mail.message.subject, 'TrackaExpense: Bug report');
    assert.match(mail.message.text, /Income older than a month is missing/);
  });

  it('escapes the sender text in the HTML part', () => {
    const mail = buildContactMail({
      ...message,
      name: '<b>Sam</b>',
      messageText: '<script>alert(1)</script> & more',
    });
    assert.ok(mail);
    assert.ok(!mail.message.html.includes('<script>'));
    assert.ok(!mail.message.html.includes('<b>'));
    assert.match(
      mail.message.html,
      /&lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; more/,
    );
  });

  it('leaves out replyTo when the stored address is not an email', () => {
    const mail = buildContactMail({...message, email: 'not an email'});
    assert.ok(mail);
    assert.equal('replyTo' in mail, false);
  });

  it('replies to the address the person gave, and shows it', () => {
    const mail = buildContactMail({
      ...message,
      replyEmail: 'sam.real@example.org',
    });
    assert.ok(mail);
    assert.equal(mail.replyTo, 'sam.real@example.org');
    assert.match(mail.message.text, /Reply to: sam\.real@example\.org/);
    assert.match(mail.message.text, /Email: sam@example\.com/);
  });

  it('ignores a reply address that is invalid or a relay address', () => {
    const invalid = buildContactMail({...message, replyEmail: 'nope'});
    assert.ok(invalid);
    assert.equal(invalid.replyTo, 'sam@example.com');
    assert.ok(!invalid.message.text.includes('Reply to:'));

    const relay = buildContactMail({
      ...message,
      replyEmail: 'x1@privaterelay.appleid.com',
    });
    assert.ok(relay);
    assert.equal(relay.replyTo, 'sam@example.com');
  });

  it('warns the owner when the only address is an Apple relay address', () => {
    const mail = buildContactMail({
      ...message,
      email: 'abc@privaterelay.appleid.com',
    });
    assert.ok(mail);
    assert.equal(mail.replyTo, 'abc@privaterelay.appleid.com');
    assert.match(mail.message.text, /Apple private relay address/);
  });

  it('does not warn when a real address was given as well', () => {
    const mail = buildContactMail({
      ...message,
      email: 'abc@privaterelay.appleid.com',
      replyEmail: 'sam.real@example.org',
    });
    assert.ok(mail);
    assert.equal(mail.replyTo, 'sam.real@example.org');
    assert.ok(!mail.message.text.includes('Apple private relay address'));
  });

  it('escapes the reply address in the HTML part', () => {
    const mail = buildContactMail({
      ...message,
      replyEmail: 'a&b@example.com',
    });
    assert.ok(mail);
    assert.match(mail.message.html, /Reply to: a&amp;b@example\.com/);
  });

  it('returns null without message text', () => {
    assert.equal(buildContactMail({...message, messageText: '   '}), null);
    assert.equal(buildContactMail({...message, messageText: 5}), null);
  });

  it('caps very long messages', () => {
    const mail = buildContactMail({...message, messageText: 'x'.repeat(9000)});
    assert.ok(mail);
    assert.ok(mail.message.text.length < 5400);
  });
});

describe('labels and escaping', () => {
  it('maps known categories and defaults to general feedback', () => {
    assert.equal(categoryLabel('feature'), 'Feature request');
    assert.equal(categoryLabel('weird'), 'General feedback');
    assert.equal(categoryLabel(undefined), 'General feedback');
  });

  it('escapes the five HTML characters', () => {
    assert.equal(escapeHtml(`<>&"'`), '&lt;&gt;&amp;&quot;&#39;');
  });
});

interface FakeState {
  created: string[];
  updated: string[];
}

const fakeDb = (state: FakeState, existing = false): Firestore =>
  ({
    collection: () => ({
      doc: (id: string) => ({
        create: async () => {
          if (existing) {
            throw Object.assign(new Error('exists'), {code: 6});
          }
          state.created.push(id);
        },
      }),
    }),
    doc: (path: string) => ({
      update: async () => {
        state.updated.push(path);
      },
    }),
  } as unknown as Firestore);

describe('queueContactMail', () => {
  it('creates one mail document per event and marks the message', async () => {
    const state: FakeState = {created: [], updated: []};
    const result = await queueContactMail(
      fakeDb(state),
      'contact_messages/m1',
      message,
      'evt1',
    );
    assert.equal(result, 'sent');
    assert.deepEqual(state.created, ['contact-evt1']);
    assert.deepEqual(state.updated, ['contact_messages/m1']);
  });

  it('does nothing on a redelivered event', async () => {
    const state: FakeState = {created: [], updated: []};
    const result = await queueContactMail(
      fakeDb(state, true),
      'contact_messages/m1',
      message,
      'evt1',
    );
    assert.equal(result, 'duplicate');
    assert.deepEqual(state.updated, []);
  });

  it('skips an empty message', async () => {
    const state: FakeState = {created: [], updated: []};
    const result = await queueContactMail(
      fakeDb(state),
      'contact_messages/m1',
      {...message, messageText: ''},
      'evt1',
    );
    assert.equal(result, 'skipped');
    assert.deepEqual(state.created, []);
  });
});
