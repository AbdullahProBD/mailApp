import { describe, expect, it } from "vitest";

import { summariseHtml } from "@/lib/signatures/signatures";
import { extractTemplateVariables } from "@/lib/templates/templates";

describe("signature summaries", () => {
  it("strips tags and decodes entities exactly once", () => {
    expect(summariseHtml("<p>Hello &amp; welcome</p>")).toBe("Hello & welcome");
    expect(summariseHtml("<p>One&nbsp;two</p>")).toBe("One two");
    // A double-escaped tag must not become live-looking markup.
    expect(summariseHtml("&amp;lt;script&amp;gt;")).toBe("&lt;script&gt;");
  });

  it("truncates long summaries", () => {
    const summary = summariseHtml(`<p>${"a".repeat(200)}</p>`, 20);
    expect(summary).toHaveLength(20);
    expect(summary.endsWith("…")).toBe(true);
  });
});

describe("template variables", () => {
  it("extracts unique variables in first-appearance order", () => {
    expect(
      extractTemplateVariables(
        "Hello {{name}}",
        "<p>{{name}} from {{company}}</p>",
        "Plain {{ company }} and {{first_name}}",
      ),
    ).toEqual(["name", "company", "first_name"]);
  });

  it("ignores malformed or empty placeholders", () => {
    expect(extractTemplateVariables("{{}}", "{{ too long ".padEnd(60), "{{valid}}")).toEqual([
      "valid",
    ]);
  });
});
