import {getApp, initializeApp} from 'firebase-admin/app';
import {getStorage} from 'firebase-admin/storage';
import {ReceiptScanError, scanReceipt as scanReceiptCore} from './receipt';
import {recognizeText} from './vision';
import {
  DocumentReference,
  getFirestore,
  type Firestore,
} from 'firebase-admin/firestore';
import * as logger from 'firebase-functions/logger';
import {setGlobalOptions} from 'firebase-functions/v2';
import {defineSecret} from 'firebase-functions/params';
import {
  onDocumentCreated,
  onDocumentWritten,
} from 'firebase-functions/v2/firestore';
import {queueContactMail} from './contactMail';
import {HttpsError, onCall} from 'firebase-functions/v2/https';
import {onSchedule} from 'firebase-functions/v2/scheduler';
import {runRecurring} from './recurringJob';
import {runMonthly, runWeekly} from './weeklyJob';
import {runSettleReminders} from './settleJob';
import {runFun} from './funJob';
import {runCardDue} from './cardDueJob';
import {
  InvitationError,
  respondToInvitation as respondToInvitationCore,
} from './invitation';
import {evaluateBudgets} from './budgetAlerts';
import {
  InviteLinkError,
  createInviteLink,
  joinGroupByLink as joinGroupByLinkCore,
  previewInviteLink,
  revokeInviteLinks,
  type CallerIdentity as InviteLinkCaller,
} from './inviteLinks';
import {mirrorGoals} from './goalsSync';
import {crossedTarget, notifyGoalReached} from './goalReached';
import {LookupInputError, lookupUsers} from './lookup';
import {isFlagOn} from './remoteFlag';
import {PushError, sendPush as sendPushCore} from './push';
import {
  SettlementError,
  deleteSettlement as deleteSettlementCore,
  recordSettlement as recordSettlementCore,
} from './settlement';
import {changedFields, type Derived, type Fields} from './derive';
import {deriveForKind, makeLookups, type Kind} from './sources';

/**
 * Keeps the additive minor-unit fields (amountMinor, balanceMinor, ...) in step with the legacy
 * fields. Old installed apps only write the legacy fields, so this is what makes the new fields
 * trustworthy until the new app ships. Every trigger only ever sets new fields, never touches or
 * removes a legacy one, and writes nothing when the document is already up to date (which is also
 * what stops it from triggering itself). The derivation itself lives in sources.ts and is shared
 * with the backfill.
 */

setGlobalOptions({region: 'asia-south1', maxInstances: 3});
initializeApp();
const db = getFirestore();
// No memoization: a user's currency change must be seen by the next trigger.
const lookups = makeLookups(db, false);

const apply = async (
  ref: DocumentReference,
  data: Fields,
  derived: Derived,
): Promise<void> => {
  if (derived.skipped.length > 0) {
    logger.warn('Value could not be derived', {
      path: ref.path,
      skipped: derived.skipped,
    });
  }
  const changed = changedFields(data, derived.fields);
  if (!changed) {
    return;
  }
  try {
    await ref.update(changed);
  } catch (error) {
    // The document may have been deleted since the event; there is nothing to repair then.
    logger.warn('Could not write minor-unit fields', {
      path: ref.path,
      error: String(error),
    });
  }
};

const onWritten = (document: string, kind: Kind) =>
  onDocumentWritten(document, async event => {
    const after = event.data?.after;
    if (!after || !after.exists) {
      return;
    }
    const data = after.data() as Fields;
    const derived = await deriveForKind(kind, data, event.params.uid, lookups);
    await apply(after.ref, data, derived);
  });

export const minorFromTransaction = onWritten(
  'users/{uid}/transactions/{transactionId}',
  'transaction',
);
export const minorFromSplit = onWritten(
  'groups/{groupId}/splits/{splitId}',
  'split',
);
export const minorFromSettlement = onWritten(
  'groups/{groupId}/settlements/{settlementId}',
  'settlement',
);
export const minorFromIou = onWritten('ious/{iouId}', 'iou');
export const minorFromSavingsHistory = onWritten(
  'users/{uid}/savingsHistory/{entryId}',
  'savingsHistory',
);
export const minorFromUser = onWritten('users/{uid}', 'user');
// memberIds (uids) follows the email list `members`, which old apps keep writing.
export const memberIdsFromGroup = onWritten('groups/{groupId}', 'group');

const settlementCallable = (
  name: string,
  run: typeof recordSettlementCore | typeof deleteSettlementCore,
) =>
  onCall(async request => {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'Sign in to settle up.');
    }
    try {
      return await run(db, request.auth.uid, request.data);
    } catch (error) {
      if (error instanceof SettlementError) {
        throw new HttpsError(error.code, error.message);
      }
      logger.error(`${name} failed`, {error: String(error)});
      throw new HttpsError('internal', 'The settlement could not be saved.');
    }
  });

/** Records a settlement atomically: documents, both balances and the transactions. */
export const recordSettlement = settlementCallable(
  'recordSettlement',
  recordSettlementCore,
);
/** Deletes a settlement atomically and reverses everything recordSettlement did. */
export const deleteSettlement = settlementCallable(
  'deleteSettlement',
  deleteSettlementCore,
);

// The OneSignal REST API key lives only in Secret Manager (firebase functions:secrets:set).
const oneSignalApiKey = defineSecret('ONESIGNAL_API_KEY');
// The app id is public (it is also in the app); only the REST API key is secret.
const ONESIGNAL_APP_ID = '5dc1c59a-d523-4725-8434-d7ea90803d29';

/**
 * Sends a push notification through OneSignal to the caller or to people in one of the caller's
 * groups. This replaces the app reading other users' FCM tokens.
 */
export const sendPush = onCall({secrets: [oneSignalApiKey]}, async request => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Sign in to send notifications.');
  }
  const token = request.auth.token;
  try {
    return await sendPushCore(
      {
        db,
        fetchFn: fetch,
        // Not set (for example in the emulator): the function stores the in-app copy only.
        apiKey: process.env.ONESIGNAL_API_KEY || undefined,
        appId: ONESIGNAL_APP_ID,
      },
      {
        uid: request.auth.uid,
        email: token.email,
        emailVerified: token.email_verified === true,
      },
      request.data,
    );
  } catch (error) {
    if (error instanceof PushError) {
      throw new HttpsError(error.code, error.message);
    }
    logger.error('sendPush failed', {error: String(error)});
    throw new HttpsError('internal', 'The notification could not be sent.');
  }
});

/**
 * Reads a receipt photo the caller uploaded to `bills/{uid}/` and proposes the amount, date and
 * merchant (see receipt.ts). Off unless the Remote Config flag `enable_receipt_scan` is "true";
 * needs the Cloud Vision API enabled on the project. Never saves a transaction.
 */
export const scanReceipt = onCall(
  {memory: '512MiB', timeoutSeconds: 60},
  async request => {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'Sign in to scan a receipt.');
    }
    if (request.auth.token.email_verified !== true) {
      throw new HttpsError(
        'permission-denied',
        'Verify your email to scan receipts.',
      );
    }
    if (!(await isFlagOn('enable_receipt_scan'))) {
      throw new HttpsError(
        'failed-precondition',
        'Receipt scanning is not available yet.',
      );
    }
    const bucket = getStorage().bucket();
    try {
      return await scanReceiptCore(
        {
          db,
          statImage: async path => {
            const file = bucket.file(path);
            const [exists] = await file.exists();
            if (!exists) {
              return null;
            }
            const [meta] = await file.getMetadata();
            return {
              size: Number(meta.size ?? 0),
              contentType: String(meta.contentType ?? ''),
            };
          },
          readImage: async path => (await bucket.file(path).download())[0],
          recognize: image =>
            recognizeText(image, async () => {
              const credential = getApp().options.credential;
              const token = await credential?.getAccessToken();
              if (!token) {
                throw new Error('No service account token');
              }
              return token.access_token;
            }),
        },
        request.auth.uid,
        request.data,
      );
    } catch (error) {
      if (error instanceof ReceiptScanError) {
        throw new HttpsError(error.code, error.message);
      }
      logger.error('scanReceipt failed', {error: String(error)});
      throw new HttpsError('internal', 'The receipt could not be scanned.');
    }
  },
);

/** Accepts or declines a group invitation addressed to the (verified) caller. */
export const respondToInvitation = onCall(async request => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Sign in to answer an invitation.');
  }
  const token = request.auth.token;
  try {
    return await respondToInvitationCore(
      db,
      {
        uid: request.auth.uid,
        email: token.email,
        emailVerified: token.email_verified === true,
        name: typeof token.name === 'string' ? token.name : undefined,
      },
      request.data,
    );
  } catch (error) {
    if (error instanceof InvitationError) {
      throw new HttpsError(error.code, error.message);
    }
    logger.error('respondToInvitation failed', {error: String(error)});
    throw new HttpsError('internal', 'The invitation could not be answered.');
  }
});

type InviteLinkRun = (
  db: Firestore,
  caller: InviteLinkCaller,
  input: unknown,
) => Promise<unknown>;

const inviteLinkCallable = (name: string, run: InviteLinkRun) =>
  onCall(async request => {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'Sign in to use invite links.');
    }
    const token = request.auth.token;
    try {
      return await run(
        db,
        {
          uid: request.auth.uid,
          email: token.email,
          emailVerified: token.email_verified === true,
          name: typeof token.name === 'string' ? token.name : undefined,
        },
        request.data,
      );
    } catch (error) {
      if (error instanceof InviteLinkError) {
        throw new HttpsError(error.code, error.message);
      }
      logger.error(`${name} failed`, {error: String(error)});
      throw new HttpsError('internal', 'The invite link could not be used.');
    }
  });

/** Makes an invite link (a random token, stored as a hash) for a group the caller is in. */
export const createGroupInviteLink = inviteLinkCallable(
  'createGroupInviteLink',
  createInviteLink,
);
/** The group name and size behind a link, for the confirm screen. */
export const previewGroupInviteLink = inviteLinkCallable(
  'previewGroupInviteLink',
  previewInviteLink,
);
/** Joins the caller to the group the link belongs to, in one transaction. */
export const joinGroupByLink = inviteLinkCallable(
  'joinGroupByLink',
  joinGroupByLinkCore,
);
/** Cancels the caller's links of a group (every link of the group for its creator). */
export const revokeGroupInviteLinks = inviteLinkCallable(
  'revokeGroupInviteLinks',
  revokeInviteLinks,
);

/**
 * Finds other users by email or phone and returns only uid, email, name and avatar. Signed-in
 * callers only. This replaces the clients reading other users' profile documents.
 */
export const lookupUsersByContact = onCall(async request => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Sign in to look up users.');
  }
  try {
    return await lookupUsers(db, request.data);
  } catch (error) {
    if (error instanceof LookupInputError) {
      throw new HttpsError('invalid-argument', error.message);
    }
    logger.error('lookupUsersByContact failed', {error: String(error)});
    throw new HttpsError('internal', 'Lookup failed.');
  }
});

/**
 * Budget alerts: after a transaction is written, checks the owner's budgets and records and pushes
 * one alert per threshold and period (see budgetAlerts.ts). Off unless the Remote Config flag
 * `enable_budgets` is "true". A transaction without `amountMinor` is skipped; the money trigger
 * adds it and that second write comes through here again.
 */
export const budgetAlertsOnTransaction = onDocumentWritten(
  {
    document: 'users/{uid}/transactions/{transactionId}',
    secrets: [oneSignalApiKey],
  },
  async event => {
    const after = event.data?.after;
    if (!after || !after.exists) {
      return;
    }
    const data = after.data() as Fields;
    if (data.type !== 'expense' || typeof data.amountMinor !== 'number') {
      return;
    }
    if (!(await isFlagOn('enable_budgets'))) {
      return;
    }
    try {
      await evaluateBudgets(
        {
          db,
          fetchFn: fetch,
          apiKey: process.env.ONESIGNAL_API_KEY || undefined,
          appId: ONESIGNAL_APP_ID,
        },
        event.params.uid,
      );
    } catch (error) {
      logger.error('Budget evaluation failed', {
        uid: event.params.uid,
        error: String(error),
      });
    }
  },
);

/**
 * Emails every new "Contact Us" message to the owner through the Trigger Email extension (the
 * `mail` collection). Old app versions write the same document, so they are covered too. See
 * contactMail.ts.
 */
export const contactMessageToEmail = onDocumentCreated(
  'contact_messages/{messageId}',
  async event => {
    const snapshot = event.data;
    if (!snapshot) {
      return;
    }
    try {
      const result = await queueContactMail(
        db,
        snapshot.ref.path,
        snapshot.data() as Fields,
        event.id,
      );
      logger.info('Contact message handled', {result});
    } catch (error) {
      logger.error('Contact message email failed', {
        messageId: event.params.messageId,
        error: String(error),
      });
      throw error;
    }
  },
);

/**
 * "Savings goal reached": when a goal document goes from below its target to at or above it, records
 * one alert and sends one push (see goalReached.ts). Off unless the Remote Config flag
 * `enable_goal_reached` is "true".
 */
export const goalReachedOnGoal = onDocumentWritten(
  {
    document: 'users/{uid}/goals/{goalId}',
    secrets: [oneSignalApiKey],
  },
  async event => {
    const after = event.data?.after;
    if (!after || !after.exists) {
      return;
    }
    const before = event.data?.before;
    const afterData = after.data() as Fields;
    const beforeData = before?.exists ? (before.data() as Fields) : undefined;
    if (!crossedTarget(beforeData, afterData)) {
      return;
    }
    if (!(await isFlagOn('enable_goal_reached'))) {
      return;
    }
    try {
      await notifyGoalReached(
        {
          db,
          fetchFn: fetch,
          apiKey: process.env.ONESIGNAL_API_KEY || undefined,
          appId: ONESIGNAL_APP_ID,
        },
        event.params.uid,
        event.params.goalId,
        afterData,
        event.id,
      );
    } catch (error) {
      logger.error('Goal reached alert failed', {
        uid: event.params.uid,
        goalId: event.params.goalId,
        error: String(error),
      });
    }
  },
);

/**
 * Recurring transactions: every hour (so every time zone gets its own "today") creates the
 * transactions that are due, once each, and adjusts the owner's balance in the same Firestore
 * transaction (see recurringJob.ts). Off unless the Remote Config flag `enable_recurring` is
 * "true". Needs Cloud Scheduler and a collection-group index on recurring.nextDueDate to deploy.
 */
export const runRecurringTransactions = onSchedule(
  {schedule: 'every 1 hours', timeZone: 'UTC', secrets: [oneSignalApiKey]},
  async () => {
    if (!(await isFlagOn('enable_recurring'))) {
      return;
    }
    const result = await runRecurring({
      db,
      fetchFn: fetch,
      apiKey: process.env.ONESIGNAL_API_KEY || undefined,
      appId: ONESIGNAL_APP_ID,
    });
    logger.info('Recurring run finished', {
      rules: result.rules,
      created: result.created.length,
      skipped: result.skipped,
      failed: result.failed,
    });
  },
);

/**
 * Weekly summary push: every hour, for each user whose local time is Sunday 9 AM, sends the last
 * seven days' spending once (marker document `users/{uid}/weeklyAlerts/{weekEnd}`, see
 * weeklyJob.ts). Off unless the Remote Config flag `enable_weekly_summary` is "true".
 */
export const weeklySummary = onSchedule(
  {schedule: 'every 1 hours', timeZone: 'UTC', secrets: [oneSignalApiKey]},
  async () => {
    if (!(await isFlagOn('enable_weekly_summary'))) {
      return;
    }
    const result = await runWeekly({
      db,
      fetchFn: fetch,
      apiKey: process.env.ONESIGNAL_API_KEY || undefined,
      appId: ONESIGNAL_APP_ID,
    });
    logger.info('Weekly summary run finished', {
      users: result.users,
      created: result.created.length,
      failed: result.failed,
    });
  },
);

/**
 * Monthly summary push: on the 1st at 9 AM local time, last month's spending, once per user
 * (`users/{uid}/monthlyAlerts/{yyyy-mm}`). Off unless `enable_monthly_summary` is "true".
 */
export const monthlySummary = onSchedule(
  {schedule: 'every 1 hours', timeZone: 'UTC', secrets: [oneSignalApiKey]},
  async () => {
    if (!(await isFlagOn('enable_monthly_summary'))) {
      return;
    }
    const result = await runMonthly({
      db,
      fetchFn: fetch,
      apiKey: process.env.ONESIGNAL_API_KEY || undefined,
      appId: ONESIGNAL_APP_ID,
    });
    logger.info('Monthly summary run finished', {
      users: result.users,
      created: result.created.length,
      failed: result.failed,
    });
  },
);

/**
 * Settle-up reminders: Sunday 10 AM local time, to people who owe at least one whole unit across
 * groups and IOUs, at most once every 13 days (settleJob.ts). Off unless
 * `enable_settle_reminders` is "true".
 */
export const settlementReminders = onSchedule(
  {schedule: 'every 1 hours', timeZone: 'UTC', secrets: [oneSignalApiKey]},
  async () => {
    if (!(await isFlagOn('enable_settle_reminders'))) {
      return;
    }
    const result = await runSettleReminders({
      db,
      fetchFn: fetch,
      apiKey: process.env.ONESIGNAL_API_KEY || undefined,
      appId: ONESIGNAL_APP_ID,
    });
    logger.info('Settle reminders run finished', {
      reminded: result.reminded.length,
    });
  },
);

/**
 * Credit card bill reminders: three days before and on the due date, at 9 AM local, for a bill that
 * is not marked paid (cardDueJob.ts). Off unless `enable_card_due_reminders` is "true".
 */
export const cardDueReminders = onSchedule(
  {schedule: 'every 1 hours', timeZone: 'UTC', secrets: [oneSignalApiKey]},
  async () => {
    if (!(await isFlagOn('enable_card_due_reminders'))) {
      return;
    }
    const result = await runCardDue({
      db,
      fetchFn: fetch,
      apiKey: process.env.ONESIGNAL_API_KEY || undefined,
      appId: ONESIGNAL_APP_ID,
    });
    logger.info('Card due reminders run finished', {sent: result.sent.length});
  },
);

/**
 * Evening nudge: once a day per person at a local hour between 18 and 21 (funJob.ts). Off unless
 * `enable_fun_nudge` is "true" (not `enable_fun_notifications`, which the app's older client-side
 * notifications already use and may be on). There is no per-user opt-out yet.
 */
export const funNudge = onSchedule(
  {schedule: 'every 1 hours', timeZone: 'UTC', secrets: [oneSignalApiKey]},
  async () => {
    if (!(await isFlagOn('enable_fun_nudge'))) {
      return;
    }
    const result = await runFun({
      db,
      fetchFn: fetch,
      apiKey: process.env.ONESIGNAL_API_KEY || undefined,
      appId: ONESIGNAL_APP_ID,
    });
    logger.info('Fun nudge run finished', {sent: result.sent.length});
  },
);

/**
 * Savings goals: old installed apps still write the whole `savingsGoals` array on the user document.
 * This mirrors what changed in it into `users/{uid}/goals/{goalId}`, the documents the new app
 * reads (see goals.ts and goalsSync.ts). It only acts when the array itself changed, so the many
 * other writes to the user document (balance, profile) cost one comparison and nothing else.
 */
export const goalsFromUser = onDocumentWritten('users/{uid}', async event => {
  const after = event.data?.after;
  if (!after || !after.exists) {
    return;
  }
  const afterData = after.data() as Fields;
  const before = event.data?.before;
  const beforeGoals = before?.exists
    ? (before.data() as Fields).savingsGoals
    : undefined;
  if (!Array.isArray(afterData.savingsGoals) && !Array.isArray(beforeGoals)) {
    return;
  }
  try {
    await mirrorGoals(
      db,
      event.params.uid,
      beforeGoals,
      afterData.savingsGoals,
      afterData.currency,
    );
  } catch (error) {
    logger.error('Could not mirror savings goals', {
      uid: event.params.uid,
      error: String(error),
    });
  }
});
