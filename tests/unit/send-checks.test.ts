import { describe, expect, it } from "vitest";

import type { DraftRecipient } from "@/lib/mail/compose";
import { checkSend, LARGE_RECIPIENT_THRESHOLD, type SendCheckInput } from "@/lib/mail/send-checks";

function recipients(count: number, prefix = "person"): DraftRecipient[] {
  return Array.from({ length: count }, (_, index) => ({
    address: `${prefix}${String(index)}@example.com`,
    name: null,
  }));
}

function input(overrides: Partial<SendCheckInput> = {}): SendCheckInput {
  return {
    subject: "Project update",
    bodyHtml: "<p>Here is the summary you asked for.</p>",
    bodyText: "Here is the summary you asked for.",
    to: recipients(1),
    cc: [],
    bcc: [],
    attachmentCount: 0,
    ...overrides,
  };
}

function warningsFor(overrides: Partial<SendCheckInput>) {
  return checkSend(input(overrides)).warnings;
}

describe("pre-send checks", () => {
  it("returns no warnings for a complete message", () => {
    expect(checkSend(input())).toEqual({
      recipientCount: 1,
      hardError: null,
      warnings: [],
    });
  });

  it("warns about a missing or whitespace-only subject", () => {
    expect(warningsFor({ subject: "" })).toContain("missing-subject");
    expect(warningsFor({ subject: "   \n\t" })).toContain("missing-subject");
    expect(warningsFor({ subject: "Re: update" })).not.toContain("missing-subject");
  });

  it("detects every attachment word case-insensitively", () => {
    for (const phrase of [
      "I attach the invoice.",
      "Please find the ATTACHED file.",
      "The attachment is in the shared drive.",
      "The documents enclosed with this note.",
      "Enclosing the signed contract.",
      "See the enclosures.",
    ]) {
      expect(warningsFor({ bodyText: phrase, bodyHtml: "" }), phrase).toContain(
        "attachment-mentioned",
      );
    }
  });

  it("suppresses quoted plain-text lines so a quoted reply does not trigger", () => {
    const quotes = [
      "> Please find the attached file.\nThanks, see you tomorrow.",
      ">> The attachment is in the shared drive.",
      "   > old thread: attached below\n\nNew reply without the word.",
      "> attach\n> enclosed\nNo warning should come from these lines.",
    ];
    for (const bodyText of quotes) {
      expect(warningsFor({ bodyText, bodyHtml: "" }), bodyText).not.toContain(
        "attachment-mentioned",
      );
    }
  });

  it("suppresses TipTap blockquotes, including nested quotes", () => {
    expect(
      warningsFor({
        bodyText: "Thanks\nPlease find the attached file.",
        bodyHtml: "<p>Thanks</p><blockquote><p>Please find the attached file.</p></blockquote>",
      }),
    ).not.toContain("attachment-mentioned");

    expect(
      warningsFor({
        bodyText: "Thanks\nI attach the old note.",
        bodyHtml:
          "<blockquote><p>Outer</p><blockquote><p>I attach the old note.</p></blockquote></blockquote><p>Thanks</p>",
      }),
    ).not.toContain("attachment-mentioned");
  });

  it("still warns when the attachment mention is outside the quote", () => {
    expect(
      warningsFor({
        bodyText: "Please find the attached file.\nOld quoted text.",
        bodyHtml:
          "<p>Please find the attached file.</p><blockquote><p>Old quoted text.</p></blockquote>",
      }),
    ).toContain("attachment-mentioned");
  });

  it("ignores lookalike words such as detached and unattached", () => {
    for (const bodyText of [
      "The detached garage is not part of the sale.",
      "An unattached receipt was in the envelope.",
      "We reattached the label after printing.",
    ]) {
      expect(warningsFor({ bodyText, bodyHtml: "" }), bodyText).not.toContain(
        "attachment-mentioned",
      );
    }
  });

  it("suppresses the attachment warning when a file is attached", () => {
    expect(
      warningsFor({
        bodyText: "Please find the attached file.",
        bodyHtml: "<p>Please find the attached file.</p>",
        attachmentCount: 1,
      }),
    ).not.toContain("attachment-mentioned");
  });

  it("falls back to HTML when the plain-text body is empty", () => {
    expect(
      warningsFor({
        bodyText: "   ",
        bodyHtml: "<p>Please find the <strong>attached</strong> file.</p>",
      }),
    ).toContain("attachment-mentioned");
  });

  it("warns only when both bodies are effectively empty", () => {
    for (const empty of [
      { bodyText: "", bodyHtml: "" },
      { bodyText: "  \n\t", bodyHtml: "<p></p>" },
      { bodyText: "", bodyHtml: "<p><br></p><p>&nbsp;</p>" },
      { bodyText: "", bodyHtml: "<p>&#160;</p><p>&#xA0;</p>" },
      { bodyText: "", bodyHtml: "<!-- comment --><div>   </div>" },
      { bodyText: "", bodyHtml: "<br/><br />" },
      { bodyText: "", bodyHtml: "<p></p><!-- unterminated" },
    ]) {
      expect(warningsFor(empty)).toContain("empty-body");
    }

    expect(warningsFor({ bodyText: "Hi", bodyHtml: "" })).not.toContain("empty-body");
    expect(warningsFor({ bodyText: "", bodyHtml: "<p>Hi</p>" })).not.toContain("empty-body");
    expect(warningsFor({ bodyText: "", bodyHtml: '<p><img src="cid:x"></p>' })).not.toContain(
      "empty-body",
    );
  });

  it("confirms only above the large-recipient threshold across all fields", () => {
    const atThreshold = Math.floor(LARGE_RECIPIENT_THRESHOLD / 2);
    expect(
      warningsFor({
        to: recipients(atThreshold, "to"),
        cc: recipients(LARGE_RECIPIENT_THRESHOLD - atThreshold, "cc"),
      }),
    ).not.toContain("large-recipient-list");

    expect(
      warningsFor({
        to: recipients(LARGE_RECIPIENT_THRESHOLD, "to"),
        bcc: recipients(1, "bcc"),
      }),
    ).toContain("large-recipient-list");
  });

  it("keeps recipient-required a hard error", () => {
    const result = checkSend(
      input({
        to: [],
        cc: [],
        bcc: [],
      }),
    );
    expect(result.hardError).toBe("recipients-required");
    expect(result.recipientCount).toBe(0);
    // There is no warning key that could turn this into a confirmation.
    expect(result.warnings).not.toContain("large-recipient-list");
  });

  it("returns every warning in stable order", () => {
    const result = checkSend({
      subject: "",
      bodyHtml: "",
      bodyText: "",
      to: recipients(LARGE_RECIPIENT_THRESHOLD + 1),
      cc: [],
      bcc: [],
      attachmentCount: 0,
    });
    expect(result.warnings).toEqual(["missing-subject", "empty-body", "large-recipient-list"]);
  });
});
