import { randomUUID } from "node:crypto";

import { beforeAll, afterAll, describe, expect, it } from "vitest";

import { eq } from "drizzle-orm";

import { CryptoError } from "@/lib/crypto";
import { messages, threads } from "@/lib/db/schema";
import { createTestDatabase, type TestDatabase } from "../helpers/test-database";

import {
  appendAuditEntry,
  countAuditEntriesByAction,
  listAuditEntries,
} from "@/server/repositories/audit-log.repository";
import {
  claimOwnerProfile,
  completeOwnerSetup,
  getOwnerProfile,
  requireOwnerProfile,
  updateOwnerProfile,
} from "@/server/repositories/owner-profile.repository";
import {
  createSession,
  deleteDeadSessions,
  findActiveSessionByTokenHash,
  revokeAllSessions,
  revokeSession,
  touchSession,
} from "@/server/repositories/sessions.repository";
import {
  consumeAuthChallenge,
  createAuthChallenge,
  findUsableAuthChallenge,
  recordChallengeFailure,
} from "@/server/repositories/auth-challenges.repository";
import {
  consumeRecoveryCode,
  countUnusedRecoveryCodes,
  findUnusedRecoveryCode,
  replaceRecoveryCodes,
} from "@/server/repositories/recovery-codes.repository";
import {
  listMfaMethods,
  recordMfaStep,
  upsertMfaMethod,
  verifyMfaMethod,
} from "@/server/repositories/mfa-methods.repository";
import {
  createMailAccount,
  deleteMailAccount,
  getMailAccount,
  getMailAccountCredentials,
  listMailAccounts,
  setDefaultSender,
  updateMailAccount,
} from "@/server/repositories/mail-accounts.repository";
import {
  createSenderProvider,
  getSenderProviderCredentials,
  replaceSenderProviderCredentials,
} from "@/server/repositories/mail-sender-providers.repository";
import {
  deleteExpiredMessageBodies,
  getMessageBody,
  upsertMessageBody,
} from "@/server/repositories/message-bodies.repository";
import {
  cancelScheduledEmail,
  claimDueScheduledEmails,
  enqueueScheduledEmail,
  markScheduledEmailFailed,
  markScheduledEmailSent,
  reclaimExpiredLeases,
} from "@/server/repositories/scheduled-emails.repository";
import { createDraftWithFields } from "@/server/repositories/drafts.repository";
import {
  consumeRateLimit,
  deleteExpiredRateLimits,
  peekRateLimit,
  resetRateLimit,
} from "@/server/repositories/rate-limits.repository";
import {
  createLabel,
  deleteLabel,
  listLabels,
  updateLabel,
} from "@/server/repositories/labels.repository";
import {
  createRule,
  deleteRule,
  listRules,
  moveRule,
  setRuleEnabled,
  updateRule,
} from "@/server/repositories/rules.repository";
import {
  createAlias,
  deleteAlias,
  listAccountAliases,
  listAllAliases,
  setDefaultAlias,
  updateAlias,
} from "@/server/repositories/mail-account-aliases.repository";
import {
  claimSyncLease,
  completeSyncSuccess,
  getSyncStatus,
  listSyncStatuses,
  persistSyncBatch,
  recordSyncFailure,
  upsertSyncFolders,
  upsertSyncMessages,
} from "@/server/repositories/mail-sync.repository";
import type { SyncMessage } from "@/lib/mail/sync";
import {
  assignSignatureToAccount,
  createSignature,
  deleteSignature,
  listSignatures,
  setDefaultSignature,
  updateSignature,
} from "@/server/repositories/signatures.repository";
import {
  createTemplate,
  deleteTemplate,
  listTemplates,
  updateTemplate,
} from "@/server/repositories/templates.repository";

const HMAC = (seed: string): string => seed.repeat(64).slice(0, 64);

let database: TestDatabase;

beforeAll(async () => {
  database = await createTestDatabase();
});

afterAll(async () => {
  await database.close();
});

describe("owner profile repository", () => {
  it("claims the singleton and returns the same row on repeat attempts", async () => {
    const owner = await claimOwnerProfile({ email: "owner@example.com" }, database.db);
    expect(owner.email).toBe("owner@example.com");

    const again = await claimOwnerProfile({ email: "intruder@example.com" }, database.db);
    expect(again.id).toBe(owner.id);
    expect(again.email).toBe("owner@example.com");
  });

  it("completes setup and updates preferences", async () => {
    const owner = await requireOwnerProfile(database.db);
    const completed = await completeOwnerSetup(owner.id, database.db);
    expect(completed.setupCompletedAt).toBeInstanceOf(Date);

    const updated = await updateOwnerProfile(
      owner.id,
      {
        theme: "dark",
        timezone: "Europe/Berlin",
        locale: "de-DE",
        accent: "rose",
        density: "compact",
        startPage: "starred",
        remoteImagePolicy: "ask",
        conversationView: false,
        markReadDelaySeconds: 5,
        readingPanePosition: "bottom",
        replyBehavior: "reply_all",
        undoSendSeconds: 20,
        notifyInApp: false,
        notifyBrowserPush: true,
        quietHoursEnabled: true,
        quietHoursStart: "21:30",
        quietHoursEnd: "06:15",
        dripIntervalSeconds: 30,
        defaultDailySendCap: 250,
        lateSendThresholdMinutes: 15,
        maxBatchSize: 400,
        keybindings: { compose: "alt+c", archive: "shift+e" },
      },
      database.db,
    );
    expect(updated.theme).toBe("dark");
    expect(updated.timezone).toBe("Europe/Berlin");
    expect(updated.accent).toBe("rose");
    expect(updated.density).toBe("compact");
    expect(updated.startPage).toBe("starred");
    expect(updated.remoteImagePolicy).toBe("ask");
    expect(updated.conversationView).toBe(false);
    expect(updated.markReadDelaySeconds).toBe(5);
    expect(updated.readingPanePosition).toBe("bottom");
    expect(updated.replyBehavior).toBe("reply_all");
    expect(updated.undoSendSeconds).toBe(20);
    expect(updated.notifyInApp).toBe(false);
    expect(updated.notifyBrowserPush).toBe(true);
    expect(updated.quietHoursEnabled).toBe(true);
    expect(updated.quietHoursStart).toBe("21:30");
    expect(updated.quietHoursEnd).toBe("06:15");
    expect(updated.dripIntervalSeconds).toBe(30);
    expect(updated.defaultDailySendCap).toBe(250);
    expect(updated.lateSendThresholdMinutes).toBe(15);
    expect(updated.maxBatchSize).toBe(400);
    expect(updated.keybindings.compose).toBe("alt+c");
    expect(updated.keybindings.archive).toBe("shift+e");
    expect(updated.keybindings.reply).toBe("r");
  });

  it("rejects invalid owner settings", async () => {
    const owner = await requireOwnerProfile(database.db);
    await expect(
      updateOwnerProfile(owner.id, { theme: "neon" as "dark" }, database.db),
    ).rejects.toThrow();
  });

  it("returns null when no owner exists", async () => {
    const empty = await createTestDatabase();
    try {
      expect(await getOwnerProfile(empty.db)).toBeNull();
      await expect(requireOwnerProfile(empty.db)).rejects.toThrow(/not been created/);
    } finally {
      await empty.close();
    }
  });
});

describe("session repository", () => {
  const future = (minutes: number): Date => new Date(Date.now() + minutes * 60_000);

  it("creates a session and finds it while live", async () => {
    const tokenHash = "a".repeat(64);
    const session = await createSession(
      {
        tokenHash,
        idleExpiresAt: future(60),
        absoluteExpiresAt: future(120),
        ipHash: "b".repeat(32),
        userAgent: "vitest",
      },
      database.db,
    );

    const found = await findActiveSessionByTokenHash(tokenHash, new Date(), database.db);
    expect(found?.id).toBe(session.id);
  });

  it("does not return idle-expired, absolute-expired or revoked sessions", async () => {
    const idle = await createSession(
      {
        tokenHash: "c".repeat(64),
        idleExpiresAt: future(-1),
        absoluteExpiresAt: future(120),
      },
      database.db,
    );
    expect(await findActiveSessionByTokenHash(idle.tokenHash, new Date(), database.db)).toBeNull();

    const absolute = await createSession(
      {
        tokenHash: "d".repeat(64),
        idleExpiresAt: future(120),
        absoluteExpiresAt: future(-1),
      },
      database.db,
    );
    expect(
      await findActiveSessionByTokenHash(absolute.tokenHash, new Date(), database.db),
    ).toBeNull();

    const revoked = await createSession(
      {
        tokenHash: "e".repeat(64),
        idleExpiresAt: future(60),
        absoluteExpiresAt: future(120),
      },
      database.db,
    );
    await revokeSession(revoked.id, new Date(), database.db);
    expect(
      await findActiveSessionByTokenHash(revoked.tokenHash, new Date(), database.db),
    ).toBeNull();
  });

  it("slides the idle window on activity", async () => {
    const session = await createSession(
      {
        tokenHash: "f".repeat(64),
        idleExpiresAt: future(10),
        absoluteExpiresAt: future(120),
      },
      database.db,
    );

    const extended = future(90);
    await touchSession(session.id, extended, new Date(), database.db);
    const found = await findActiveSessionByTokenHash(session.tokenHash, new Date(), database.db);
    expect(found?.idleExpiresAt.getTime()).toBe(extended.getTime());
  });

  it("revokes every session and deletes dead rows", async () => {
    await revokeAllSessions(new Date(), database.db);
    const dead = await createSession(
      {
        tokenHash: "9".repeat(64),
        idleExpiresAt: future(-10),
        absoluteExpiresAt: future(-5),
      },
      database.db,
    );

    const deleted = await deleteDeadSessions(new Date(), database.db);
    expect(deleted).toBeGreaterThanOrEqual(1);

    const remaining = await findActiveSessionByTokenHash(dead.tokenHash, new Date(), database.db);
    expect(remaining).toBeNull();
  });
});

describe("auth challenge repository", () => {
  it("enforces expiry and the attempt budget", async () => {
    const challenge = await createAuthChallenge(
      { purpose: "login_mfa", codeHmac: HMAC("a1"), expiresAt: new Date(Date.now() + 60_000) },
      database.db,
    );

    expect(await findUsableAuthChallenge(challenge.id, new Date(), 2, database.db)).not.toBeNull();
    expect(await recordChallengeFailure(challenge.id, database.db)).toBe(1);
    expect(await recordChallengeFailure(challenge.id, database.db)).toBe(2);
    expect(await findUsableAuthChallenge(challenge.id, new Date(), 2, database.db)).toBeNull();
  });

  it("consumes a challenge exactly once", async () => {
    const challenge = await createAuthChallenge(
      { purpose: "step_up", expiresAt: new Date(Date.now() + 60_000) },
      database.db,
    );

    expect(await consumeAuthChallenge(challenge.id, new Date(), database.db)).toBe(true);
    expect(await consumeAuthChallenge(challenge.id, new Date(), database.db)).toBe(false);
  });

  it("rejects an expired challenge", async () => {
    const challenge = await createAuthChallenge(
      { purpose: "setup", expiresAt: new Date(Date.now() - 1000) },
      database.db,
    );
    expect(await findUsableAuthChallenge(challenge.id, new Date(), 5, database.db)).toBeNull();
  });
});

describe("recovery code repository", () => {
  it("stores hashes, replaces batches and consumes a code once", async () => {
    const owner = await requireOwnerProfile(database.db);

    const stored = await replaceRecoveryCodes(
      { ownerId: owner.id, codeHmacs: [HMAC("b1"), HMAC("b2"), HMAC("b3")] },
      database.db,
    );
    expect(stored).toBe(3);
    expect(await countUnusedRecoveryCodes(owner.id, database.db)).toBe(3);

    const found = await findUnusedRecoveryCode(HMAC("b2"), database.db);
    expect(found).not.toBeNull();
    expect(await consumeRecoveryCode(found?.id ?? "", new Date(), database.db)).toBe(true);
    expect(await consumeRecoveryCode(found?.id ?? "", new Date(), database.db)).toBe(false);
    expect(await countUnusedRecoveryCodes(owner.id, database.db)).toBe(2);

    await replaceRecoveryCodes({ ownerId: owner.id, codeHmacs: [HMAC("c1")] }, database.db);
    expect(await countUnusedRecoveryCodes(owner.id, database.db)).toBe(1);
    expect(await findUnusedRecoveryCode(HMAC("b1"), database.db)).toBeNull();
  });

  it("rejects non-digest values", async () => {
    const owner = await requireOwnerProfile(database.db);
    await expect(
      replaceRecoveryCodes({ ownerId: owner.id, codeHmacs: ["not-a-digest"] }, database.db),
    ).rejects.toThrow();
  });
});

describe("mfa method repository", () => {
  it("verifies a method, makes it preferred and records the last step", async () => {
    const owner = await requireOwnerProfile(database.db);

    const created = await upsertMfaMethod(
      { ownerId: owner.id, type: "totp", secretEncrypted: "first-ciphertext" },
      database.db,
    );
    expect(created.verifiedAt).toBeNull();

    const verified = await verifyMfaMethod(owner.id, "totp", new Date(), database.db);
    expect(verified.verifiedAt).toBeInstanceOf(Date);
    expect(verified.preferred).toBe(true);

    await recordMfaStep(owner.id, "totp", 64_000, database.db);
    const methods = await listMfaMethods(owner.id, database.db);
    expect(methods.find((method) => method.type === "totp")?.lastUsedStep).toBe(64_000);
  });

  it("replaces a secret and resets verification", async () => {
    const owner = await requireOwnerProfile(database.db);
    const updated = await upsertMfaMethod(
      { ownerId: owner.id, type: "totp", secretEncrypted: "second-ciphertext" },
      database.db,
    );
    expect(updated.secretEncrypted).toBe("second-ciphertext");
    expect(updated.verifiedAt).toBeNull();
    expect(updated.preferred).toBe(false);
  });
});

describe("mail account repository", () => {
  it("encrypts credentials and never exposes them in metadata", async () => {
    const account = await createMailAccount(
      {
        providerType: "imap",
        address: "mailbox@example.com",
        displayName: "Mailbox",
        credentials: { username: "mailbox@example.com", password: "super-secret" },
      },
      database.db,
    );

    expect(account.maskedCredentials).toBe("stored");
    expect(JSON.stringify(account)).not.toContain("super-secret");

    const secrets = await getMailAccountCredentials(account.id, database.db);
    expect(secrets.credentials).toEqual({
      username: "mailbox@example.com",
      password: "super-secret",
    });

    const [listed] = await listMailAccounts(database.db);
    expect(listed && JSON.stringify(listed)).not.toContain("super-secret");
  });

  it("fails to decrypt credentials moved to another row", async () => {
    const first = await createMailAccount(
      {
        providerType: "imap",
        address: "first@example.com",
        displayName: "First",
        credentials: { password: "first-secret" },
      },
      database.db,
    );
    const second = await createMailAccount(
      {
        providerType: "imap",
        address: "second@example.com",
        displayName: "Second",
        credentials: { password: "second-secret" },
      },
      database.db,
    );

    await database.pglite.query(
      "UPDATE mail_accounts SET credentials_encrypted = (SELECT credentials_encrypted FROM mail_accounts WHERE id = $1) WHERE id = $2",
      [first.id, second.id],
    );

    await expect(getMailAccountCredentials(second.id, database.db)).rejects.toBeInstanceOf(
      CryptoError,
    );
  });

  it("keeps exactly one default sender and deletes accounts", async () => {
    const first = await createMailAccount(
      {
        providerType: "gmail",
        address: "one@example.com",
        displayName: "One",
      },
      database.db,
    );
    const second = await createMailAccount(
      {
        providerType: "microsoft",
        address: "two@example.com",
        displayName: "Two",
      },
      database.db,
    );

    await setDefaultSender(second.id, database.db);
    const accounts = await listMailAccounts(database.db);
    expect(accounts.filter((account) => account.isDefaultSender)).toHaveLength(1);
    expect(accounts.find((account) => account.isDefaultSender)?.id).toBe(second.id);

    await deleteMailAccount(first.id, database.db);
    const remaining = await listMailAccounts(database.db);
    expect(remaining.find((account) => account.id === first.id)).toBeUndefined();
  });

  it("updates personalization without touching credentials", async () => {
    const account = await createMailAccount(
      {
        providerType: "imap",
        address: "edit@example.com",
        displayName: "Before",
        credentials: { password: "still-secret" },
      },
      database.db,
    );

    const updated = await updateMailAccount(
      account.id,
      {
        displayName: "After",
        iconColor: "#0ea5e9",
        replyTo: "replies@example.com",
        syncIntervalMinutes: 15,
      },
      database.db,
    );

    expect(updated?.displayName).toBe("After");
    expect(updated?.iconColor).toBe("#0ea5e9");
    expect(updated?.replyTo).toBe("replies@example.com");
    expect(updated?.syncIntervalMinutes).toBe(15);
    expect(JSON.stringify(updated)).not.toContain("still-secret");
    expect((await getMailAccountCredentials(account.id, database.db)).credentials).toEqual({
      password: "still-secret",
    });

    expect(await getMailAccount(account.id, database.db)).toMatchObject({
      id: account.id,
      displayName: "After",
    });
    expect(await getMailAccount("00000000-0000-0000-0000-000000000000", database.db)).toBeNull();
  });

  it("rejects hidden secret fields in metadata updates", async () => {
    const account = await createMailAccount(
      {
        providerType: "imap",
        address: "strict@example.com",
        displayName: "Strict",
      },
      database.db,
    );

    await expect(
      updateMailAccount(
        account.id,
        { displayName: "X", credentials: { password: "leak" } } as never,
        database.db,
      ),
    ).rejects.toThrow();
  });
});

describe("sender provider repository", () => {
  it("encrypts provider credentials and supports rotation", async () => {
    const provider = await createSenderProvider(
      {
        kind: "resend",
        fromAddress: "otp@example.com",
        credentials: { apiKey: "re_initial_key" },
      },
      database.db,
    );

    expect(JSON.stringify(provider)).not.toContain("re_initial_key");
    expect(await getSenderProviderCredentials(provider.id, database.db)).toEqual({
      apiKey: "re_initial_key",
    });

    await replaceSenderProviderCredentials(provider.id, { apiKey: "re_rotated_key" }, database.db);
    expect(await getSenderProviderCredentials(provider.id, database.db)).toEqual({
      apiKey: "re_rotated_key",
    });
  });
});

describe("message body repository", () => {
  async function seedMessage(): Promise<string> {
    const account = await createMailAccount(
      {
        providerType: "gmail",
        address: `${randomUUID()}@example.com`,
        displayName: "Bodies",
      },
      database.db,
    );
    const result = await database.pglite.query<{ id: string }>(
      "INSERT INTO messages (account_id, provider_message_id, from_address, received_at) VALUES ($1, $2, $3, now()) RETURNING id",
      [account.id, randomUUID(), "sender@example.com"],
    );
    const messageId = result.rows[0]?.id;
    if (!messageId) {
      throw new Error("Message seed failed");
    }
    return messageId;
  }

  it("round-trips encrypted bodies and honours the TTL", async () => {
    const messageId = await seedMessage();
    await upsertMessageBody(
      {
        messageId,
        bodyHtml: "<p>Hello</p>",
        bodyText: "Hello",
        ttlSeconds: 60,
      },
      database.db,
    );

    const cached = await getMessageBody(messageId, new Date(), database.db);
    expect(cached?.bodyHtml).toBe("<p>Hello</p>");
    expect(cached?.bodyText).toBe("Hello");

    const later = new Date(Date.now() + 61_000);
    expect(await getMessageBody(messageId, later, database.db)).toBeNull();

    const deleted = await deleteExpiredMessageBodies(later, database.db);
    expect(deleted).toBeGreaterThanOrEqual(1);
  });

  it("replaces a cached body in place", async () => {
    const messageId = await seedMessage();
    await upsertMessageBody({ messageId, bodyText: "first", ttlSeconds: 60 }, database.db);
    await upsertMessageBody({ messageId, bodyText: "second", ttlSeconds: 60 }, database.db);

    const cached = await getMessageBody(messageId, new Date(), database.db);
    expect(cached?.bodyText).toBe("second");
    expect(cached?.bodyHtml).toBeNull();
  });
});

describe("scheduled email repository", () => {
  async function seedAccount(): Promise<string> {
    const account = await createMailAccount(
      {
        providerType: "gmail",
        address: `${randomUUID()}@example.com`,
        displayName: "Queue",
      },
      database.db,
    );
    return account.id;
  }

  async function seedDraft(accountId: string): Promise<string> {
    const created = await createDraftWithFields(
      {
        accountId,
        kind: "new",
        to: [{ address: "someone@example.com", name: "Someone" }],
        cc: [],
        bcc: [],
        subject: "Scheduled",
        bodyHtml: "<p>Scheduled</p>",
        bodyText: "Scheduled",
        fromAliasId: null,
      },
      database.db,
    );
    if (!created.ok) throw new Error(`Draft seed failed: ${created.error}`);
    return created.draft.id;
  }

  function enqueue(accountId: string, draftId: string, offsetMs: number, key: string) {
    return enqueueScheduledEmail(
      {
        accountId,
        draftId,
        draftVersion: 1,
        draftPayload: { subject: "Scheduled", to: "someone@example.com" },
        sendAtUtc: new Date(Date.now() + offsetMs),
        timeZone: "Europe/Berlin",
        localSendTime: new Date(Date.now() + offsetMs),
        idempotencyKey: key,
      },
      database.db,
    );
  }

  it("is idempotent on the idempotency key", async () => {
    const accountId = await seedAccount();
    const draftId = await seedDraft(accountId);
    const first = await enqueue(accountId, draftId, 60_000, "idem-key-0001");
    const second = await enqueue(accountId, draftId, 60_000, "idem-key-0001");
    expect(second.id).toBe(first.id);
  });

  it("claims due rows with skip-locked semantics and marks them sent", async () => {
    const accountId = await seedAccount();
    const firstDraftId = await seedDraft(accountId);
    const secondDraftId = await seedDraft(accountId);
    const futureDraftId = await seedDraft(accountId);
    await enqueue(accountId, firstDraftId, -2000, "due-key-0001");
    await enqueue(accountId, secondDraftId, -1000, "due-key-0002");
    await enqueue(accountId, futureDraftId, 600_000, "future-key-0001");

    const claimed = await claimDueScheduledEmails(1, new Date(), 60, database.db);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.state).toBe("sending");
    expect(claimed[0]?.attempts).toBe(1);

    await markScheduledEmailSent(claimed[0]?.id ?? "", new Date(), database.db);
    const next = await claimDueScheduledEmails(10, new Date(), 60, database.db);
    expect(next).toHaveLength(1);
    expect(next[0]?.id).not.toBe(claimed[0]?.id);
  });

  it("backs off and then dead-letters after the attempt limit", async () => {
    const accountId = await seedAccount();
    const draftId = await seedDraft(accountId);
    const queued = await enqueue(accountId, draftId, -1000, "fail-key-0001");

    const [claimed] = await claimDueScheduledEmails(1, new Date(), 60, database.db);
    expect(claimed?.id).toBe(queued.id);

    const retry = await markScheduledEmailFailed(
      claimed?.id ?? "",
      "provider unavailable",
      1,
      new Date(),
      database.db,
    );
    expect(retry.state).toBe("failed");
    expect(retry.nextAttemptAt).toBeNull();
  });

  it("reclaims expired leases and cancels scheduled rows", async () => {
    const accountId = await seedAccount();
    const leasedDraftId = await seedDraft(accountId);
    const cancellableDraftId = await seedDraft(accountId);
    const leased = await enqueue(accountId, leasedDraftId, -1000, "lease-key-0001");
    await claimDueScheduledEmails(1, new Date(), -10, database.db);

    expect(await reclaimExpiredLeases(new Date(), database.db)).toBeGreaterThanOrEqual(1);

    const cancellable = await enqueue(accountId, cancellableDraftId, 600_000, "cancel-key-0001");
    expect(await cancelScheduledEmail(cancellable.id, database.db)).toBe(true);
    expect(await cancelScheduledEmail(cancellable.id, database.db)).toBe(false);
    expect(leased.id).not.toBe(cancellable.id);
  });
});

describe("rate limit repository", () => {
  it("allows up to the limit then blocks inside the window", async () => {
    const key = `login:${randomUUID()}`;
    const first = await consumeRateLimit(
      { key, limit: 2, windowSeconds: 60 },
      new Date(),
      database.db,
    );
    const second = await consumeRateLimit(
      { key, limit: 2, windowSeconds: 60 },
      new Date(),
      database.db,
    );
    const third = await consumeRateLimit(
      { key, limit: 2, windowSeconds: 60 },
      new Date(),
      database.db,
    );

    expect(first.allowed).toBe(true);
    expect(second.allowed).toBe(true);
    expect(third.allowed).toBe(false);
    expect(third.remaining).toBe(0);

    const peeked = await peekRateLimit(key, 2, new Date(), database.db);
    expect(peeked.allowed).toBe(false);
  });

  it("resets after the window and can be cleared explicitly", async () => {
    const key = `otp:${randomUUID()}`;
    await consumeRateLimit({ key, limit: 1, windowSeconds: 60 }, new Date(), database.db);

    const later = new Date(Date.now() + 61_000);
    const afterWindow = await consumeRateLimit(
      { key, limit: 1, windowSeconds: 60 },
      later,
      database.db,
    );
    expect(afterWindow.allowed).toBe(true);

    await resetRateLimit(key, database.db);
    const cleared = await peekRateLimit(key, 1, new Date(), database.db);
    expect(cleared.allowed).toBe(true);
    expect(cleared.remaining).toBe(1);

    const deleted = await deleteExpiredRateLimits(new Date(Date.now() + 600_000), database.db);
    expect(deleted).toBeGreaterThanOrEqual(0);
  });
});

describe("audit log repository", () => {
  it("appends entries and lists them newest first", async () => {
    await appendAuditEntry(
      {
        action: "auth.login_succeeded",
        actor: "owner@example.com",
        ipHash: "a".repeat(40),
        metadata: { method: "password" },
      },
      database.db,
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    await appendAuditEntry(
      {
        action: "account.created",
        actor: "owner@example.com",
        targetType: "mail_account",
        targetId: randomUUID(),
      },
      database.db,
    );

    const entries = await listAuditEntries(10, database.db);
    expect(entries.length).toBeGreaterThanOrEqual(2);
    expect(entries[0]?.action).toBe("account.created");
    expect(await countAuditEntriesByAction("auth.login_succeeded", database.db)).toBe(1);
  });

  it("rejects identifiers that are not lowercase action names", async () => {
    await expect(
      appendAuditEntry({ action: "Login Succeeded!", actor: "owner" }, database.db),
    ).rejects.toThrow();
  });
});

describe("label repository", () => {
  it("creates nested labels and rejects duplicate names case-insensitively", async () => {
    const parent = await createLabel({ name: "Projects", color: "#4f46e5" }, database.db);
    expect(parent.ok).toBe(true);
    if (!parent.ok) return;

    const child = await createLabel(
      { name: "Alpha project", color: "#059669", parentId: parent.label.id },
      database.db,
    );
    expect(child.ok).toBe(true);
    if (!child.ok) return;

    const duplicate = await createLabel({ name: "projects" }, database.db);
    expect(duplicate).toEqual({ ok: false, error: "duplicate" });

    const deep = await createLabel({ name: "Too deep", parentId: child.label.id }, database.db);
    expect(deep).toEqual({ ok: false, error: "invalid-parent" });

    const listed = await listLabels(database.db);
    expect(listed.map((label) => label.name)).toEqual(
      expect.arrayContaining(["Projects", "Alpha project"]),
    );
  });

  it("updates, rejects self-parenting and promotes children when deleted", async () => {
    const parent = await createLabel({ name: "Archive labels" }, database.db);
    expect(parent.ok).toBe(true);
    if (!parent.ok) return;
    const child = await createLabel({ name: "2026", parentId: parent.label.id }, database.db);
    expect(child.ok).toBe(true);
    if (!child.ok) return;

    const updated = await updateLabel(
      child.label.id,
      { name: "2026 archive", color: "#dc2626" },
      database.db,
    );
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.label.name).toBe("2026 archive");
    expect(updated.label.color).toBe("#dc2626");

    const selfParent = await updateLabel(
      parent.label.id,
      { name: "Archive labels", parentId: parent.label.id },
      database.db,
    );
    expect(selfParent).toEqual({ ok: false, error: "invalid-parent" });

    expect(await deleteLabel(parent.label.id, database.db)).toBe(true);
    const remaining = await listLabels(database.db);
    expect(remaining.find((label) => label.id === child.label.id)?.parentId).toBeNull();
  });
});

describe("rule repository", () => {
  it("creates rules and rejects label actions pointing at missing labels", async () => {
    const label = await createLabel({ name: "Rule receipts" }, database.db);
    expect(label.ok).toBe(true);
    if (!label.ok) return;

    const created = await createRule(
      {
        name: "File receipts",
        enabled: true,
        match: "any",
        stopProcessing: true,
        conditions: [
          { field: "subject", operator: "contains", value: "receipt" },
          { field: "has_attachment", operator: "is", value: true },
        ],
        actions: [{ type: "add_label", labelId: label.label.id }, { type: "mark_read" }],
      },
      database.db,
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.rule.match).toBe("any");
    expect(created.rule.stopProcessing).toBe(true);
    expect(created.rule.conditions).toHaveLength(2);
    expect(created.rule.actions).toHaveLength(2);

    const listed = await listRules(database.db);
    expect(listed.find((rule) => rule.id === created.rule.id)?.name).toBe("File receipts");

    const missing = await createRule(
      {
        name: "Broken label rule",
        enabled: true,
        match: "all",
        stopProcessing: false,
        conditions: [{ field: "from", operator: "contains", value: "bank" }],
        actions: [{ type: "move_to_label", labelId: randomUUID() }],
      },
      database.db,
    );
    expect(missing).toEqual({ ok: false, error: "missing-label" });
  });

  it("updates, toggles, reorders and deletes rules", async () => {
    const first = await createRule(
      {
        name: "First rule",
        enabled: true,
        match: "all",
        stopProcessing: false,
        conditions: [{ field: "from", operator: "contains", value: "alpha" }],
        actions: [{ type: "star" }],
      },
      database.db,
    );
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await createRule(
      {
        name: "Second rule",
        enabled: true,
        match: "all",
        stopProcessing: false,
        conditions: [{ field: "to", operator: "ends_with", value: "@example.com" }],
        actions: [{ type: "archive" }],
      },
      database.db,
    );
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    const updated = await updateRule(
      first.rule.id,
      {
        name: "First rule renamed",
        enabled: true,
        match: "all",
        stopProcessing: false,
        conditions: [{ field: "body", operator: "equals", value: "invoice" }],
        actions: [{ type: "mark_spam" }],
      },
      database.db,
    );
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.rule.name).toBe("First rule renamed");
    expect(updated.rule.actions).toEqual([{ type: "mark_spam" }]);

    expect(await setRuleEnabled(first.rule.id, false, database.db)).toBe(true);
    expect((await listRules(database.db)).find((rule) => rule.id === first.rule.id)?.enabled).toBe(
      false,
    );

    expect(await moveRule(second.rule.id, "up", database.db)).toBe(true);
    const ordered = await listRules(database.db);
    expect(ordered.findIndex((rule) => rule.id === second.rule.id)).toBeLessThan(
      ordered.findIndex((rule) => rule.id === first.rule.id),
    );

    expect(await deleteRule(first.rule.id, database.db)).toBe(true);
    expect(await deleteRule(first.rule.id, database.db)).toBe(false);
  });
});

describe("signature repository", () => {
  it("creates signatures, keeps one default and assigns them to accounts", async () => {
    const first = await createSignature(
      { name: "Work", bodyHtml: "<p>Kind regards</p>", isDefault: false },
      database.db,
    );
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    // The first signature becomes the default even when not requested.
    expect(first.signature.isDefault).toBe(true);

    const second = await createSignature(
      { name: "Personal", bodyHtml: "<p>Cheers</p>", isDefault: true },
      database.db,
    );
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.signature.isDefault).toBe(true);

    const afterSecond = await listSignatures(database.db);
    expect(afterSecond.find((item) => item.id === first.signature.id)?.isDefault).toBe(false);

    const duplicate = await createSignature(
      { name: "work", bodyHtml: "<p>Duplicate</p>", isDefault: false },
      database.db,
    );
    expect(duplicate).toEqual({ ok: false, error: "duplicate" });

    const updated = await updateSignature(
      first.signature.id,
      { name: "Work updated", bodyHtml: "<p>All the best</p>", isDefault: false },
      database.db,
    );
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.signature.name).toBe("Work updated");

    expect(await setDefaultSignature(first.signature.id, database.db)).toBe(true);
    expect(
      (await listSignatures(database.db)).find((item) => item.id === second.signature.id)
        ?.isDefault,
    ).toBe(false);

    const account = await createMailAccount(
      {
        providerType: "imap",
        address: "signatures@example.com",
        displayName: "Signatures",
        credentials: { username: "signatures@example.com", password: "super-secret" },
      },
      database.db,
    );
    expect(await assignSignatureToAccount(account.id, first.signature.id, database.db)).toBe(true);
    expect((await getMailAccount(account.id, database.db))?.signatureId).toBe(first.signature.id);
    expect(await assignSignatureToAccount(account.id, randomUUID(), database.db)).toBe(false);

    expect(await deleteSignature(first.signature.id, database.db)).toBe(true);
    const remaining = await listSignatures(database.db);
    expect(remaining.find((item) => item.id === second.signature.id)?.isDefault).toBe(true);
    expect(await deleteSignature(first.signature.id, database.db)).toBe(false);
  });
});

describe("template repository", () => {
  it("creates templates, extracts variables and rejects duplicate names", async () => {
    const created = await createTemplate(
      {
        name: "Welcome",
        subject: "Hello {{name}}",
        bodyHtml: "<p>Welcome {{name}}, from {{company}}.</p>",
        bodyText: null,
      },
      database.db,
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.template.variables).toEqual(["name", "company"]);

    const duplicate = await createTemplate(
      { name: "welcome", subject: null, bodyHtml: "<p>Again</p>", bodyText: null },
      database.db,
    );
    expect(duplicate).toEqual({ ok: false, error: "duplicate" });

    const updated = await updateTemplate(
      created.template.id,
      {
        name: "Welcome v2",
        subject: "Hi {{first_name}}",
        bodyHtml: "<p>Updated</p>",
        bodyText: "Plain {{first_name}}",
      },
      database.db,
    );
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.template.variables).toEqual(["first_name"]);
    expect(updated.template.subject).toBe("Hi {{first_name}}");

    const listed = await listTemplates(database.db);
    expect(listed.find((item) => item.id === created.template.id)?.name).toBe("Welcome v2");

    expect(await deleteTemplate(created.template.id, database.db)).toBe(true);
    expect(await deleteTemplate(created.template.id, database.db)).toBe(false);
  });
});

describe("mail account alias repository", () => {
  it("creates aliases, keeps one default and rejects duplicates", async () => {
    const account = await createMailAccount(
      {
        providerType: "imap",
        address: "aliases@example.com",
        displayName: "Aliases",
        credentials: { username: "aliases@example.com", password: "super-secret" },
      },
      database.db,
    );

    const first = await createAlias(
      account.id,
      { address: "first@example.com", displayName: "First", isDefault: false },
      database.db,
    );
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.alias.isDefault).toBe(true);

    const second = await createAlias(
      account.id,
      { address: "SECOND@example.com", displayName: null, isDefault: true },
      database.db,
    );
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.alias.address).toBe("second@example.com");
    expect(second.alias.isDefault).toBe(true);

    const duplicate = await createAlias(
      account.id,
      { address: "First@Example.com", displayName: null, isDefault: false },
      database.db,
    );
    expect(duplicate).toEqual({ ok: false, error: "duplicate" });

    const aliases = await listAccountAliases(account.id, database.db);
    expect(aliases).toHaveLength(2);
    expect(aliases.find((alias) => alias.id === first.alias.id)?.isDefault).toBe(false);
    expect((await listAllAliases(database.db)).length).toBeGreaterThanOrEqual(2);

    const updated = await updateAlias(
      first.alias.id,
      { address: "primary@example.com", displayName: "Primary", isDefault: true },
      database.db,
    );
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.alias.address).toBe("primary@example.com");
    expect(
      (await listAccountAliases(account.id, database.db)).find(
        (alias) => alias.id === second.alias.id,
      )?.isDefault,
    ).toBe(false);

    expect(await setDefaultAlias(second.alias.id, database.db)).toBe(true);
    expect(await deleteAlias(second.alias.id, database.db)).toBe(true);
    expect(
      (await listAccountAliases(account.id, database.db)).find(
        (alias) => alias.id === first.alias.id,
      )?.isDefault,
    ).toBe(true);
    expect(await deleteAlias(second.alias.id, database.db)).toBe(false);
  });

  it("rejects aliases for missing accounts", async () => {
    const missing = await createAlias(
      randomUUID(),
      { address: "ghost@example.com", displayName: null, isDefault: false },
      database.db,
    );
    expect(missing).toEqual({ ok: false, error: "account-not-found" });
  });
});

describe("mail sync repository", () => {
  it("claims one lease at a time and records success or backoff", async () => {
    const account = await createMailAccount(
      {
        providerType: "imap",
        address: "sync@example.com",
        displayName: "Sync",
        credentials: { username: "sync@example.com", password: "super-secret" },
      },
      database.db,
    );
    const now = new Date("2026-02-01T10:00:00Z");

    expect(await claimSyncLease(account.id, 60_000, now, database.db)).toBe(true);
    expect(await claimSyncLease(account.id, 60_000, now, database.db)).toBe(false);

    await completeSyncSuccess(
      account.id,
      { cursor: { highestUid: 12 }, result: { messages: 3 }, now },
      database.db,
    );
    let status = await getSyncStatus(account.id, database.db);
    expect(status?.cursor).toEqual({ highestUid: 12 });
    expect(status?.lastError).toBeNull();
    expect(status?.lastSuccessAt?.toISOString()).toBe(now.toISOString());

    expect(await claimSyncLease(account.id, 60_000, new Date(now.getTime() + 1), database.db)).toBe(
      true,
    );
    await recordSyncFailure(account.id, "first failure", now, database.db);
    status = await getSyncStatus(account.id, database.db);
    expect(status?.lastError).toBe("first failure");
    expect(status?.consecutiveFailures).toBe(1);
    expect(status?.leaseExpiresAt).toBeNull();
    expect(status?.nextAttemptAt?.getTime()).toBe(now.getTime() + 5 * 60_000);

    await recordSyncFailure(account.id, "second failure", now, database.db);
    status = await getSyncStatus(account.id, database.db);
    expect(status?.consecutiveFailures).toBe(2);
    expect(status?.nextAttemptAt?.getTime()).toBe(now.getTime() + 10 * 60_000);

    const statuses = await listSyncStatuses([account.id], database.db);
    expect(statuses.get(account.id)?.lastError).toBe("second failure");
  });

  it("upserts folders and messages idempotently with thread aggregates", async () => {
    const account = await createMailAccount(
      {
        providerType: "imap",
        address: "sync-messages@example.com",
        displayName: "Sync messages",
        credentials: { username: "sync-messages@example.com", password: "super-secret" },
      },
      database.db,
    );

    const folders = await upsertSyncFolders(
      account.id,
      [
        {
          providerId: "INBOX",
          name: "Inbox",
          kind: "inbox",
          parentProviderId: null,
          unreadCount: 2,
          totalCount: 10,
        },
        {
          providerId: "Projects",
          name: "Projects",
          kind: "custom",
          parentProviderId: "INBOX",
          unreadCount: 0,
          totalCount: 2,
        },
      ],
      database.db,
    );
    expect(folders.size).toBe(2);

    const base: Omit<SyncMessage, "providerMessageId" | "isRead" | "isStarred"> = {
      folderProviderId: "INBOX",
      messageIdHeader: "<root@example.com>",
      inReplyTo: null,
      references: [],
      from: { address: "sender@example.com", name: "Sender" },
      to: [{ address: "owner@example.com", name: null }],
      cc: [],
      subject: "Hello",
      snippet: "Hello there",
      receivedAt: new Date("2026-02-01T09:00:00Z"),
      sizeBytes: 1200,
      isFlagged: false,
      isDraft: false,
      hasAttachments: false,
    };

    const firstMessages: SyncMessage[] = [
      {
        ...base,
        providerMessageId: "1",
        isRead: false,
        isStarred: true,
        receivedAt: new Date("2026-02-01T09:00:00Z"),
      },
      {
        ...base,
        providerMessageId: "2",
        messageIdHeader: "<reply@example.com>",
        inReplyTo: "<root@example.com>",
        isRead: true,
        isStarred: false,
        receivedAt: new Date("2026-02-01T10:00:00Z"),
      },
    ];

    expect(await upsertSyncMessages(account.id, firstMessages, folders, database.db)).toBe(2);
    expect(await upsertSyncMessages(account.id, firstMessages, folders, database.db)).toBe(2);

    const rows = await database.db
      .select()
      .from(messages)
      .where(eq(messages.accountId, account.id));
    expect(rows).toHaveLength(2);
    const threadRows = await database.db
      .select()
      .from(threads)
      .where(eq(threads.accountId, account.id));
    expect(threadRows).toHaveLength(1);
    expect(threadRows[0]?.messageCount).toBe(2);
    expect(threadRows[0]?.isRead).toBe(false);
    expect(threadRows[0]?.isStarred).toBe(true);
    expect(threadRows[0]?.lastMessageAt.toISOString()).toBe("2026-02-01T10:00:00.000Z");
  });

  it("tombstones provider removals and drops threads that become empty", async () => {
    const account = await createMailAccount(
      {
        providerType: "imap",
        address: "sync-removals@example.com",
        displayName: "Sync removals",
        credentials: { username: "sync-removals@example.com", password: "super-secret" },
      },
      database.db,
    );
    const folders = await upsertSyncFolders(
      account.id,
      [
        {
          providerId: "INBOX",
          name: "Inbox",
          kind: "inbox",
          parentProviderId: null,
          unreadCount: 3,
          totalCount: 3,
        },
      ],
      database.db,
    );

    const base: Omit<SyncMessage, "providerMessageId" | "messageIdHeader"> = {
      folderProviderId: "INBOX",
      inReplyTo: null,
      references: [],
      from: { address: "sender@example.com", name: "Sender" },
      to: [{ address: "owner@example.com", name: null }],
      cc: [],
      subject: "Removal",
      snippet: "Removal",
      receivedAt: new Date("2026-02-01T09:00:00Z"),
      sizeBytes: 1000,
      isRead: true,
      isStarred: false,
      isFlagged: false,
      isDraft: false,
      hasAttachments: false,
    };
    const parent: SyncMessage = {
      ...base,
      providerMessageId: "d1",
      messageIdHeader: "<parent@example.com>",
      isRead: false,
    };
    const reply: SyncMessage = {
      ...base,
      providerMessageId: "d2",
      messageIdHeader: "<reply@example.com>",
      inReplyTo: "<parent@example.com>",
      receivedAt: new Date("2026-02-01T10:00:00Z"),
    };
    const other: SyncMessage = {
      ...base,
      providerMessageId: "d3",
      messageIdHeader: "<other@example.com>",
    };

    const first = await persistSyncBatch(
      account.id,
      { messages: [parent, reply, other], removedMessageIds: [] },
      folders,
      database.db,
    );
    expect(first).toEqual({ written: 3, removed: 0 });

    // d1 leaves the thread with one message; d3 was the only message in its
    // thread. d2 appears in both lists, so the upsert wins and it stays.
    const second = await persistSyncBatch(
      account.id,
      { messages: [reply], removedMessageIds: ["d1", "d2", "d3"] },
      folders,
      database.db,
    );
    expect(second).toEqual({ written: 1, removed: 2 });

    const rows = await database.db
      .select()
      .from(messages)
      .where(eq(messages.accountId, account.id));
    expect(rows.map((row) => row.providerMessageId)).toEqual(["d2"]);

    const threadRows = await database.db
      .select()
      .from(threads)
      .where(eq(threads.accountId, account.id));
    expect(threadRows).toHaveLength(1);
    expect(threadRows[0]?.providerThreadId).toBe("<parent@example.com>");
    expect(threadRows[0]?.messageCount).toBe(1);
    expect(threadRows[0]?.isRead).toBe(true);
    expect(threadRows[0]?.isStarred).toBe(false);
    expect(threadRows[0]?.lastMessageAt.toISOString()).toBe("2026-02-01T10:00:00.000Z");
  });

  it("clears a folder whose provider identity changed before upserting", async () => {
    const account = await createMailAccount(
      {
        providerType: "imap",
        address: "sync-reset@example.com",
        displayName: "Sync reset",
        credentials: { username: "sync-reset@example.com", password: "super-secret" },
      },
      database.db,
    );
    const folders = await upsertSyncFolders(
      account.id,
      [
        {
          providerId: "INBOX",
          name: "Inbox",
          kind: "inbox",
          parentProviderId: null,
          unreadCount: 1,
          totalCount: 1,
        },
        {
          providerId: "Projects",
          name: "Projects",
          kind: "custom",
          parentProviderId: "INBOX",
          unreadCount: 1,
          totalCount: 1,
        },
      ],
      database.db,
    );

    const base: Omit<SyncMessage, "providerMessageId" | "messageIdHeader" | "folderProviderId"> = {
      inReplyTo: null,
      references: [],
      from: { address: "sender@example.com", name: "Sender" },
      to: [{ address: "owner@example.com", name: null }],
      cc: [],
      subject: "Reset",
      snippet: "Reset",
      receivedAt: new Date("2026-02-01T09:00:00Z"),
      sizeBytes: 1000,
      isRead: true,
      isStarred: false,
      isFlagged: false,
      isDraft: false,
      hasAttachments: false,
    };

    await persistSyncBatch(
      account.id,
      {
        messages: [
          {
            ...base,
            providerMessageId: "i1",
            messageIdHeader: "<i1@example.com>",
            folderProviderId: "INBOX",
          },
          {
            ...base,
            providerMessageId: "p1",
            messageIdHeader: "<p1@example.com>",
            folderProviderId: "Projects",
          },
        ],
        removedMessageIds: [],
      },
      folders,
      database.db,
    );

    const result = await persistSyncBatch(
      account.id,
      {
        messages: [
          {
            ...base,
            providerMessageId: "i2",
            messageIdHeader: "<i2@example.com>",
            folderProviderId: "INBOX",
          },
        ],
        removedMessageIds: [],
        resetFolderProviderIds: ["INBOX"],
      },
      folders,
      database.db,
    );

    expect(result).toEqual({ written: 1, removed: 1 });
    const rows = await database.db
      .select()
      .from(messages)
      .where(eq(messages.accountId, account.id));
    expect(rows.map((row) => row.providerMessageId).sort()).toEqual(["i2", "p1"]);
  });
});
