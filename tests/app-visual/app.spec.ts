import { expect, test, type Page } from "@playwright/test";
import { Secret, TOTP } from "otpauth";
import postgres from "postgres";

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
  // The seeded sender has no SMTP credentials, so this exercises the real send
  // endpoint and the safe error path without network delivery.
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByText("Add SMTP settings for this account before sending.")).toBeVisible();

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
