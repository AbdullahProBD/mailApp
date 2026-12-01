import { describe, expect, it } from "vitest";

import {
  assessAuthentication,
  firstAuthenticationResultsHeader,
  parseAuthenticationResults,
} from "@/lib/mail/authentication";
import { createImageProxyPath, verifyImageProxyToken } from "@/lib/mail/image-proxy";
import { createLinkConfirmationPath, verifyLinkConfirmationToken } from "@/lib/mail/link-token";
import {
  assessExternalLink,
  assertPublicRemoteUrl,
  isBlockedHostname,
  isBlockedIpAddress,
} from "@/lib/mail/remote-url";
import {
  buildReaderDocument,
  estimateReaderHeight,
  sanitizeMessageHtml,
  textMessageToHtml,
} from "@/lib/mail/sanitize";

const linkUrl = (raw: string) => createLinkConfirmationPath(raw, null);
const sanitizeOptions = {
  loadImages: false,
  imageUrl: createImageProxyPath,
  linkUrl,
};

function sanitize(html: string, loadImages = false) {
  return sanitizeMessageHtml(html, { ...sanitizeOptions, loadImages });
}

describe("authentication results", () => {
  it("parses a Gmail Authentication-Results header", () => {
    const header =
      "mx.google.com;\n" +
      " spf=pass (google.com: domain of alice@example.com designates 203.0.113.5 as permitted sender) smtp.mailfrom=alice@example.com;\n" +
      " dkim=pass header.i=@example.com header.s=selector;\n" +
      " dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=example.com";
    expect(parseAuthenticationResults(header)).toEqual({
      spf: "pass",
      dkim: "pass",
      dmarc: "pass",
    });
  });

  it("treats one passing DKIM signature as pass", () => {
    const header = "mx.example; dkim=fail header.i=@a; dkim=pass header.i=@b; spf=pass; dmarc=pass";
    expect(parseAuthenticationResults(header).dkim).toBe("pass");
  });

  it("ignores a forged later header", () => {
    const values = [
      "mx.example; spf=pass; dkim=pass; dmarc=pass",
      "evil.example; spf=fail; dkim=fail; dmarc=fail",
    ];
    expect(firstAuthenticationResultsHeader(values)).toContain("mx.example");
    expect(parseAuthenticationResults(values)).toEqual({
      spf: "pass",
      dkim: "pass",
      dmarc: "pass",
    });
  });

  it("warns on a DMARC failure even when DKIM passed", () => {
    const result = assessAuthentication({ spf: "fail", dkim: "pass", dmarc: "fail" });
    expect(result.risk).toBe("danger");
    expect(result.detail).toContain("DMARC fail");
  });

  it("warns when only SPF soft-fails", () => {
    expect(assessAuthentication({ spf: "softfail", dkim: null, dmarc: "none" }).risk).toBe(
      "warning",
    );
  });

  it("does not claim verification when no results were provided", () => {
    const result = assessAuthentication({ spf: null, dkim: null, dmarc: null });
    expect(result.risk).toBe("unknown");
  });

  it("treats a reported phishing message as dangerous", () => {
    const result = assessAuthentication({ spf: "pass", dkim: "pass", dmarc: "pass" }, true);
    expect(result.risk).toBe("danger");
  });
});

describe("message sanitizer", () => {
  const payloads = [
    "<script>alert(1)</script><p>Hello</p>",
    "<img src=x onerror=alert(1)>",
    '<a href="javascript:alert(1)">Click</a>',
    "<svg onload=alert(1)><circle r=10 /></svg>",
    '<iframe src="https://evil.example"></iframe>',
    '<form action="https://evil.example"><input name=x></form>',
    '<meta http-equiv="refresh" content="0;url=https://evil.example">',
    '<base href="https://evil.example/">',
    "<style>@import url(https://evil.example/x.css);</style>",
    '<p style="background:url(https://evil.example/x)">Styled</p>',
    '<a href="https://example.com" onclick="alert(1)">Safe</a>',
    "<math><mtext><table><mglyph><style><img src=x onerror=alert(1)>",
  ];

  for (const payload of payloads) {
    it(`removes active content: ${payload.slice(0, 48)}`, () => {
      const result = sanitize(payload);
      const html = result.html.toLowerCase();
      expect(html).not.toContain("<script");
      expect(html).not.toContain("onerror");
      expect(html).not.toContain("onclick");
      expect(html).not.toContain("javascript:");
      expect(html).not.toContain("<iframe");
      expect(html).not.toContain("<form");
      expect(html).not.toContain("<meta");
      expect(html).not.toContain("<base");
      expect(html).not.toContain("<svg");
      expect(html).not.toContain("<math");
      expect(html).not.toContain("url(");
    });
  }

  it("blocks remote images unless the reader allows them", () => {
    const image = '<p>Hello</p><img src="https://tracker.example/pixel.gif" alt="Logo" width="10">';
    const blocked = sanitize(image);
    expect(blocked.imageCount).toBe(1);
    expect(blocked.blockedImageCount).toBe(1);
    expect(blocked.remoteHosts).toEqual(["tracker.example"]);
    expect(blocked.html).not.toContain("src=");
    expect(blocked.html).not.toContain("<img");
    expect(blocked.html).not.toContain("tracker.example");

    const allowed = sanitize(image, true);
    expect(allowed.blockedImageCount).toBe(0);
    expect(allowed.html).toContain("/api/mail/images?t=");
    expect(allowed.html).not.toContain("tracker.example");
  });

  it("routes links through the confirmation page", () => {
    const result = sanitize('<a href="https://example.com/path?q=1">Open</a>');
    expect(result.html).toContain("/mail/link?t=");
    expect(result.html).toContain('target="_top"');
    expect(result.html).toContain('rel="nofollow noopener noreferrer"');
  });

  it("keeps safe inline styling and drops positioning", () => {
    const result = sanitize('<p style="color: red; position: fixed; font-weight: 600">Text</p>');
    expect(result.html).toContain("color:red");
    expect(result.html).toContain("font-weight:600");
    expect(result.html).not.toContain("position");
  });

  it("escapes a plain-text body and linkifies real URLs", () => {
    const html = textMessageToHtml("Hello <boss>\nhttps://example.com/path.", linkUrl);
    expect(html).toContain("&lt;boss&gt;");
    expect(html).toContain("<br />");
    expect(html).toContain("/mail/link?t=");
    expect(html).toContain("https://example.com/path</a>.");
  });

  it("estimates a bounded iframe height from content", () => {
    expect(estimateReaderHeight("<p>Hi</p>")).toBeGreaterThanOrEqual(180);
    expect(estimateReaderHeight(`<p>${"word ".repeat(4000)}</p>`)).toBeLessThanOrEqual(640);
    expect(estimateReaderHeight(`<p>${"word ".repeat(4000)}</p>`)).toBeGreaterThan(
      estimateReaderHeight("<p>Hi</p>"),
    );
  });

  it("wraps a document in a strict CSP", () => {
    const document = buildReaderDocument("<p>Hello</p>");
    expect(document).toContain('http-equiv="Content-Security-Policy"');
    expect(document).toContain("default-src 'none'");
    expect(document).not.toContain("script-src");
    expect(document).toContain("prefers-color-scheme: dark");
  });
});

describe("remote URL guards", () => {
  it("blocks private, loopback and link-local IP literals", () => {
    for (const address of [
      "127.0.0.1",
      "10.0.0.1",
      "172.16.4.1",
      "192.168.1.1",
      "169.254.1.1",
      "100.64.0.1",
      "0.0.0.0",
      "224.0.0.1",
      "::1",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "ff02::1",
      "::ffff:127.0.0.1",
      "2002:7f00:1::1",
      "2001:0:4136:e378:8000:63bf:3fff:fdd2",
      "64:ff9b::192.168.1.1",
    ]) {
      expect(isBlockedIpAddress(address), address).toBe(true);
    }
  });

  it("allows public IPv4 and IPv6 addresses", () => {
    expect(isBlockedIpAddress("8.8.8.8")).toBe(false);
    expect(isBlockedIpAddress("1.1.1.1")).toBe(false);
    expect(isBlockedIpAddress("2606:4700:4700::1111")).toBe(false);
  });

  it("rejects a hostname that resolves to a private address", async () => {
    await expect(
      assertPublicRemoteUrl("https://images.example/x.png", () =>
        Promise.resolve([{ address: "192.168.1.5", family: 4 }]),
      ),
    ).rejects.toThrow(/local or private/u);
  });

  it("rejects credentials, localhost and unsupported schemes", async () => {
    const lookup = () => Promise.resolve([{ address: "1.1.1.1", family: 4 }]);
    await expect(assertPublicRemoteUrl("https://user:pass@example.com", lookup)).rejects.toThrow();
    await expect(assertPublicRemoteUrl("http://localhost/x", lookup)).rejects.toThrow();
    await expect(assertPublicRemoteUrl("ftp://example.com/x", lookup)).rejects.toThrow();
    await expect(assertPublicRemoteUrl("https://example.com:8080/x", lookup)).rejects.toThrow();
  });

  it("accepts a public hostname", async () => {
    const lookup = () => Promise.resolve([{ address: "1.1.1.1", family: 4 }]);
    await expect(
      assertPublicRemoteUrl("https://images.example/x.png", lookup),
    ).resolves.toBeInstanceOf(URL);
  });

  it("warns about lookalike and insecure links", () => {
    const result = assessExternalLink("http://xn--pple-43d.com:8443/path");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.link.warnings.length).toBeGreaterThanOrEqual(2);
    expect(result.link.host).toBe("xn--pple-43d.com");
  });

  it("rejects active and disguised link schemes", () => {
    expect(assessExternalLink("javascript:alert(1)").ok).toBe(false);
    expect(assessExternalLink("data:text/html,<script>alert(1)</script>").ok).toBe(false);
    expect(assessExternalLink("https://user:pass@example.com").ok).toBe(false);
  });

  it("accepts mailto links as email links", () => {
    const result = assessExternalLink("mailto:alice@example.com");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.link.kind).toBe("email");
  });
});

describe("signed link confirmation", () => {
  it("round-trips a signed destination and binds the message", () => {
    const path = createLinkConfirmationPath(
      "https://accounts.example/verify?token=secret",
      "3054cd8d-e896-4ec0-9276-b7b5204beb73",
    );
    expect(path).not.toBeNull();
    const url = new URL(path ?? "", "https://mail.example.com");
    const token = url.searchParams.get("t");
    const signature = url.searchParams.get("s");
    const verified = verifyLinkConfirmationToken(token, signature);
    expect(verified?.link.href).toBe("https://accounts.example/verify?token=secret");
    expect(verified?.messageId).toBe("3054cd8d-e896-4ec0-9276-b7b5204beb73");
    expect(verifyLinkConfirmationToken(token, "A".repeat(43))).toBeNull();
  });

  it("expires old link tokens", () => {
    const path = createLinkConfirmationPath("https://example.com", null);
    const url = new URL(path ?? "", "https://mail.example.com");
    const token = url.searchParams.get("t");
    const signature = url.searchParams.get("s");
    expect(verifyLinkConfirmationToken(token, signature)).not.toBeNull();
    expect(
      verifyLinkConfirmationToken(token, signature, new Date(Date.now() + 25 * 60 * 60 * 1000)),
    ).toBeNull();
  });

  it("refuses invalid destinations and malformed message ids", () => {
    expect(createLinkConfirmationPath("javascript:alert(1)", null)).toBeNull();
    expect(createLinkConfirmationPath("https://example.com", "not-a-uuid")).toBeNull();
  });
});

describe("signed image proxy", () => {
  it("round-trips a signed URL and rejects tampering", () => {
    const path = createImageProxyPath("https://images.example/pixel.gif?x=1");
    expect(path).not.toBeNull();
    const url = new URL(path ?? "", "https://mail.example.com");
    const token = url.searchParams.get("t");
    const signature = url.searchParams.get("s");
    expect(verifyImageProxyToken(token, signature)).toBe("https://images.example/pixel.gif?x=1");
    expect(verifyImageProxyToken(token, "A".repeat(43))).toBeNull();
    expect(verifyImageProxyToken(null, signature)).toBeNull();
  });

  it("refuses non-web schemes and oversized URLs", () => {
    expect(createImageProxyPath("javascript:alert(1)")).toBeNull();
    expect(createImageProxyPath(`https://example.com/${"a".repeat(5000)}`)).toBeNull();
  });
});

describe("parser and sanitizer edge cases", () => {
  it("returns empty results for missing, blank and unknown headers", () => {
    expect(parseAuthenticationResults(null)).toEqual({ spf: null, dkim: null, dmarc: null });
    expect(parseAuthenticationResults("   ")).toEqual({ spf: null, dkim: null, dmarc: null });
    expect(firstAuthenticationResultsHeader([])).toBeNull();
    expect(parseAuthenticationResults("mx.example; x-spf=pass; spf=madeup")).toEqual({
      spf: null,
      dkim: null,
      dmarc: null,
    });
  });

  it("warns for a DKIM failure and a DMARC soft failure", () => {
    expect(assessAuthentication({ spf: "pass", dkim: "fail", dmarc: "pass" }).risk).toBe("warning");
    expect(assessAuthentication({ spf: "pass", dkim: "pass", dmarc: "temperror" }).risk).toBe(
      "warning",
    );
  });

  it("drops relative and unsupported image sources", () => {
    expect(sanitize('<img src="/relative.png" alt="Relative">').html).not.toContain("<img");
    expect(sanitize('<img src="data:image/png;base64,AAAA">').html).not.toContain("<img");
    const noProxy = sanitizeMessageHtml('<img src="https://images.example/x.png">', {
      ...sanitizeOptions,
      loadImages: true,
      imageUrl: () => null,
    });
    expect(noProxy.html).not.toContain("<img");
  });

  it("drops links without a usable destination", () => {
    expect(sanitize("<a>No href</a>").html).not.toContain("<a");
    const noLink = textMessageToHtml("https://example.com", () => null);
    expect(noLink).not.toContain("<a");
  });

  it("handles empty content and missing link tokens", () => {
    expect(estimateReaderHeight("")).toBeGreaterThanOrEqual(180);
    expect(verifyLinkConfirmationToken(null, null)).toBeNull();
    expect(verifyLinkConfirmationToken("not a token!", "A".repeat(43))).toBeNull();
    expect(verifyLinkConfirmationToken("abc", "short")).toBeNull();
  });
});

describe("remote URL edge cases", () => {
  it("rejects blank, oversized, invalid and address-only links", () => {
    expect(assessExternalLink("").ok).toBe(false);
    expect(assessExternalLink("not a url").ok).toBe(false);
    expect(assessExternalLink("mailto:").ok).toBe(false);
    expect(assessExternalLink(`https://example.com/${"a".repeat(5000)}`).ok).toBe(false);
  });

  it("classifies local hostnames and malformed addresses", () => {
    expect(isBlockedHostname("localhost")).toBe(true);
    expect(isBlockedHostname("printer.local")).toBe(true);
    expect(isBlockedHostname("mail.example.com")).toBe(false);
    expect(isBlockedIpAddress("not-an-ip")).toBe(true);
    expect(isBlockedIpAddress("999.1.1.1")).toBe(true);
    expect(isBlockedIpAddress("::gg")).toBe(true);
  });

  it("fails closed when DNS throws or returns no answers", async () => {
    await expect(
      assertPublicRemoteUrl("https://images.example/x.png", () =>
        Promise.reject(new Error("dns down")),
      ),
    ).rejects.toThrow(/could not be resolved/u);
    await expect(
      assertPublicRemoteUrl("https://images.example/x.png", () => Promise.resolve([])),
    ).rejects.toThrow(/could not be resolved/u);
    await expect(assertPublicRemoteUrl("not a url", () => Promise.resolve([]))).rejects.toThrow();
  });
});
