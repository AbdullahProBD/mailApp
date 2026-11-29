import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

import { openStory } from "./story";
import { STATIC_STORIES } from "./stories";

/**
 * Component-level axe checks complement the route-level accessibility spec.
 * Stories are fragments, so the three document/page rules that require a full
 * page (a single main landmark, an h1, every node inside a landmark) are
 * disabled; every rule that concerns the components themselves stays on.
 */
async function expectNoViolations(page: Page): Promise<void> {
  const results = await new AxeBuilder({ page })
    .disableRules(["landmark-one-main", "page-has-heading-one", "region"])
    .analyze();
  expect(results.violations).toEqual([]);
}

for (const id of STATIC_STORIES) {
  test(`has no accessibility violations: ${id}`, async ({ page }) => {
    await openStory(page, id);
    await expectNoViolations(page);
  });
}

test("dark theme keeps contrast for alerts and cards", async ({ page }) => {
  await openStory(page, "primitives-display--alerts", { theme: "dark" });
  await expectNoViolations(page);
});

/**
 * Static stories already cover overlay markup that is open on mount. These
 * cases open the interactive ones, because a listbox, menu or tooltip that is
 * never mounted cannot be audited.
 */
test.describe("open and focused states", () => {
  test("split button menu", async ({ page }) => {
    await openStory(page, "primitives-buttons--split-button-story");
    await page.getByRole("button", { name: "More send options" }).click();
    await expect(page.getByRole("menu")).toBeVisible();
    await expectNoViolations(page);
  });

  test("chip input tags and removal controls", async ({ page }) => {
    await openStory(page, "primitives-forms--chip-input-story");
    await page.getByRole("textbox", { name: "Recipients" }).focus();
    await expectNoViolations(page);
  });

  test("multi-select listbox", async ({ page }) => {
    await openStory(page, "primitives-forms--multi-select-story");
    await page.getByRole("combobox", { name: "People" }).click();
    await expect(page.getByRole("listbox", { name: "People" })).toBeVisible();
    await expectNoViolations(page);
  });
  test("folder select listbox", async ({ page }) => {
    await openStory(page, "primitives-forms--select-and-combobox");
    await page.locator('[aria-haspopup="listbox"]').first().click();
    await expect(page.getByRole("listbox").first()).toBeVisible();
    await expectNoViolations(page);
  });

  test("recipient combobox listbox", async ({ page }) => {
    await openStory(page, "primitives-forms--select-and-combobox");
    await page.locator("#combobox-recipient").click();
    await expect(page.getByRole("listbox").first()).toBeVisible();
    await expectNoViolations(page);
  });

  test("filtered combobox with one match", async ({ page }) => {
    await openStory(page, "primitives-forms--select-and-combobox");
    await page.locator("#combobox-recipient").fill("gra");
    await expect(page.getByRole("option", { name: "Grace Hopper" })).toBeVisible();
    await expectNoViolations(page);
  });

  test("grouped combobox listbox", async ({ page }) => {
    await openStory(page, "primitives-forms--combobox-groups");
    await page.locator("#combobox-grouped").click();
    await expect(page.getByRole("group", { name: "Engineering" })).toBeVisible();
    await expectNoViolations(page);
  });

  test("action menu and nested submenu", async ({ page }) => {
    await openStory(page, "primitives-navigation--action-menu");
    await page.getByRole("button", { name: "More actions" }).click();
    await expect(page.getByRole("menu", { name: "More actions" })).toBeVisible();
    await page.getByRole("button", { name: "Nested actions" }).click();
    const submenuTrigger = page.getByRole("menuitem", { name: "Move to" });
    await submenuTrigger.click();
    await expect(page.getByRole("menu", { name: "Move to" })).toBeVisible();
    await expectNoViolations(page);
  });

  test("context menu accessibility after keyboard invocation", async ({ page }) => {
    await openStory(page, "primitives-navigation--action-menu");
    const region = page.getByRole("group", { name: "Message actions" });
    await region.focus();
    await page.keyboard.press("Shift+F10");
    await expect(page.getByRole("menu", { name: "Message actions" })).toBeVisible();
    await expectNoViolations(page);
  });

  test("tooltip on focus", async ({ page }) => {
    await openStory(page, "primitives-overlays--tooltip-label");
    await page.getByRole("button", { name: "Archive message" }).focus();
    await expect(page.getByRole("tooltip")).toBeVisible();
    await expectNoViolations(page);
  });

  test("command palette filtered to no results", async ({ page }) => {
    await openStory(page, "primitives-overlays--command-menu");
    const input = page.getByRole("combobox");
    await input.fill("zzz");
    await expect(page.getByText("No commands match")).toBeVisible();
    await expectNoViolations(page);
  });

  test("command palette with a highlighted result", async ({ page }) => {
    await openStory(page, "primitives-overlays--command-menu");
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("option", { selected: true })).toBeVisible();
    await expectNoViolations(page);
  });

  test("calendar month quick switch", async ({ page }) => {
    await openStory(page, "primitives-pickers--month-calendar");
    await page.getByRole("button", { name: /^Month:/ }).click();
    await expect(page.getByRole("listbox", { name: "Month" })).toBeVisible();
    await expectNoViolations(page);
  });

  test("toast with undo action", async ({ page }) => {
    await openStory(page, "primitives-overlays--toasts");
    await expect(page.getByRole("status").filter({ hasText: "Message archived" })).toBeVisible();
    await expectNoViolations(page);
  });
});
