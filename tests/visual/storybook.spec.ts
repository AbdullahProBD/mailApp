import { expect, test } from "@playwright/test";

import { openStory, PSEUDO_STORIES, waitForPseudoStates } from "./story";
import { DARK_STORIES, STATIC_STORIES } from "./stories";

/**
 * Every story is a stable frame of the design system: local fonts, fixed time,
 * no network and no server state. A failure here means a pixel moved — either
 * an intended design change that needs a refreshed baseline, or a regression.
 */

for (const id of STATIC_STORIES) {
  test(`renders ${id}`, async ({ page }) => {
    await openStory(page, id);
    if (PSEUDO_STORIES.has(id)) await waitForPseudoStates(page);
    await expect(page).toHaveScreenshot(`${id}.png`);
  });
}

test.describe("dark theme", () => {
  for (const id of DARK_STORIES) {
    test(`renders ${id} in dark mode`, async ({ page }) => {
      await openStory(page, id, { theme: "dark" });
      if (PSEUDO_STORIES.has(id)) await waitForPseudoStates(page);
      await expect(page).toHaveScreenshot(`${id}--dark.png`);
    });
  }

  test("renders the palette with the rose accent and compact density", async ({ page }) => {
    await openStory(page, "foundations-colour--palette", {
      accent: "rose",
      density: "compact",
    });
    await expect(page).toHaveScreenshot("foundations-colour--palette--rose-compact.png");
  });
});

test.describe("interactive states", () => {
  test("opens the folder select", async ({ page }) => {
    await openStory(page, "primitives-forms--select-and-combobox");
    await page.locator('[aria-haspopup="listbox"]').first().click();
    await expect(page.getByRole("listbox").first()).toBeVisible();
    await expect(page).toHaveScreenshot("primitives-forms--select-open.png");
  });

  test("opens the recipient combobox", async ({ page }) => {
    await openStory(page, "primitives-forms--select-and-combobox");
    await page.locator("#combobox-recipient").click();
    await expect(page.getByRole("listbox").first()).toBeVisible();
    await expect(page).toHaveScreenshot("primitives-forms--combobox-open.png");
  });

  test("opens the grouped recipient combobox", async ({ page }) => {
    await openStory(page, "primitives-forms--combobox-groups");
    await page.locator("#combobox-grouped").click();
    await expect(page.getByRole("listbox", { name: "Recipient" })).toBeVisible();
    await expect(page.getByRole("group", { name: "Engineering" })).toBeVisible();
    await expect(page).toHaveScreenshot("primitives-forms--combobox-groups-open.png");
  });

  test("opens the grouped multi-select", async ({ page }) => {
    await openStory(page, "primitives-forms--multi-select-story");
    await page.getByRole("combobox", { name: "People" }).click();
    await expect(page.getByRole("group", { name: "Engineering" })).toBeVisible();
    await expect(page).toHaveScreenshot("primitives-forms--multi-select-groups-open.png");
  });

  test("opens the action menu", async ({ page }) => {
    await openStory(page, "primitives-navigation--action-menu");
    await page.getByRole("button", { name: "More actions" }).click();
    await expect(page.getByRole("menu", { name: "More actions" })).toBeVisible();
    await expect(page).toHaveScreenshot("primitives-navigation--action-menu-open.png");
  });

  test("shows the tooltip on hover", async ({ page }) => {
    await openStory(page, "primitives-overlays--tooltip-label");
    await page.getByRole("button", { name: "Archive message" }).hover();
    await expect(page.getByRole("tooltip")).toBeVisible();
    await expect(page).toHaveScreenshot("primitives-overlays--tooltip-visible.png");
  });
});

test.describe("narrow viewport", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("keeps cards and buttons within a phone viewport", async ({ page }) => {
    await openStory(page, "primitives-display--cards");
    await expect(page).toHaveScreenshot("primitives-display--cards--mobile.png");
  });

  test("wraps button rows on a phone", async ({ page }) => {
    await openStory(page, "primitives-buttons--variants");
    await expect(page).toHaveScreenshot("primitives-buttons--variants--mobile.png");
  });
});

test.describe("real pointer and keyboard states", () => {
  test("hovers a primary button", async ({ page }) => {
    await openStory(page, "primitives-buttons--variants");
    await page.getByRole("button", { name: "Compose" }).hover();
    await expect(page).toHaveScreenshot("primitives-buttons--variants--hover.png");
  });

  test("shows the focus-visible ring on the first tab stop", async ({ page }) => {
    await openStory(page, "primitives-buttons--variants");
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name: "Compose" })).toBeFocused();
    await expect(page).toHaveScreenshot("primitives-buttons--variants--focus.png");
  });

  test("holds the pressed state while the pointer is down", async ({ page }) => {
    await openStory(page, "primitives-buttons--variants");
    const button = page.getByRole("button", { name: "Save draft" });
    await button.hover();
    await page.mouse.down();
    await expect(page).toHaveScreenshot("primitives-buttons--variants--active.png");
    await page.mouse.up();
  });

  test("filters the recipient combobox", async ({ page }) => {
    await openStory(page, "primitives-forms--select-and-combobox");
    await page.locator("#combobox-recipient").fill("gra");
    await expect(page.getByRole("option", { name: "Grace Hopper" })).toBeVisible();
    await expect(page.getByRole("option")).toHaveCount(1);
    await expect(page).toHaveScreenshot("primitives-forms--combobox-filtered.png");
  });

  test("opens the month quick switch", async ({ page }) => {
    await openStory(page, "primitives-pickers--month-calendar");
    await page.getByRole("button", { name: /^Month:/ }).click();
    await expect(page.getByRole("listbox", { name: "Month" })).toBeVisible();
    await expect(page).toHaveScreenshot("primitives-pickers--calendar-month-open.png");
  });
});

test("skeleton-to-content keeps the reserved layout box stable", async ({ page }) => {
  await openStory(page, "primitives-display--skeleton-layout-shift");
  const frame = page.getByTestId("message-row-frame");
  const before = await frame.boundingBox();
  expect(before).not.toBeNull();

  await page.getByRole("button", { name: "Load message" }).click();
  await expect(page.getByTestId("skeleton-content-state")).toHaveText("content");
  const after = await frame.boundingBox();
  expect(after).not.toBeNull();
  expect(Math.abs((after?.height ?? 0) - (before?.height ?? 0))).toBeLessThanOrEqual(1);
  expect(Math.abs((after?.width ?? 0) - (before?.width ?? 0))).toBeLessThanOrEqual(1);
  await expect(page).toHaveScreenshot("primitives-display--skeleton-layout-shift--content.png");
});

test.describe("reduced motion", () => {
  test.use({ reducedMotion: "reduce" });

  test("stops the skeleton shimmer", async ({ page }) => {
    await openStory(page, "primitives-display--skeleton-layouts");
    const animation = await page
      .locator(".skeleton-shimmer")
      .first()
      .evaluate((element) => getComputedStyle(element).animationName);
    expect(animation).toBe("none");
    await expect(page).toHaveScreenshot("primitives-display--skeleton-layouts--reduced-motion.png");
  });

  test("opens dialogs without a transition delay", async ({ page }) => {
    await openStory(page, "primitives-overlays--dialog-modal");
    const duration = await page
      .locator("dialog")
      .evaluate((element) => getComputedStyle(element).animationDuration);
    // Tokens collapse motion to 1ms; anything longer means the media query
    // is not applied to the dialog animation.
    expect(duration === "0.001s" || duration === "0s").toBe(true);
  });
});
