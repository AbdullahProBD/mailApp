import { expect, test, type Page } from "@playwright/test";
import { createCipheriv, randomBytes, randomUUID } from "node:crypto";
import { Secret, TOTP } from "otpauth";
import postgres from "postgres";

import { SEND_MIN_INTERVAL_SECONDS_DEFAULT } from "../../src/lib/mail/send-quota";

/**
 * Whole-screen snapshots against the production build.
 *
 * Storybook proves components; this proves the assembled screens. The suite
 * runs its own PGlite database and HTTPS server, completes owner setup once and
 * then captures the stable surfaces. Anything that embeds a live timestamp is
 * masked instead of being frozen in the baseline.
 */
const OWNER_EMAIL = "owner@example.com";
const SETUP_TOKEN = "app-visual-only-not-a-production-secret-000";
const PASSWORD = "Xk7#pQ2m9Lw4Tz8vR3";
/** A definitive send failure refunds its quota slot but keeps the pacing timestamp. */
const SEND_PACING_WAIT_MS = SEND_MIN_INTERVAL_SECONDS_DEFAULT * 1_000 + 500;

let totpSecret = "";
let lastTotpStep = -1;

function currentTotpStep(): number {
  return Math.floor(Date.now() / 30_000);
}

async function freshTotp(): Promise<string> {
  if (currentTotpStep() <= lastTotpStep) {
    const remaining = 30_000 - (Date.now() % 30_000);
    await new Promise((resolve) => setTimeout(resolve, remaining + 500));
  }
  lastTotpStep = currentTotpStep();
  return new TOTP({
    issuer: "Mail",
    label: OWNER_EMAIL,
    algorithm: "SHA1",
    digits: 6,
    period: 30,
    secret: Secret.fromBase32(totpSecret),
  }).generate();
}

async function maskLiveTimestamps(page: Page): Promise<ReturnType<Page["locator"]>[]> {
  const live = page.locator("p", { hasText: "Last active" });
  return (await live.count()) > 0 ? [live] : [];
}

/**
 * The seeded account has no provider credentials, so a cached body is the only
 * way the edit-as-new flow can prove it copies real content. This mirrors the
 * AES-GCM envelope from src/lib/crypto/aead.ts with the e2e encryption key.
 */
function encryptCachedBody(plaintext: string, rowId: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.alloc(32, 1), iv, { authTagLength: 16 });
  cipher.setAAD(Buffer.from(JSON.stringify(["mailapp", 1, "message_bodies", rowId]), "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return [
    "aesgcm",
    "v1",
    iv.toString("base64url"),
    Buffer.concat([ciphertext, cipher.getAuthTag()]).toString("base64url"),
  ].join(".");
}

test.describe.configure({ mode: "serial" });

test("owner setup and authenticated screens", async ({ page }) => {
  await page.goto("/setup");
  await expect(page.getByRole("heading", { name: "Set up your owner account" })).toBeVisible();
  await expect(page).toHaveScreenshot("setup-owner.png", { fullPage: true });
  await page.getByLabel("Owner email").fill(OWNER_EMAIL);
  await page.getByLabel("Setup token").fill(SETUP_TOKEN);
  await page.getByRole("button", { name: "Continue" }).click();

  await expect(page.getByLabel("Create a strong password")).toBeVisible();
  await expect(page).toHaveScreenshot("setup-password.png", { fullPage: true });
  await page.getByLabel("Create a strong password").fill(PASSWORD);
  await page.getByRole("button", { name: "Save password" }).click();

  await page.getByRole("button", { name: /Authenticator app/ }).click();
  await expect(page.getByRole("img", { name: "Authenticator setup QR code" })).toBeVisible();
  // The QR code and manual key are generated per install; only the surrounding
  // screen is stable enough to snapshot.
  totpSecret = (await page.locator("code").first().innerText()).replace(/\s+/g, "");
  await expect(page).toHaveScreenshot("setup-authenticator.png", {
    fullPage: true,
    mask: [
      page.getByRole("img", { name: "Authenticator setup QR code" }),
      page.locator("code").first(),
    ],
  });

  await page.locator("#setup-totp-code").fill(await freshTotp());
  await page.getByRole("button", { name: "Verify authenticator" }).click();

  await expect(page.getByRole("list", { name: "Recovery codes" })).toBeVisible();
  // The ten codes are random secrets; mask the list, keep the instruction.
  await expect(page).toHaveScreenshot("setup-recovery-codes.png", {
    fullPage: true,
    mask: [page.getByRole("list", { name: "Recovery codes" })],
  });
  await page.getByRole("checkbox").check();
  await page.getByRole("button", { name: "Finish secure setup" }).click();

  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("heading", { name: "Your inbox" })).toBeVisible();
  await expect(page).toHaveScreenshot("inbox-empty.png", { fullPage: true });

  await page.getByRole("link", { name: "Security" }).click();
  await expect(page.getByRole("heading", { name: "Security", exact: true })).toBeVisible();
  await expect(page).toHaveScreenshot("settings-security.png", {
    fullPage: true,
    mask: await maskLiveTimestamps(page),
  });

  await page.getByRole("link", { name: "Accounts" }).click();
  await expect(page.getByRole("heading", { name: "Mail accounts", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: /Verify it/ })).toBeVisible();
  await expect(page).toHaveScreenshot("settings-accounts.png", { fullPage: true });

  await page.getByRole("link", { name: "Signatures" }).click();
  await expect(
    page.getByRole("heading", { name: "Signatures", exact: true, level: 1 }),
  ).toBeVisible();
  await expect(page.getByText("No signatures yet.")).toBeVisible();
  await page.getByRole("button", { name: "New signature" }).click();
  await page.getByLabel("Name").fill("Regards");
  await page.getByRole("textbox", { name: "Signature body" }).fill("Kind regards, Owner");
  await page.getByRole("button", { name: "Save signature" }).click();
  await expect(page.getByRole("status")).toContainText("Signature created.");
  await expect(page.getByRole("listitem").getByText("Regards", { exact: true })).toBeVisible();
  await expect(page).toHaveScreenshot("settings-signatures.png", { fullPage: true });
  await page.getByRole("button", { name: "Delete Regards" }).click();
  await page.getByRole("button", { name: "Delete signature" }).click();
  await expect(page.getByText("No signatures yet.")).toBeVisible();

  await page.getByRole("link", { name: "Templates" }).click();
  await expect(
    page.getByRole("heading", { name: "Templates", exact: true, level: 1 }),
  ).toBeVisible();
  await expect(page.getByText("No templates yet.")).toBeVisible();
  await page.getByRole("button", { name: "New template" }).click();
  await page.getByLabel("Name").fill("Welcome");
  await page.getByLabel("Subject").fill("Hello {{name}}");
  await page.getByRole("textbox", { name: "Template body" }).fill("Welcome {{name}}.");
  await page.getByRole("button", { name: "Save template" }).click();
  await expect(page.getByRole("status")).toContainText("Template created.");
  await expect(page.getByRole("listitem").getByText("Welcome", { exact: true })).toBeVisible();
  await expect(page.getByRole("listitem").getByText("{{name}}", { exact: true })).toBeVisible();
  await expect(page).toHaveScreenshot("settings-templates.png", { fullPage: true });
  await page.getByRole("button", { name: "Delete Welcome" }).click();
  await page.getByRole("button", { name: "Delete template" }).click();
  await expect(page.getByText("No templates yet.")).toBeVisible();

  await page.getByRole("link", { name: "Time & formats" }).click();
  await expect(page.getByRole("heading", { name: "Time & formats" })).toBeVisible();
  await expect(page.getByRole("radio", { name: /24-hour/ })).toBeChecked();
  await expect(page).toHaveScreenshot("settings-formats.png", {
    fullPage: true,
    // The preview intentionally shows the current instant.
    mask: [page.getByText(/^Preview:/)],
  });

  await page.getByRole("link", { name: "General" }).click();
  await expect(page.getByRole("heading", { name: "General", exact: true, level: 1 })).toBeVisible();
  await expect(page).toHaveScreenshot("settings-general.png", { fullPage: true });

  await page.getByRole("link", { name: "Reading" }).click();
  await expect(page.getByRole("heading", { name: "Reading", exact: true, level: 1 })).toBeVisible();
  await expect(page).toHaveScreenshot("settings-reading.png", { fullPage: true });

  await page.getByRole("link", { name: "Composing" }).click();
  await expect(
    page.getByRole("heading", { name: "Composing", exact: true, level: 1 }),
  ).toBeVisible();
  await expect(page).toHaveScreenshot("settings-composing.png", { fullPage: true });

  await page.getByRole("link", { name: "Notifications" }).click();
  await expect(
    page.getByRole("heading", { name: "Notifications", exact: true, level: 1 }),
  ).toBeVisible();
  await expect(page).toHaveScreenshot("settings-notifications.png", { fullPage: true });

  await page.getByRole("link", { name: "Scheduling" }).click();
  await expect(
    page.getByRole("heading", { name: "Scheduling", exact: true, level: 1 }),
  ).toBeVisible();
  await expect(page.getByText(/Takes effect immediately/)).toBeVisible();
  await expect(page).toHaveScreenshot("settings-scheduling.png", { fullPage: true });

  await page.getByRole("link", { name: "Labels & folders" }).click();
  await expect(
    page.getByRole("heading", { name: "Labels & folders", exact: true, level: 1 }),
  ).toBeVisible();
  await expect(page.getByText("No labels yet.")).toBeVisible();
  await page.getByRole("button", { name: "New label" }).click();
  await page.getByLabel("Name").fill("Receipts");
  await page.getByRole("button", { name: "Save label" }).click();
  await expect(page.getByRole("status")).toContainText("Label created.");
  await expect(page.getByRole("listitem").getByText("Receipts", { exact: true })).toBeVisible();
  await expect(page).toHaveScreenshot("settings-labels.png", { fullPage: true });
  await page.getByRole("button", { name: "Delete Receipts" }).click();
  await page.getByRole("button", { name: "Delete label" }).click();
  await expect(page.getByText("No labels yet.")).toBeVisible();

  await page.getByRole("link", { name: "Rules & filters" }).click();
  await expect(
    page.getByRole("heading", { name: "Rules & filters", exact: true, level: 1 }),
  ).toBeVisible();
  await expect(page.getByText("No rules yet.")).toBeVisible();
  await page.getByRole("button", { name: "New rule" }).click();
  await page.getByLabel("Rule name").fill("Newsletters");
  await page.getByLabel("Condition value").fill("newsletter");
  await page.getByRole("button", { name: "Save rule" }).click();
  await expect(page.getByRole("status")).toContainText("Rule created.");
  await expect(page.getByRole("listitem").getByText("Newsletters", { exact: true })).toBeVisible();
  await expect(page).toHaveScreenshot("settings-rules.png", { fullPage: true });
  await page.getByRole("switch", { name: "Pause Newsletters" }).click();
  await expect(page.getByRole("status")).toContainText("Rule paused.");
  await page.getByRole("button", { name: "Delete Newsletters" }).click();
  await page.getByRole("button", { name: "Delete rule" }).click();
  await expect(page.getByText("No rules yet.")).toBeVisible();

  await page.getByRole("link", { name: "Keyboard shortcuts" }).click();
  await expect(
    page.getByRole("heading", { name: "Keyboard shortcuts", exact: true, level: 1 }),
  ).toBeVisible();
  const composeRow = page.getByRole("listitem").filter({ hasText: "Compose message" });
  await composeRow.getByRole("button", { name: "Change" }).click();
  await page.keyboard.press("Control+Alt+c");
  await expect(composeRow.getByText("Ctrl+Alt+C")).toBeVisible();
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByRole("status")).toContainText("Keyboard shortcuts saved.");
  await expect(page).toHaveScreenshot("settings-shortcuts.png", { fullPage: true });
  await page.getByRole("button", { name: "Reset all to defaults" }).click();
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByRole("status")).toContainText("Keyboard shortcuts saved.");

  await page.getByRole("link", { name: "Data & privacy" }).click();
  await expect(
    page.getByRole("heading", { name: "Data & privacy", exact: true, level: 1 }),
  ).toBeVisible();
  await expect(page.getByRole("link", { name: "Download JSON export" })).toBeVisible();
  await expect(page.getByText("Merge a MailApp export into this installation.")).toBeVisible();
  await expect(page).toHaveScreenshot("settings-data.png", { fullPage: true });
  await page.getByRole("button", { name: "Delete all data…" }).click();
  await expect(page.getByRole("heading", { name: "Delete all mail data?" })).toBeVisible();
  await page.getByLabel("Owner email").fill(OWNER_EMAIL);
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("heading", { name: "Delete all mail data?" })).toBeHidden();

  await page.getByRole("link", { name: "About" }).click();
  await expect(page.getByRole("heading", { name: "About", exact: true, level: 1 })).toBeVisible();
  await expect(page.getByText("A private, self-hosted mailbox")).toBeVisible();
  await expect(page).toHaveScreenshot("settings-about.png", { fullPage: true });

  // The composer needs a sender. Seed one directly (no provider credentials)
  // after the account settings screenshots so their empty state stays stable.
  const sql = postgres(process.env.DATABASE_URL ?? "postgresql://e2e:e2e@127.0.0.1:5434/mailapp", {
    prepare: false,
    max: 1,
  });
  await sql`
    INSERT INTO mail_accounts
      (provider_type, address, display_name, icon_color, status, is_default_sender, sync_interval_minutes)
    VALUES
      ('imap', 'composer@example.com', 'Composer Test', '#2563eb', 'active', true, 5)
    ON CONFLICT (address) DO NOTHING
  `;
  await sql.end({ timeout: 5 });

  await page.getByRole("link", { name: "Inbox" }).click();
  await expect(page.getByRole("heading", { name: "Your inbox" })).toBeVisible();
  await page.getByRole("button", { name: "Compose", exact: true }).click();
  await page.getByLabel("To", { exact: true }).fill("ada@example.com");
  await page.getByLabel("To", { exact: true }).press("Enter");
  await page.getByRole("textbox", { name: "Subject", exact: true }).fill("A saved draft");
  await page.getByRole("textbox", { name: "Message body" }).click();
  await page.keyboard.type("This draft autosaves in the composer.");
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();

  // Attachments upload immediately; the composer shows a removable chip and the
  // files survive a cold reload with the draft.
  const attachInput = page.getByLabel("Choose files to attach");
  const attachmentList = page.getByRole("list", { name: "Attachments" });
  await attachInput.setInputFiles({
    name: "note.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("attachment fixture"),
  });
  await expect(attachmentList).toContainText("note.txt");
  await expect(page.getByRole("button", { name: "Remove note.txt" })).toBeVisible();
  await page.getByRole("button", { name: "Remove note.txt" }).click();
  await expect(attachmentList).toBeHidden();
  await attachInput.setInputFiles({
    name: "again.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("second attachment"),
  });
  await expect(attachmentList).toContainText("again.txt");
  await expect(page).toHaveScreenshot("composer-draft.png");
  await page.getByRole("button", { name: "Minimise composer" }).click();
  await page.getByRole("button", { name: "Drafts", exact: true }).click();
  await expect(page.getByText("Drafts on this device")).toBeVisible();
  await expect(page.getByRole("button", { name: /To ada@example.com/ })).toBeVisible();
  await page.addStyleTag({ content: "[data-draft-time] { color: transparent; }" });
  await expect(page).toHaveScreenshot("drafts-local.png", { fullPage: true });
  // A cold reload must restore the draft from the server, not just memory.
  await page.reload();
  await page.getByRole("button", { name: "Drafts", exact: true }).click();
  await expect(page.getByRole("button", { name: /To ada@example.com/ })).toBeVisible();
  await page.getByRole("button", { name: /To ada@example.com/ }).click();
  await expect(page.getByRole("dialog", { name: /A saved draft/ })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Message body" })).toContainText(
    "This draft autosaves in the composer.",
  );
  await expect(page.getByRole("list", { name: "Attachments" })).toContainText("again.txt");

  // Files can also be dropped anywhere on the composer. Playwright dispatches a
  // real DataTransfer, so this exercises the same upload route as the input.
  const composer = page.getByRole("dialog", { name: /A saved draft/ });
  const dropOverlay = page.getByText("Drop files to attach", { exact: true });
  const dropTransfer = await page.evaluateHandle(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["drop fixture"], "dropped.txt", { type: "text/plain" }));
    return transfer;
  });
  await composer.dispatchEvent("dragenter", { dataTransfer: dropTransfer });
  await expect(dropOverlay).toBeVisible();
  // Crossing a child element must not flicker: the parent enter counter stays
  // above zero after the child's matching leave.
  await page.getByRole("textbox", { name: "Message body" }).dispatchEvent("dragenter", {
    dataTransfer: dropTransfer,
  });
  await page.getByRole("textbox", { name: "Message body" }).dispatchEvent("dragleave", {
    dataTransfer: dropTransfer,
  });
  await expect(dropOverlay).toBeVisible();
  await composer.dispatchEvent("dragover", { dataTransfer: dropTransfer });
  await composer.dispatchEvent("drop", { dataTransfer: dropTransfer });
  await dropTransfer.dispose();
  await expect(dropOverlay).toBeHidden();
  await expect(page.getByRole("list", { name: "Attachments" })).toContainText("dropped.txt");
  await page.getByRole("button", { name: "Remove dropped.txt" }).click();
  await expect(page.getByRole("button", { name: "Remove dropped.txt" })).toBeHidden();
  // No file remains, so the attachment mention must now warn.
  await page.getByRole("button", { name: "Remove again.txt" }).click();
  await expect(page.getByRole("list", { name: "Attachments" })).toBeHidden();

  // Emergency stop: pause every send from Scheduling, prove the send endpoint
  // blocks the composer with safe copy, then resume and confirm the existing
  // SMTP error path returns. The switch is a native button, so Space toggles it
  // from the keyboard and proves the control is keyboard accessible.
  await page.goto("/settings/scheduling");
  await expect(
    page.getByRole("heading", { name: "Scheduling", exact: true, level: 1 }),
  ).toBeVisible();
  const pauseSwitch = page.getByRole("switch", { name: "Pause all sending" });
  await expect(pauseSwitch).toHaveAttribute("aria-checked", "false");
  await pauseSwitch.focus();
  await page.keyboard.press("Space");
  await expect(pauseSwitch).toHaveAttribute("aria-checked", "true");
  await expect(page.getByRole("status")).toContainText("All sending paused.");

  await page.goto("/");
  await page.getByRole("button", { name: "Drafts", exact: true }).click();
  await page.getByRole("button", { name: /To ada@example.com/ }).click();
  const pausedComposer = page.getByRole("dialog", { name: /A saved draft/ });
  await expect(pausedComposer).toBeVisible();
  await pausedComposer.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByText("Sending is paused. Resume it in Settings.")).toBeVisible();

  // Resume and reopen the same draft; the rest of the flow now reaches the real
  // credential-less SMTP error path again.
  await page.goto("/settings/scheduling");
  const resumeSwitch = page.getByRole("switch", { name: "Pause all sending" });
  await expect(resumeSwitch).toHaveAttribute("aria-checked", "true");
  await resumeSwitch.click();
  await expect(resumeSwitch).toHaveAttribute("aria-checked", "false");
  await expect(page.getByRole("status")).toContainText("Sending resumed.");
  await page.goto("/");
  await page.getByRole("button", { name: "Drafts", exact: true }).click();
  await page.getByRole("button", { name: /To ada@example.com/ }).click();
  await expect(page.getByRole("dialog", { name: /A saved draft/ })).toBeVisible();

  // The seeded sender has no SMTP credentials, so sending exercises the real
  // endpoint and the safe error path without network delivery.
  const composerBody = page.getByRole("textbox", { name: "Message body" });
  await composerBody.click();
  await page.keyboard.press("Control+a");
  await page.keyboard.type("Please find the attached file");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const reviewDialog = page.getByRole("dialog", { name: "Review before sending" });
  await expect(reviewDialog).toBeVisible();
  await expect(
    reviewDialog.getByText("The message mentions an attachment, but no file is attached."),
  ).toBeVisible();
  await reviewDialog.getByRole("button", { name: "Go back" }).click();
  await expect(reviewDialog).toBeHidden();
  await expect(composerBody).toContainText("Please find the attached file");

  // Removing the phrase clears the warning and reaches the same send error.
  await composerBody.click();
  await page.keyboard.press("Control+a");
  await page.keyboard.type("This draft autosaves in the composer.");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByText("Add SMTP settings for this account before sending.")).toBeVisible();

  // Confirming the warning is remembered for this exact content: a retry after
  // the safe send error does not prompt again.
  await composerBody.click();
  await page.keyboard.press("Control+a");
  await page.keyboard.type("Please find the attached file");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(reviewDialog).toBeVisible();
  // The previous definitive send error refunded its quota slot but kept the
  // pacing timestamp, so wait out the default interval before retrying.
  await page.waitForTimeout(SEND_PACING_WAIT_MS);
  await reviewDialog.getByRole("button", { name: "Send anyway" }).click();
  await expect(page.getByText("Add SMTP settings for this account before sending.")).toBeVisible();
  await page.waitForTimeout(SEND_PACING_WAIT_MS);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(reviewDialog).toBeHidden();
  await expect(page.getByText("Add SMTP settings for this account before sending.")).toBeVisible();

  // Send later saves the draft first, queues it on the server and closes the
  // composer without deleting it. No provider is contacted by this flow.
  await page.getByRole("button", { name: "Send later", exact: true }).click();
  const scheduleDialog = page.getByRole("dialog", { name: "Send later" });
  await expect(scheduleDialog).toBeVisible();
  await expect(scheduleDialog.getByText(/Scheduled for/)).toBeVisible();
  await scheduleDialog.getByRole("button", { name: "Tomorrow morning" }).click();
  await expect(scheduleDialog.getByText(/Scheduled for/)).not.toContainText(/\d{2}:\d{2}:\d{2}/);
  await scheduleDialog.getByRole("button", { name: "Schedule send" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Scheduled for" })).toBeVisible();
  await expect(scheduleDialog).toBeHidden();
  await expect(page.getByRole("dialog", { name: /A saved draft/ })).toBeHidden();

  const scheduleSql = postgres(
    process.env.DATABASE_URL ?? "postgresql://e2e:e2e@127.0.0.1:5434/mailapp",
    { prepare: false, max: 1 },
  );
  const [queued] = await scheduleSql`
    SELECT s.state, d.subject
    FROM scheduled_emails s
    JOIN drafts d ON d.id = s.draft_id
    WHERE d.subject = 'A saved draft'
    ORDER BY s.created_at DESC
    LIMIT 1
  `;
  expect(queued?.state).toBe("scheduled");
  await scheduleSql.end({ timeout: 5 });

  // The queued draft is hidden from the local Drafts list but still exists.
  await page.getByRole("button", { name: "Drafts", exact: true }).click();
  await expect(page.getByText(/Drafts on this device/)).toBeHidden();
  await expect(page.getByRole("button", { name: /To ada@example.com/ })).toBeHidden();

  // The scheduled page lists the queued message and never shows seconds.
  // The edit and cancel paths below both return the draft to Drafts.
  await page.goto("/scheduled");
  await expect(page.getByRole("heading", { name: "Scheduled", exact: true })).toBeVisible();
  const scheduledList = page.getByRole("list", { name: "Scheduled messages" });
  await expect(scheduledList).toContainText("A saved draft");
  await expect(scheduledList).toContainText("Composer Test");
  await expect(scheduledList).toContainText("To ada@example.com");
  await expect(page.locator("body")).not.toContainText(/\b\d{1,2}:\d{2}:\d{2}\b/);
  await expect(page).toHaveScreenshot("scheduled-list.png", {
    fullPage: true,
    mask: [page.locator("[data-scheduled-time]"), page.locator("[data-scheduled-countdown]")],
  });

  // Reschedule moves the same row to a new wall-clock time. The dialog is
  // prefilled from the current instant, uses the composer presets, and the
  // success path updates the row and toast without rendering seconds.
  const scheduledTime = scheduledList.locator("[data-scheduled-time]");
  const beforeReschedule = await scheduledTime.innerText();
  await page.getByRole("button", { name: "Reschedule A saved draft" }).click();
  const rescheduleDialog = page.getByRole("dialog", { name: "Reschedule send" });
  await expect(rescheduleDialog).toBeVisible();
  await expect(rescheduleDialog.getByText(/New time/)).not.toContainText(/\b\d{1,2}:\d{2}:\d{2}\b/);
  await rescheduleDialog.getByRole("button", { name: "Next Monday" }).click();
  await rescheduleDialog.getByRole("button", { name: "Reschedule", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Rescheduled for" })).toBeVisible();
  await expect(rescheduleDialog).toBeHidden();
  await expect(scheduledList).toContainText("A saved draft");
  await expect.poll(async () => scheduledTime.innerText()).not.toBe(beforeReschedule);
  await expect(page.locator("body")).not.toContainText(/\b\d{1,2}:\d{2}:\d{2}\b/);
  // Dismiss the reschedule toast so later screenshots do not capture a date
  // that changes with the day the suite runs.
  await page.getByRole("button", { name: "Dismiss notification" }).click();
  await expect(page.locator('[role="status"]')).toHaveCount(0);

  // Edit is cancel-then-open: confirm, see the same draft in the composer and
  // check that the queue row disappeared. No provider is contacted by this path.
  await page.getByRole("button", { name: "Edit A saved draft" }).click();
  const editDialog = page.getByRole("dialog", { name: "Edit scheduled send" });
  await expect(editDialog).toBeVisible();
  await expect(editDialog).toContainText("returns it to Drafts");
  await editDialog.getByRole("button", { name: "Edit message" }).click();
  await expect(editDialog).toBeHidden();
  await expect(page.getByRole("status").filter({ hasText: "Draft open" })).toBeVisible();
  const editComposer = page.getByRole("dialog", { name: /A saved draft/ });
  await expect(editComposer).toBeVisible();
  await expect(editComposer.getByRole("textbox", { name: "Subject", exact: true })).toHaveValue(
    "A saved draft",
  );
  await expect(scheduledList).toBeHidden();
  await expect(page.getByText("Nothing scheduled")).toBeVisible();

  await editComposer.getByRole("button", { name: "Close and save draft" }).click();
  await expect(editComposer).toBeHidden();

  // The draft is no longer owned by the queue, so it is back in Drafts.
  await page.goto("/");
  await page.getByRole("button", { name: "Drafts", exact: true }).click();
  await expect(page.getByRole("button", { name: /To ada@example.com/ })).toBeVisible();

  // Schedule it once more to keep the cancel path covered end to end.
  await page.getByRole("button", { name: /To ada@example.com/ }).click();
  const reopenedComposer = page.getByRole("dialog", { name: /A saved draft/ });
  await expect(reopenedComposer).toBeVisible();
  await expect(reopenedComposer.getByText("Saved", { exact: true })).toBeVisible();
  await reopenedComposer.getByRole("button", { name: "Send later", exact: true }).click();
  const secondScheduleDialog = page.getByRole("dialog", { name: "Send later" });
  await expect(secondScheduleDialog).toBeVisible();
  await secondScheduleDialog.getByRole("button", { name: "Tomorrow morning" }).click();
  await secondScheduleDialog.getByRole("button", { name: "Schedule send" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Scheduled for" })).toBeVisible();
  await expect(reopenedComposer).toBeHidden();

  await page.goto("/scheduled");
  await expect(page.getByRole("heading", { name: "Scheduled", exact: true })).toBeVisible();
  await expect(scheduledList).toContainText("A saved draft");
  await page.getByRole("button", { name: /Cancel scheduled send to ada@example.com/ }).click();
  await expect(page.getByText("Scheduled send cancelled")).toBeVisible();
  await expect(page.locator('[role="status"]')).toHaveCount(1);
  await expect(page.getByText("Nothing scheduled")).toBeVisible();
  await expect(scheduledList).toBeHidden();
  await expect(page).toHaveScreenshot("scheduled-empty.png", { fullPage: true });

  await page.goto("/");
  await page.getByRole("button", { name: "Drafts", exact: true }).click();
  await expect(page.getByRole("button", { name: /To ada@example.com/ })).toBeVisible();

  // A drip batch uses the saved draft as a template and deletes it after the
  // server clones it per recipient. The pasted list deliberately contains a
  // duplicate and an invalid fragment: the dialog previews both, while the
  // request carries only the two deduplicated addresses. No provider is called.
  await page.getByRole("button", { name: "Compose", exact: true }).click();
  await page.getByLabel("To", { exact: true }).fill("template@example.com");
  await page.getByLabel("To", { exact: true }).press("Enter");
  await page.getByRole("textbox", { name: "Subject", exact: true }).fill("Batch template");
  await page.getByRole("textbox", { name: "Message body" }).click();
  await page.keyboard.type("A private note for each batch recipient.");
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();

  // A batch copy is text-only and the template is deleted after creation. The
  // dialog must block creation until the owner removes every source attachment,
  // otherwise those files would be lost permanently.
  await page.getByLabel("Choose files to attach").setInputFiles({
    name: "batch-template.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("this file is not copied to batch messages"),
  });
  await expect(page.getByRole("list", { name: "Attachments" })).toContainText("batch-template.txt");

  const batchSql = postgres(
    process.env.DATABASE_URL ?? "postgresql://e2e:e2e@127.0.0.1:5434/mailapp",
    {
      prepare: false,
      max: 1,
    },
  );
  const [batchTemplate] = await batchSql`
    SELECT id FROM drafts WHERE subject = 'Batch template' ORDER BY created_at DESC LIMIT 1
  `;
  if (!batchTemplate) throw new Error("Batch template draft seed failed");
  const sourceDraftId = String(batchTemplate.id);

  await page.getByRole("button", { name: "Send as batch", exact: true }).click();
  const batchDialog = page.getByRole("dialog", { name: "Send as batch" });
  await expect(batchDialog).toBeVisible();
  await batchDialog
    .getByLabel("Recipients", { exact: true })
    .fill(
      "ada.batch@example.com, Grace <grace@example.com>\nADA.batch@example.com, not-an-address",
    );
  await expect(batchDialog.getByText(/2 valid recipients/)).toBeVisible();
  await expect(batchDialog.getByText(/1 duplicate address removed/)).toBeVisible();
  await expect(batchDialog.getByText(/1 entry could not be read/)).toBeVisible();
  await expect(batchDialog.getByText(/2 messages,/)).not.toContainText(/\b\d{1,2}:\d{2}:\d{2}\b/);

  const attachmentWarning = batchDialog
    .getByRole("alert")
    .filter({ hasText: "Remove attachments before creating this batch" });
  await expect(attachmentWarning).toContainText("Attachments are not copied to batch messages.");
  await expect(attachmentWarning).toContainText("batch-template.txt");
  await expect(batchDialog.getByRole("button", { name: "Review batch" })).toBeDisabled();

  // Removing the attachment unblocks the same intent without losing the pasted
  // recipient list; the dialog resets only its start-time preset.
  await batchDialog.getByRole("button", { name: "Cancel" }).click();
  await expect(batchDialog).toBeHidden();
  await page.getByRole("button", { name: "Remove batch-template.txt" }).click();
  await expect(page.getByRole("list", { name: "Attachments" })).toBeHidden();
  await page.getByRole("button", { name: "Send as batch", exact: true }).click();
  const batchDialogAfterRemoval = page.getByRole("dialog", { name: "Send as batch" });
  await expect(batchDialogAfterRemoval).toBeVisible();
  await expect(
    batchDialogAfterRemoval.getByText(/Remove attachments before creating this batch/),
  ).toBeHidden();
  await expect(batchDialogAfterRemoval.getByRole("button", { name: "Review batch" })).toBeEnabled();

  await batchDialogAfterRemoval.getByRole("button", { name: "Tomorrow morning" }).click();
  await batchDialogAfterRemoval.getByRole("button", { name: /Spacing between messages:/ }).click();
  await page.getByRole("option", { name: "1 minute" }).click();
  await expect(batchDialogAfterRemoval.getByText(/1 per minute/)).toBeVisible();
  await expect(batchDialogAfterRemoval.getByText(/2 messages,/)).not.toContainText(
    /\b\d{1,2}:\d{2}:\d{2}\b/,
  );

  // The confirmation step lists the account, timing and that day's quota, then
  // creates the batch.
  await batchDialogAfterRemoval.getByRole("button", { name: "Review batch" }).click();
  const confirmDialog = page.getByRole("dialog", { name: "Confirm batch" });
  await expect(confirmDialog).toBeVisible();
  await expect(confirmDialog.getByText("Sending from")).toBeVisible();
  await expect(confirmDialog.getByText(/Daily quota/)).toBeVisible();
  await expect(confirmDialog.getByText("1 per minute")).toBeVisible();
  await expect(confirmDialog).not.toContainText(/\b\d{1,2}:\d{2}:\d{2}\b/);
  await confirmDialog.getByRole("button", { name: "Create batch" }).click();
  await expect(page.getByRole("status").filter({ hasText: "2 messages scheduled" })).toBeVisible();
  await expect(batchDialogAfterRemoval).toBeHidden();
  await expect(confirmDialog).toBeHidden();
  await expect(page.getByRole("dialog", { name: /Batch template/ })).toBeHidden();

  const [batch] = await batchSql`
    SELECT id, total_count, interval_seconds, state
    FROM schedule_batches
    ORDER BY created_at DESC
    LIMIT 1
  `;
  if (!batch) throw new Error("Batch creation query failed");
  expect(batch.total_count).toBe(2);
  expect(batch.interval_seconds).toBe(60);
  expect(batch.state).toBe("scheduled");
  const batchId = String(batch.id);
  interface BatchScheduledRow {
    batch_position: number;
    send_at_utc: Date;
    state: string;
    to_addresses: { address: string; name: string | null }[];
    cc_addresses: unknown[];
    bcc_addresses: unknown[];
  }
  const scheduledBatchRows = await batchSql<BatchScheduledRow[]>`
    SELECT s.batch_position, s.send_at_utc, s.state,
           d.to_addresses, d.cc_addresses, d.bcc_addresses
    FROM scheduled_emails s
    JOIN drafts d ON d.id = s.draft_id
    WHERE s.batch_id = ${batchId}
    ORDER BY s.batch_position
  `;
  expect(scheduledBatchRows).toHaveLength(2);
  expect(scheduledBatchRows.map((row) => row.batch_position)).toEqual([0, 1]);
  expect(scheduledBatchRows.map((row) => row.state)).toEqual(["scheduled", "scheduled"]);
  const firstScheduled = scheduledBatchRows[0];
  const secondScheduled = scheduledBatchRows[1];
  if (!firstScheduled || !secondScheduled) throw new Error("Batch rows are missing");
  expect(secondScheduled.send_at_utc.getTime() - firstScheduled.send_at_utc.getTime()).toBe(60_000);
  for (const row of scheduledBatchRows) {
    // Every generated draft has exactly one private To address and no Cc/Bcc.
    expect(row.to_addresses).toHaveLength(1);
    expect(row.cc_addresses).toEqual([]);
    expect(row.bcc_addresses).toEqual([]);
  }
  const [sourceDraft] = await batchSql`SELECT id FROM drafts WHERE id = ${sourceDraftId}`;
  expect(sourceDraft).toBeUndefined();

  // Batch management: the page lists progress, pauses, resumes and cancels the
  // remaining private messages. Clock values never show seconds.
  await page.goto("/scheduled/batches");
  await expect(page.getByRole("heading", { name: "Batches", exact: true })).toBeVisible();
  const activeBatches = page.getByRole("list", { name: "Active batches" });
  await expect(activeBatches).toContainText("Composer Test");
  await expect(activeBatches).toContainText("2 messages");
  await expect(activeBatches).toContainText("0 of 2 messages sent");
  await expect(activeBatches).toContainText("2 remaining");
  await expect(activeBatches).toContainText("1 per minute");
  await expect(activeBatches.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "0");
  await expect(page.locator("body")).not.toContainText(/\b\d{1,2}:\d{2}:\d{2}\b/);
  await expect(page).toHaveScreenshot("batches-list.png", {
    fullPage: true,
    mask: [
      page.locator("[data-batch-time]"),
      page.locator("[data-batch-summary]"),
      page.locator("[data-batch-next]"),
    ],
  });

  await page.getByRole("button", { name: /Pause batch for/ }).click();
  await expect(page.getByRole("status").filter({ hasText: "Batch paused" })).toBeVisible();
  await expect(activeBatches.getByText("Paused", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: /Resume batch for/ }).click();
  await expect(page.getByRole("status").filter({ hasText: "Batch resumed" })).toBeVisible();
  await expect(activeBatches.getByText("Scheduled", { exact: true })).toBeVisible();

  // Remainder controls: change the spacing, move the remainder to its
  // prefilled next minute, and make the head due now. Each action is a real
  // request; the list refreshes and every rendered clock stays seconds-free.
  await page.getByRole("button", { name: /Edit the remaining messages for/ }).click();
  const editRemainderDialog = page.getByRole("dialog", { name: "Edit remaining messages" });
  await expect(editRemainderDialog).toBeVisible();
  await expect(editRemainderDialog).toContainText("2 messages remain");
  await expect(editRemainderDialog).toContainText("Next message");
  await expect(editRemainderDialog).not.toContainText(/\b\d{1,2}:\d{2}:\d{2}\b/);
  await editRemainderDialog
    .getByRole("button", { name: /Spacing between remaining messages:/ })
    .click();
  await page.getByRole("option", { name: "2 minutes" }).click();
  await editRemainderDialog.getByRole("button", { name: "Update spacing" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Spacing updated" })).toBeVisible();
  await expect(activeBatches).toContainText("1 every 2 minutes");

  const [spacedBatch] = await batchSql<{ interval_seconds: number }[]>`
    SELECT interval_seconds FROM schedule_batches WHERE id = ${batchId}
  `;
  expect(spacedBatch?.interval_seconds).toBe(120);
  const spacedRows = await batchSql<{ send_at_utc: Date }[]>`
    SELECT send_at_utc FROM scheduled_emails
    WHERE batch_id = ${batchId}
    ORDER BY batch_position
  `;
  expect(spacedRows).toHaveLength(2);
  const [spacedFirst, spacedSecond] = spacedRows;
  if (!spacedFirst || !spacedSecond) throw new Error("Spaced batch rows are missing");
  expect(spacedSecond.send_at_utc.getTime() - spacedFirst.send_at_utc.getTime()).toBe(120_000);

  await page.getByRole("button", { name: /Edit the remaining messages for/ }).click();
  const shiftRemainderDialog = page.getByRole("dialog", { name: "Edit remaining messages" });
  await shiftRemainderDialog.getByRole("button", { name: "Move remaining" }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "Remaining messages moved" }),
  ).toBeVisible();

  interface BatchHeadRow {
    send_at_utc: Date;
  }
  const [shiftedHead] = await batchSql<BatchHeadRow[]>`
    SELECT send_at_utc FROM scheduled_emails
    WHERE batch_id = ${batchId}
    ORDER BY batch_position
    LIMIT 1
  `;
  expect(shiftedHead?.send_at_utc.getTime()).toBeGreaterThan(Date.now());

  await page.getByRole("button", { name: /Edit the remaining messages for/ }).click();
  const sendNextRemainderDialog = page.getByRole("dialog", { name: "Edit remaining messages" });
  await sendNextRemainderDialog.getByRole("button", { name: "Send next now" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Next message queued" })).toBeVisible();

  const [queuedHead] = await batchSql<BatchHeadRow[]>`
    SELECT send_at_utc FROM scheduled_emails
    WHERE batch_id = ${batchId}
    ORDER BY batch_position
    LIMIT 1
  `;
  expect(queuedHead?.send_at_utc.getTime()).toBeLessThanOrEqual(Date.now() + 5_000);
  await expect(page.locator("body")).not.toContainText(/\b\d{1,2}:\d{2}:\d{2}\b/);

  // Per-message controls: swap the two waiting recipients, save the order,
  // then remove one and close the gap. Each action is a real request and the
  // dialog stays open with the refreshed remainder.
  await page.getByRole("button", { name: /Edit the remaining messages for/ }).click();
  const messagesRemainderDialog = page.getByRole("dialog", { name: "Edit remaining messages" });
  await expect(messagesRemainderDialog).toContainText("Waiting messages");
  const waitingMessages = messagesRemainderDialog.getByRole("list", {
    name: "Waiting batch messages",
  });
  await expect(waitingMessages.getByRole("listitem")).toHaveCount(2);
  await expect(waitingMessages).toContainText("ada.batch@example.com");
  await expect(waitingMessages).toContainText("grace@example.com");

  // Edit one message's content. The private draft and the queue row's captured
  // version move together; the recipient and schedule do not change.
  const initialWaitingRows = await batchSql<
    { id: string; to_addresses: { address: string; name: string | null }[] | null }[]
  >`
    SELECT s.id, d.to_addresses
    FROM scheduled_emails s
    JOIN drafts d ON d.id = s.draft_id
    WHERE s.batch_id = ${batchId} AND s.state = 'scheduled'
    ORDER BY s.batch_position
  `;
  const adaWaiting = initialWaitingRows.find(
    (row) => row.to_addresses?.[0]?.address === "ada.batch@example.com",
  );
  if (!adaWaiting) throw new Error("Ada's waiting message is missing");

  await messagesRemainderDialog
    .getByRole("button", { name: "Edit content for ada.batch@example.com" })
    .click();
  await expect(messagesRemainderDialog.getByText("Edit message content")).toBeVisible();
  await messagesRemainderDialog
    .getByLabel("Subject", { exact: true })
    .fill("Edited private subject");
  await messagesRemainderDialog.getByRole("button", { name: "Plain text" }).click();
  await expect(messagesRemainderDialog.getByLabel("Message body, plain text")).toBeVisible();
  await messagesRemainderDialog.getByRole("button", { name: "Rich text" }).click();
  await messagesRemainderDialog.getByRole("button", { name: "Save message" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Message updated" })).toBeVisible();
  await expect(waitingMessages).toContainText("Edited private subject");

  const [editedDraft] = await batchSql<{ subject: string; version: number }[]>`
    SELECT d.subject, d.version
    FROM drafts d
    JOIN scheduled_emails s ON s.draft_id = d.id
    WHERE s.id = ${adaWaiting.id}
  `;
  expect(editedDraft).toMatchObject({ subject: "Edited private subject", version: 2 });

  await messagesRemainderDialog
    .getByRole("button", { name: /Move Grace <grace@example.com> earlier/ })
    .click();
  await messagesRemainderDialog.getByRole("button", { name: "Save order" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Order updated" })).toBeVisible();
  await expect(waitingMessages.getByRole("listitem").first()).toContainText("grace@example.com");

  interface BatchRecipientRow {
    id: string;
    state: string;
    draft_id: string | null;
    to_addresses: { address: string; name: string | null }[] | null;
  }
  const reorderedRows = await batchSql<BatchRecipientRow[]>`
    SELECT s.id, s.state, s.draft_id, d.to_addresses
    FROM scheduled_emails s
    JOIN drafts d ON d.id = s.draft_id
    WHERE s.batch_id = ${batchId} AND s.state = 'scheduled'
    ORDER BY s.batch_position
  `;
  expect(reorderedRows.map((row) => row.to_addresses?.[0]?.address)).toEqual([
    "grace@example.com",
    "ada.batch@example.com",
  ]);
  const adaMessageId = reorderedRows[1]?.id;
  if (!adaMessageId) throw new Error("Ada's waiting message is missing");

  await messagesRemainderDialog
    .getByRole("button", { name: "Remove ada.batch@example.com" })
    .click();
  await expect(messagesRemainderDialog.getByText("Remove this message?")).toBeVisible();
  await messagesRemainderDialog.getByRole("radio", { name: /Close the gap/ }).check();
  await messagesRemainderDialog.getByRole("button", { name: "Remove message" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Message removed" })).toBeVisible();
  await expect(waitingMessages.getByRole("listitem")).toHaveCount(1);
  await expect(waitingMessages).toContainText("grace@example.com");

  const [removedAda] = await batchSql<{ state: string; draft_id: string | null }[]>`
    SELECT state, draft_id FROM scheduled_emails WHERE id = ${adaMessageId}
  `;
  expect(removedAda?.state).toBe("cancelled");
  expect(removedAda?.draft_id).toBeNull();
  await messagesRemainderDialog.getByRole("button", { name: "Done" }).click();

  await page.getByRole("button", { name: /Cancel remaining messages for/ }).click();
  const cancelBatchDialog = page.getByRole("dialog", { name: "Cancel remaining messages" });
  await expect(cancelBatchDialog).toBeVisible();
  await expect(cancelBatchDialog).toContainText("1 message will be cancelled");
  await cancelBatchDialog.getByRole("button", { name: "Cancel remaining" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Batch cancelled" })).toBeVisible();

  const finishedBatches = page.getByRole("list", { name: "Finished batches" });
  await expect(finishedBatches.getByText("Cancelled", { exact: true })).toBeVisible();
  await expect(finishedBatches).toContainText("2 messages");
  await expect(finishedBatches.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "0");
  await expect(page.locator("body")).not.toContainText(/\b\d{1,2}:\d{2}:\d{2}\b/);

  const [cancelledBatch] = await batchSql`
    SELECT state FROM schedule_batches WHERE id = ${batchId}
  `;
  expect(cancelledBatch?.state).toBe("cancelled");
  const cancelledBatchRows = await batchSql<{ state: string; draft_id: string | null }[]>`
    SELECT state, draft_id
    FROM scheduled_emails
    WHERE batch_id = ${batchId}
    ORDER BY batch_position
  `;
  expect(cancelledBatchRows.map((row) => row.state)).toEqual(["cancelled", "cancelled"]);
  expect(cancelledBatchRows.map((row) => row.draft_id)).toEqual([null, null]);
  // Every private batch draft is gone. The source template was already deleted.
  const [leftoverBatchDrafts] = await batchSql`
    SELECT count(*)::int AS count FROM drafts WHERE subject = 'Batch template'
  `;
  expect(leftoverBatchDrafts?.count).toBe(0);
  await batchSql.end({ timeout: 5 });

  // The template and every cancelled private copy are gone from Drafts.
  await page.goto("/");
  await page.getByRole("button", { name: "Drafts", exact: true }).click();
  await expect(page.getByRole("button", { name: /Batch template/ })).toBeHidden();
  await expect(page.getByRole("button", { name: /To ada@example.com/ })).toBeVisible();

  // Seed a received message so the reader reply path has a real parent. The
  // sender has no credentials, so this also proves the header-only quote
  // fallback when the original body cannot be fetched.
  const readerSql = postgres(
    process.env.DATABASE_URL ?? "postgresql://e2e:e2e@127.0.0.1:5434/mailapp",
    { prepare: false, max: 1 },
  );
  const [replyAccount] = await readerSql`
    SELECT id FROM mail_accounts WHERE address = 'composer@example.com'
  `;
  if (!replyAccount) throw new Error("Reply account seed failed");
  const replyAccountId = String(replyAccount.id);
  const [inbox] = await readerSql`
    INSERT INTO folders (account_id, provider_folder_id, name, kind)
    VALUES (${replyAccountId}, 'INBOX', 'Inbox', 'inbox')
    ON CONFLICT (account_id, provider_folder_id) DO UPDATE SET name = excluded.name
    RETURNING id
  `;
  if (!inbox) throw new Error("Reply folder seed failed");
  const inboxId = String(inbox.id);
  const [thread] = await readerSql`
    INSERT INTO threads
      (account_id, provider_thread_id, subject, snippet, last_message_at, message_count, is_read)
    VALUES
      (${replyAccountId}, 'reply-target-thread', 'Reply target', 'Please reply', now(), 1, true)
    ON CONFLICT (account_id, provider_thread_id)
    DO UPDATE SET subject = excluded.subject, last_message_at = now()
    RETURNING id
  `;
  if (!thread) throw new Error("Reply thread seed failed");
  const threadId = String(thread.id);
  const [replyMessage] = await readerSql`
    INSERT INTO messages
      (account_id, thread_id, folder_id, provider_message_id, message_id_header,
       from_address, from_name, to_addresses, subject, snippet, received_at, is_read,
       has_attachments)
    VALUES
      (${replyAccountId}, ${threadId}, ${inboxId}, 'reply-target-message',
       '<reply-target@example.com>', 'ada@example.com', 'Ada Lovelace',
       ${readerSql.json([{ address: "composer@example.com", name: "Composer Test" }])},
       'Reply target', 'Please reply', now(), true, true)
    ON CONFLICT (account_id, provider_message_id)
    DO UPDATE SET has_attachments = true
    RETURNING id
  `;
  if (!replyMessage) throw new Error("Reply message seed failed");
  // Attachment metadata only: the seeded account has no provider credentials,
  // so the reader must render this from the cache without calling a provider.
  await readerSql`
    INSERT INTO attachments
      (message_id, provider_attachment_id, filename, mime_type, size_bytes, is_inline)
    VALUES
      (${String(replyMessage.id)}, 'app-visual-attachment', 'quarterly-report.pdf',
       'application/pdf', 48213, false)
    ON CONFLICT (message_id, provider_attachment_id)
    DO UPDATE SET filename = excluded.filename, mime_type = excluded.mime_type,
      size_bytes = excluded.size_bytes
  `;
  // The metadata is already cached; the marker keeps the reader from calling
  // the credential-less provider on open.
  await readerSql`
    UPDATE messages SET attachments_scanned_at = now() WHERE id = ${String(replyMessage.id)}
  `;

  // An owner-sent message gives the reader a real "Edit as new" source. Its
  // body is pre-cached because the account deliberately has no credentials.
  const [editThread] = await readerSql`
    INSERT INTO threads
      (account_id, provider_thread_id, subject, snippet, last_message_at, message_count, is_read)
    VALUES
      (${replyAccountId}, 'edit-as-new-thread', 'Quarterly update',
       'Please find the quarterly numbers attached.', now(), 1, true)
    ON CONFLICT (account_id, provider_thread_id)
    DO UPDATE SET subject = excluded.subject, last_message_at = now()
    RETURNING id
  `;
  if (!editThread) throw new Error("Edit-as-new thread seed failed");
  const editThreadId = String(editThread.id);
  const [editMessage] = await readerSql`
    INSERT INTO messages
      (account_id, thread_id, folder_id, provider_message_id, message_id_header,
       from_address, from_name, to_addresses, subject, snippet, received_at, is_read,
       has_attachments)
    VALUES
      (${replyAccountId}, ${editThreadId}, ${inboxId}, 'edit-as-new-message',
       '<edit-as-new@example.com>', 'composer@example.com', 'Composer Test',
       ${readerSql.json([{ address: "ada@example.com", name: "Ada Lovelace" }])},
       'Quarterly update', 'Please find the quarterly numbers attached.', now(), true, false)
    ON CONFLICT (account_id, provider_message_id)
    DO UPDATE SET subject = excluded.subject, snippet = excluded.snippet
    RETURNING id
  `;
  if (!editMessage) throw new Error("Edit-as-new message seed failed");
  const editBodyRowId = randomUUID();
  const editBodyText = "Please find the quarterly numbers attached.";
  const editBodyHtml = `<p>${editBodyText}</p>`;
  await readerSql`
    INSERT INTO message_bodies
      (id, message_id, body_html_encrypted, body_text_encrypted, expires_at)
    VALUES
      (${editBodyRowId}, ${String(editMessage.id)},
       ${encryptCachedBody(editBodyHtml, editBodyRowId)},
       ${encryptCachedBody(editBodyText, editBodyRowId)}, now() + interval '1 hour')
    ON CONFLICT (message_id)
    DO UPDATE SET body_html_encrypted = excluded.body_html_encrypted,
      body_text_encrypted = excluded.body_text_encrypted, expires_at = excluded.expires_at
  `;
  await readerSql.end({ timeout: 5 });

  await page.goto(`/mail/${threadId}`);
  await expect(page.getByRole("heading", { name: "Reply target" })).toBeVisible();
  // Received mail cannot be edited as new.
  await expect(page.getByRole("button", { name: "Edit as new" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Attachments" })).toBeVisible();
  await expect(page.getByText("quarterly-report.pdf")).toBeVisible();
  await expect(page.getByText("47.1 KB")).toBeVisible();
  await expect(page.getByRole("link", { name: "Download quarterly-report.pdf" })).toBeVisible();
  await page.getByRole("button", { name: "Reply", exact: true }).click();
  const replyComposer = page.getByRole("dialog", { name: /Re: Reply target/ });
  await expect(replyComposer).toBeVisible();
  await expect(replyComposer.getByRole("button", { name: "Remove ada@example.com" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Message body" })).toContainText("wrote:");

  // Forwarding starts without recipients and embeds the original headers.
  await replyComposer.getByRole("button", { name: "Close and save draft" }).click();
  await expect(replyComposer).toBeHidden();
  await page.getByRole("button", { name: "Forward", exact: true }).click();
  const forwardComposer = page.getByRole("dialog", { name: /Fwd: Reply target/ });
  await expect(forwardComposer).toBeVisible();
  await expect(forwardComposer.getByLabel("To", { exact: true })).toHaveValue("");
  await expect(page.getByRole("textbox", { name: "Message body" })).toContainText(
    "Forwarded message",
  );
  await expect(page.getByRole("textbox", { name: "Message body" })).toContainText("Ada Lovelace");

  // Recipient suggestions come from synced correspondence, not a local list.
  const forwardTo = forwardComposer.getByLabel("To", { exact: true });
  await forwardTo.fill("ada");
  await expect(page.getByRole("option", { name: /Ada Lovelace/ })).toBeVisible();
  await page.getByRole("option", { name: /Ada Lovelace/ }).click();
  await expect(
    forwardComposer.getByRole("button", { name: "Remove ada@example.com" }),
  ).toBeVisible();
  await expect(forwardTo).toHaveValue("");
  await forwardComposer.getByRole("button", { name: "Close and save draft" }).click();
  await expect(forwardComposer).toBeHidden();

  // Edit as new copies the owner's own message into an unthreaded draft:
  // original recipient, subject and plain body, with no reply/forward prefix,
  // quote header or cursor paragraph.
  await page.goto(`/mail/${editThreadId}`);
  await expect(page.getByRole("heading", { name: "Quarterly update" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Edit as new" })).toBeVisible();
  await page.getByRole("button", { name: "Edit as new" }).click();
  const editAsNewComposer = page.getByRole("dialog", { name: /Quarterly update/ });
  await expect(editAsNewComposer).toBeVisible();
  const editAsNewSubject = editAsNewComposer.getByRole("textbox", { name: "Subject", exact: true });
  await expect(editAsNewSubject).toHaveValue("Quarterly update");
  await expect(editAsNewSubject).not.toHaveValue(/^(?:re|fwd?)\s*:/iu);
  await expect(
    editAsNewComposer.getByRole("button", { name: "Remove ada@example.com" }),
  ).toBeVisible();
  const editAsNewBody = editAsNewComposer.getByRole("textbox", { name: "Message body" });
  await expect(editAsNewBody).toContainText("Please find the quarterly numbers attached.");
  await expect(editAsNewBody).not.toContainText("wrote:");
  await expect(editAsNewBody).not.toContainText("Forwarded message");
  await editAsNewComposer.getByRole("button", { name: "Close and save draft" }).click();
  await expect(editAsNewComposer).toBeHidden();

  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Your inbox" })).toBeVisible();
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await expect(page).toHaveScreenshot("login.png", { fullPage: true });

  await page.goto("/recover");
  await expect(page.getByRole("heading", { name: "Recover access" })).toBeVisible();
  await expect(page).toHaveScreenshot("recover.png", { fullPage: true });
});
