import { describe, expect, it } from "vitest";

import { summarizeRecipients } from "@/lib/mail/scheduled";

describe("summarizeRecipients", () => {
  it("lists every address when the list is short", () => {
    expect(summarizeRecipients(["ada@example.com"])).toBe("ada@example.com");
    expect(summarizeRecipients(["ada@example.com", "bob@example.com"])).toBe(
      "ada@example.com, bob@example.com",
    );
  });

  it("collapses the remainder with a count", () => {
    expect(
      summarizeRecipients([
        "ada@example.com",
        "bob@example.com",
        "cy@example.com",
        "dee@example.com",
      ]),
    ).toBe("ada@example.com, bob@example.com, cy@example.com +1 more");
  });

  it("handles an empty list and a custom limit", () => {
    expect(summarizeRecipients([])).toBe("No recipients");
    expect(summarizeRecipients(["a@example.com", "b@example.com"], 1)).toBe(
      "a@example.com +1 more",
    );
  });
});
