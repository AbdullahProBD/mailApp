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
      await page.getByRole("option", { name: scenario.zone, exact: true }).click();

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

  test("date-time picker keeps the wall time and re-resolves when the zone changes", async ({
    page,
  }) => {
    await openStory(page, "primitives-pickers--date-and-time");
    await page.getByRole("combobox", { name: "Time zone" }).fill("America/New_York");
    await page.getByRole("option", { name: "America/New_York", exact: true }).click();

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
