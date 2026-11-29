import { expect, test } from "@playwright/test";

import { formatDateTime } from "@/lib/datetime/format";
import { openStory } from "./story";

/**
 * Keyboard operability for the interactive primitives. Each demo story reports
 * its state in an <output>, so these assertions observe behaviour rather than
 * pixels; tests/visual/storybook.spec.ts covers the focus ring visually.
 */
test.describe("keyboard operability", () => {
  test("buttons activate with Enter and Space", async ({ page }) => {
    await openStory(page, "primitives-keyboard--buttons");
    const button = page.getByRole("button", { name: "Increment" });
    await button.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("count")).toHaveText("1");
    await page.keyboard.press("Space");
    await expect(page.getByTestId("count")).toHaveText("2");
  });

  test("checkbox toggles with Space", async ({ page }) => {
    await openStory(page, "primitives-keyboard--selection-controls");
    const checkbox = page.getByRole("checkbox", { name: "Unread only" });
    await checkbox.focus();
    await page.keyboard.press("Space");
    await expect(checkbox).toBeChecked();
    await expect(page.getByTestId("selection")).toContainText("checked");
  });

  test("switch toggles with Space", async ({ page }) => {
    await openStory(page, "primitives-keyboard--selection-controls");
    const toggle = page.getByRole("switch", { name: "Notifications" });
    await toggle.focus();
    await page.keyboard.press("Space");
    await expect(toggle).toHaveAttribute("aria-checked", "true");
  });

  test("radio group moves with arrow keys", async ({ page }) => {
    await openStory(page, "primitives-keyboard--selection-controls");
    await page.getByRole("radio", { name: "starter" }).focus();
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("radio", { name: "team" })).toBeChecked();
    await expect(page.getByTestId("selection")).toContainText("|team|");
  });

  test("slider steps with arrow keys", async ({ page }) => {
    await openStory(page, "primitives-keyboard--selection-controls");
    const slider = page.getByRole("slider", { name: "Volume" });
    await slider.focus();
    await page.keyboard.press("ArrowRight");
    await expect(slider).toHaveValue("41");
  });

  test("tabs switch with arrow keys", async ({ page }) => {
    await openStory(page, "primitives-keyboard--tabs-demo-story");
    await page.getByRole("tab", { name: "Inbox" }).focus();
    await page.keyboard.press("ArrowRight");
    await expect(page.getByRole("tab", { name: "Starred" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(page.getByRole("tab", { name: "Starred" })).toBeFocused();
    await expect(page.getByTestId("tab-value")).toHaveText("starred");
    await page.keyboard.press("End");
    await expect(page.getByRole("tab", { name: "Sent" })).toHaveAttribute("aria-selected", "true");
  });

  test("accordion trigger toggles with Enter", async ({ page }) => {
    await openStory(page, "primitives-keyboard--accordion-demo");
    const trigger = page.getByRole("button", { name: "Sync interval" });
    await trigger.focus();
    await page.keyboard.press("Enter");
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
  });

  test("select opens, moves and selects with the keyboard", async ({ page }) => {
    await openStory(page, "primitives-keyboard--select-demo-story");
    const trigger = page.getByRole("button", { name: /^Recipient:/ });
    await trigger.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("listbox", { name: "Recipient" })).toBeVisible();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("select-value")).toHaveText("grace");
    await expect(page.getByRole("listbox", { name: "Recipient" })).toBeHidden();
    await expect(trigger).toBeFocused();
  });

  test("select closes with Escape without changing the value", async ({ page }) => {
    await openStory(page, "primitives-keyboard--select-demo-story");
    const trigger = page.getByRole("button", { name: /^Recipient:/ });
    await trigger.focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("listbox", { name: "Recipient" })).toBeHidden();
    await expect(page.getByTestId("select-value")).toHaveText("none");
    await expect(trigger).toBeFocused();
  });

  test("split button activates its primary action and menu action", async ({ page }) => {
    await openStory(page, "primitives-keyboard--split-button-demo-story");
    const primary = page.getByRole("button", { name: "Send", exact: true });
    await primary.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("split-button-value")).toHaveText("send");

    const menuTrigger = page.getByRole("button", { name: "More send options" });
    await menuTrigger.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("menu")).toBeVisible();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("split-button-value")).toHaveText("draft");
    await expect(menuTrigger).toBeFocused();
  });

  test("chip input adds and removes tags with the keyboard", async ({ page }) => {
    await openStory(page, "primitives-keyboard--chip-input-demo-story");
    const input = page.getByRole("textbox", { name: "Recipients" });
    await input.fill("grace@example.com");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("chip-input-value")).toHaveText(
      "ada@example.com,grace@example.com",
    );

    const remove = page.getByRole("button", { name: "Remove grace@example.com" });
    await remove.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("chip-input-value")).toHaveText("ada@example.com");
  });

  test("multi-select filters, toggles and removes options", async ({ page }) => {
    await openStory(page, "primitives-keyboard--multi-select-demo-story");
    const input = page.getByRole("combobox", { name: "People" });
    await input.fill("gra");
    await expect(page.getByRole("option", { name: "Grace Hopper" })).toBeVisible();
    await expect(page.getByRole("option")).toHaveCount(1);
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("multi-select-value")).toHaveText("grace");

    await input.fill("");
    const remove = page.getByRole("button", { name: "Remove Grace Hopper" });
    await remove.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("multi-select-value")).toHaveText("none");
  });

  test("combobox filters and selects with the keyboard", async ({ page }) => {
    await openStory(page, "primitives-keyboard--combobox-demo-story");
    const input = page.getByRole("combobox", { name: "Recipient" });
    await input.focus();
    await page.keyboard.type("gra");
    await expect(page.getByRole("option", { name: "Grace Hopper" })).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("combobox-value")).toHaveText("grace");
  });

  test("menu opens, moves, selects and restores focus", async ({ page }) => {
    await openStory(page, "primitives-keyboard--menu-demo-story");
    const trigger = page.getByRole("button", { name: "More actions" });
    await trigger.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("menu")).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Reply" })).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("menuitem", { name: "Archive" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("menu-value")).toHaveText("archive");
    await expect(page.getByRole("menu")).toBeHidden();
    await expect(trigger).toBeFocused();
  });

  test("menu skips disabled items", async ({ page }) => {
    await openStory(page, "primitives-keyboard--menu-demo-story");
    await page.getByRole("button", { name: "More actions" }).focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("End");
    await expect(page.getByRole("menuitem", { name: "Archive" })).toBeFocused();
    await page.keyboard.press("Escape");
  });

  test("menu supports first-letter type-ahead", async ({ page }) => {
    await openStory(page, "primitives-keyboard--menu-demo-story");
    await page.getByRole("button", { name: "More actions" }).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("menuitem", { name: "Reply" })).toBeFocused();
    await page.keyboard.press("a");
    await expect(page.getByRole("menuitem", { name: "Archive" })).toBeFocused();
    await page.keyboard.press("Escape");
  });

  test("toggle reports pressed state with Enter and Space", async ({ page }) => {
    await openStory(page, "primitives-buttons--toggles");
    const bold = page.getByRole("button", { name: "Bold" });
    await bold.focus();
    await page.keyboard.press("Enter");
    await expect(bold).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("Space");
    await expect(bold).toHaveAttribute("aria-pressed", "false");
    await expect(page.getByTestId("toggle-value")).toHaveText("false:false:false");
  });

  test("grouped select moves across groups with the keyboard", async ({ page }) => {
    await openStory(page, "primitives-forms--select-groups");
    const trigger = page.getByRole("button", { name: /Move to/ });
    await trigger.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("group", { name: "System folders" })).toBeVisible();
    await page.keyboard.press("End");
    await expect(page.getByRole("option", { name: "Receipts" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("listbox")).toBeHidden();
    await expect(trigger).toBeFocused();
  });

  test("scroll area scrolls with the keyboard when focused", async ({ page }) => {
    await openStory(page, "primitives-composition--scroll-area");
    const region = page.getByRole("region", { name: "Folder list" });
    await region.focus();
    await expect
      .poll(() => region.evaluate((element) => (element as HTMLElement).scrollTop))
      .toBe(0);
    await page.keyboard.press("PageDown");
    await expect
      .poll(() => region.evaluate((element) => (element as HTMLElement).scrollTop))
      .toBeGreaterThan(0);
  });

  test("nested menu opens, traverses, closes and restores focus", async ({ page }) => {
    await openStory(page, "primitives-navigation--action-menu");
    const trigger = page.getByRole("button", { name: "Nested actions" });
    await trigger.focus();
    await page.keyboard.press("Enter");
    const rootMenu = page.getByRole("menu", { name: "Nested actions" });
    const submenuTrigger = rootMenu.getByRole("menuitem", { name: "Move to" });
    await expect(rootMenu).toBeVisible();
    await expect(submenuTrigger).toBeFocused();
    await page.keyboard.press("ArrowRight");
    const submenu = rootMenu.locator('[role="menu"][aria-labelledby]');
    await expect(submenu).toBeVisible();
    await expect(submenu.getByRole("menuitem", { name: "Inbox" })).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(submenu.getByRole("menuitem", { name: "Archive" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(submenu).toBeHidden();
    await expect(submenuTrigger).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(submenu.getByRole("menuitem", { name: "Inbox" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(rootMenu).toBeHidden();
    await expect(trigger).toBeFocused();
  });

  test("context menu opens by pointer and keyboard and restores focus", async ({ page }) => {
    await openStory(page, "primitives-navigation--action-menu");
    const region = page.getByRole("group", { name: "Message actions" });
    await region.click({ button: "right" });
    const menu = page.getByRole("menu", { name: "Message actions" });
    await expect(menu).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: "Reply" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(region).toBeFocused();

    await page.keyboard.press("Shift+F10");
    await expect(menu).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(region).toBeFocused();
  });

  test("dialog traps focus, closes on Escape and restores focus", async ({ page }) => {
    await openStory(page, "primitives-keyboard--dialog-demo-story");
    const opener = page.getByRole("button", { name: "Open dialog" });
    await opener.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Delete message" });
    await expect(dialog).toBeVisible();

    for (let index = 0; index < 4; index += 1) {
      await page.keyboard.press("Tab");
      const inside = await page.evaluate(() => document.activeElement?.closest("dialog") !== null);
      expect(inside).toBe(true);
    }

    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(opener).toBeFocused();
  });

  test("sheet opens, traps focus and restores focus on Escape", async ({ page }) => {
    await openStory(page, "primitives-keyboard--sheet-demo-story");
    const opener = page.getByRole("button", { name: "Open sheet" });
    await opener.focus();
    await page.keyboard.press("Enter");
    const sheet = page.getByRole("dialog", { name: "Message actions" });
    await expect(sheet).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(sheet).toBeHidden();
    await expect(opener).toBeFocused();
  });

  test("tooltip shows on focus and hides on Escape", async ({ page }) => {
    await openStory(page, "primitives-keyboard--tooltip-demo");
    const trigger = page.getByRole("button", { name: "Archive message" });
    await trigger.focus();
    await expect(page.getByRole("tooltip")).toBeVisible();
    await expect(trigger).toHaveAttribute("aria-describedby", /archive-description .+/);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("tooltip")).toBeHidden();
  });

  test("calendar moves by day, week, month and selects", async ({ page }) => {
    await openStory(page, "primitives-keyboard--calendar-demo-story");
    const selected = page.getByRole("button", { name: "18 Mar 2026", exact: true });
    await selected.focus();

    await page.keyboard.press("ArrowRight");
    await expect(page.getByRole("button", { name: "19 Mar 2026", exact: true })).toBeFocused();

    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("button", { name: "26 Mar 2026", exact: true })).toBeFocused();

    await page.keyboard.press("Home");
    await expect(page.getByRole("button", { name: "23 Mar 2026", exact: true })).toBeFocused();

    await page.keyboard.press("PageDown");
    await expect(page.getByRole("button", { name: "23 Apr 2026", exact: true })).toBeFocused();

    await page.keyboard.press("Enter");
    await expect(page.getByTestId("calendar-value")).toHaveText("2026-04-23");
  });

  test("a constrained calendar keeps its roving tab stop on an enabled date", async ({ page }) => {
    await openStory(page, "primitives-pickers--calendar-states");
    await expect(page.locator("[data-day][tabindex='0']:enabled")).toHaveCount(1);
    await expect(page.getByRole("button", { name: "10 Mar 2026", exact: true })).toHaveAttribute(
      "tabindex",
      "0",
    );
  });

  test("composed date-time picker resolves DST gaps in five zones", async ({ page }) => {
    const cases = [
      {
        zone: "America/New_York",
        month: 3,
        day: 8,
        hour: "02",
        expected: "2026-03-08T07:30:00.000Z",
      },
      {
        zone: "America/Los_Angeles",
        month: 3,
        day: 8,
        hour: "02",
        expected: "2026-03-08T10:30:00.000Z",
      },
      {
        zone: "Europe/London",
        month: 3,
        day: 29,
        hour: "01",
        expected: "2026-03-29T01:30:00.000Z",
      },
      {
        zone: "Europe/Berlin",
        month: 3,
        day: 29,
        hour: "02",
        expected: "2026-03-29T01:30:00.000Z",
      },
      {
        zone: "Australia/Sydney",
        month: 10,
        day: 4,
        hour: "02",
        expected: "2026-10-03T16:30:00.000Z",
      },
    ] as const;

    for (const scenario of cases) {
      await openStory(page, "primitives-pickers--date-and-time");
      const zone = page.getByRole("combobox", { name: "Time zone" });
      await zone.fill(scenario.zone);
      await expect(page.getByRole("option")).toHaveCount(1);
      await page.getByRole("option").click();

      for (let month = 3; month < scenario.month; month += 1) {
        await page.getByRole("button", { name: "Next month" }).click();
      }
      const monthLabel = scenario.month === 3 ? "Mar" : "Oct";
      const dateLabel = `${String(scenario.day)} ${monthLabel} 2026`;
      await page.getByRole("button", { name: dateLabel, exact: true }).click();
      await page.getByRole("button", { name: /^Hour:/ }).click();
      await page.getByRole("option", { name: scenario.hour, exact: true }).click();

      // The selected wall-clock time is in the spring-forward gap; the picker
      // resolves it forward according to the timezone policy and returns UTC.
      const output = page.getByTestId("datetime-value");
      await expect(output).toContainText(
        `UTC ${formatDateTime(new Date(scenario.expected), { timeZone: "UTC" })}`,
      );
      await expect(output).toContainText(scenario.zone);
    }
  });

  test("date-time presets update values", async ({ page }) => {
    await openStory(page, "primitives-pickers--date-and-time");
    const output = page.getByTestId("datetime-value");
    await page.getByRole("button", { name: "Tomorrow morning" }).click();
    await expect(output).toContainText("16 Mar 2026");
    await expect(output).toContainText("09:00");
  });

  test("date-time presets respect inclusive bounds", async ({ page }) => {
    await openStory(page, "primitives-pickers--date-and-time-bounds");
    await expect(page.getByRole("button", { name: "Later today" })).toBeEnabled();
    await expect(page.getByRole("button", { name: "Tomorrow morning" })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Next Monday" })).toBeDisabled();
  });

  test("date-time picker keeps the wall time and re-resolves when the zone changes", async ({
    page,
  }) => {
    await openStory(page, "primitives-pickers--date-and-time");
    const zone = page.getByRole("combobox", { name: "Time zone" });
    await zone.fill("America/New_York");
    await expect(page.getByRole("option")).toHaveCount(1);
    await page.getByRole("option").click();

    // The story starts at 09:30 Europe/London. 13:30Z is 09:30 in New York,
    // so the wall-clock value stays fixed while the UTC instant is re-resolved.
    const output = page.getByTestId("datetime-value");
    await expect(output).toContainText("13:30");
    await expect(output).toContainText("America/New_York");
  });

  test("calendar year quick switch is keyboard operable", async ({ page }) => {
    await openStory(page, "primitives-keyboard--calendar-demo-story");
    const year = page.getByRole("button", { name: /^Year:/ });
    await year.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("listbox", { name: "Year" })).toBeVisible();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("button", { name: /^Year: 2027/ })).toBeVisible();
  });
});
