import { describe, expect, it } from "vitest";

import {
  MAX_DRAFT_BODY_CHARS,
  dedupeRecipients,
  escapeHtml,
  formatRecipient,
  hasHeaderControlChars,
  normaliseDraftBody,
  parseRecipient,
  parseRecipientList,
  plainTextToHtml,
  recipientSummary,
  splitRecipientText,
} from "@/lib/mail/compose";
import { htmlToPlainText, sanitizeOutboundHtml } from "@/lib/mail/sanitize";
import { normaliseMessageId, replyHeaders } from "@/lib/mail/send";

describe("composer text helpers", () => {
  it("detects every header control character", () => {
    expect(hasHeaderControlChars("Subject")).toBe(false);
    expect(hasHeaderControlChars("line\nbreak")).toBe(true);
    expect(hasHeaderControlChars("nul\u0000")).toBe(true);
    expect(hasHeaderControlChars("delete\u007f")).toBe(true);
  });

  it("escapes HTML metacharacters", () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe(
      "&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;",
    );
  });

  it("turns blank and multi-paragraph plain text into safe HTML", () => {
    expect(plainTextToHtml("   ")).toBe("");
    expect(plainTextToHtml("One\nline")).toBe("<p>One<br>line</p>");
    expect(plainTextToHtml("First\n\n<b>Second</b>")).toBe(
      "<p>First</p><p>&lt;b&gt;Second&lt;/b&gt;</p>",
    );
  });

  it("normalises and truncates a draft body", () => {
    const long = "x".repeat(MAX_DRAFT_BODY_CHARS + 10);
    expect(normaliseDraftBody(long, long)).toEqual({
      bodyHtml: long.slice(0, MAX_DRAFT_BODY_CHARS),
      bodyText: long.slice(0, MAX_DRAFT_BODY_CHARS),
    });
    expect(normaliseDraftBody("<p>Hi</p>", "Hi")).toEqual({
      bodyHtml: "<p>Hi</p>",
      bodyText: "Hi",
    });
  });
});

describe("recipient helpers", () => {
  it("returns no recipient for empty or invalid fragments", () => {
    expect(parseRecipient("   ")).toBeNull();
    expect(parseRecipient("not-an-address")).toBeNull();
    expect(parseRecipient("Name <not-an-address>")).toBeNull();
  });

  it("strips a trailing separator and normalises the address", () => {
    expect(parseRecipient("Ada@Example.com,")).toEqual({
      address: "ada@example.com",
      name: null,
    });
  });

  it("keeps commas in quoted names and across angle brackets", () => {
    expect(splitRecipientText('"Lovelace, Ada" <ada@example.com>, grace@example.com')).toEqual([
      '"Lovelace, Ada" <ada@example.com>',
      "grace@example.com",
    ]);
    expect(splitRecipientText("a@example.com\nb@example.com;c@example.com")).toEqual([
      "a@example.com",
      "b@example.com",
      "c@example.com",
    ]);
    expect(splitRecipientText("   ")).toEqual([]);
  });

  it("deduplicates addresses case-insensitively and formats them", () => {
    const recipients = dedupeRecipients([
      { address: "Ada@example.com", name: "Ada" },
      { address: "ada@EXAMPLE.com", name: "Duplicate" },
      { address: "grace@example.com", name: null },
    ]);
    expect(recipients).toEqual([
      { address: "Ada@example.com", name: "Ada" },
      { address: "grace@example.com", name: null },
    ]);
    const [first, second] = recipients;
    if (!first || !second) throw new Error("Expected two recipients");
    expect(formatRecipient(first)).toBe("Ada <Ada@example.com>");
    expect(formatRecipient(second)).toBe("grace@example.com");
    expect(recipientSummary(recipients)).toEqual(["Ada@example.com", "grace@example.com"]);
  });

  it("drops invalid fragments from a pasted list", () => {
    expect(parseRecipientList("a@example.com, nope, A@example.com")).toEqual({
      recipients: [{ address: "a@example.com", name: null }],
      invalid: ["nope"],
    });
  });
});

describe("message id and threading helpers", () => {
  it("normalises only bracketed message ids", () => {
    expect(normaliseMessageId(null)).toBeNull();
    expect(normaliseMessageId("   ")).toBeNull();
    expect(normaliseMessageId("plain@example.com")).toBeNull();
    expect(normaliseMessageId("<id@example.com>")).toBe("<id@example.com>");
    expect(normaliseMessageId(`<${"x".repeat(520)}@example.com>`)).toBeNull();
  });

  it("returns no threading headers without a parent", () => {
    expect(replyHeaders(null)).toEqual({ inReplyTo: null, references: [] });
    expect(
      replyHeaders({ messageIdHeader: "invalid", referencesHeader: ["<a@example.com>"] }),
    ).toEqual({ inReplyTo: null, references: [] });
  });

  it("adds the parent exactly once and preserves its earlier chain", () => {
    expect(
      replyHeaders({
        messageIdHeader: "<parent@example.com>",
        referencesHeader: ["<root@example.com>", "<parent@example.com>", "<root@example.com>", ""],
      }),
    ).toEqual({
      inReplyTo: "<parent@example.com>",
      references: ["<root@example.com>", "<parent@example.com>"],
    });
  });

  it("caps a long thread and still appends the parent", () => {
    const references = Array.from({ length: 60 }, (_, index) => `<${String(index)}@example.com>`);
    const result = replyHeaders({
      messageIdHeader: "<parent@example.com>",
      referencesHeader: references,
    });
    expect(result.references).toHaveLength(50);
    expect(result.references.at(-1)).toBe("<parent@example.com>");
  });
});

describe("outbound HTML sanitising", () => {
  it("removes scripts, forms, event handlers and unsafe URLs", () => {
    const html = sanitizeOutboundHtml(`
      <p onclick="steal()">Hello<script>alert(1)</script></p>
      <form action="https://evil.example"><input></form>
      <a href="javascript:alert(1)">bad</a>
      <a href="https://example.com/path" title="Safe">good</a>
      <img src="data:image/png;base64,AAAA" alt="inline">
      <img src="https://images.example.com/pixel.png" alt="Remote">
    `);
    expect(html).not.toContain("script");
    expect(html).not.toContain("onclick");
    expect(html).not.toContain("<form");
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("data:image");
    expect(html).toContain('href="https://example.com/path"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('src="https://images.example.com/pixel.png"');
    expect(html).toContain('alt="Remote"');
  });

  it("drops credential-bearing links", () => {
    const html = sanitizeOutboundHtml(
      '<a href="https://user:pass@example.com">x</a><img src="https://images.example.com/a.png" alt="ok">',
    );
    expect(html).not.toContain("user:pass");
    expect(html).toContain("images.example.com/a.png");
  });
});

describe("plain-text fallback", () => {
  it("keeps lists, line breaks and common entities readable", () => {
    const text = htmlToPlainText(
      "<p>Hello&nbsp;world</p><ul><li>One</li><li>Two</li></ul><p>&lt;tag&gt; &amp; &#65; &#x42;</p>",
    );
    expect(text).toContain("Hello world");
    expect(text).toContain("• One");
    expect(text).toContain("• Two");
    expect(text).toContain("<tag> & A B");
  });

  it("collapses extra blank lines and drops unknown entities", () => {
    expect(htmlToPlainText("<p>a</p><br><br><br><p>b</p>&unknown;")).toBe("a\n\nb\n&unknown;");
  });
});
