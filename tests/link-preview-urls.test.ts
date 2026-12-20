import { describe, expect, it } from "vitest";
import {
  MAX_LINKS_PER_MESSAGE,
  MAX_PREVIEWS_PER_MESSAGE,
  decodeStoredEntities,
  getPreviewCandidates,
  isSafeHttpUrl,
  splitMessageLinks,
} from "@/lib/link-preview/urls";

function links(text: string) {
  return splitMessageLinks(text).filter((s) => s.type === "link");
}

describe("decodeStoredEntities", () => {
  it("decodes only the five entities produced by sanitizeInput", () => {
    expect(decodeStoredEntities("a &amp; b &lt;c&gt; &quot;d&quot; &#x27;e&#x27;")).toBe(
      "a & b <c> \"d\" 'e'",
    );
    expect(decodeStoredEntities("&nbsp; &#39; &copy;")).toBe("&nbsp; &#39; &copy;");
  });
});

describe("isSafeHttpUrl", () => {
  it("accepts http and https URLs with a host", () => {
    expect(isSafeHttpUrl("http://example.com")).toBe(true);
    expect(isSafeHttpUrl("https://example.com/path?q=1#x")).toBe(true);
  });

  it("rejects other protocols and relative URLs", () => {
    for (const url of [
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/passwd",
      "ftp://example.com/file",
      "vbscript:msgbox(1)",
      "/relative/path",
      "example.com",
      "//example.com/x",
      "",
    ]) {
      expect(isSafeHttpUrl(url), url).toBe(false);
    }
  });

  it("rejects credentials in the URL", () => {
    expect(isSafeHttpUrl("https://user:pass@example.com/")).toBe(false);
    expect(isSafeHttpUrl("https://user@example.com/")).toBe(false);
  });

  it("rejects URLs longer than 2048 characters", () => {
    const base = "https://example.com/";
    expect(isSafeHttpUrl(base + "a".repeat(2048 - base.length))).toBe(true);
    expect(isSafeHttpUrl(base + "a".repeat(2049 - base.length))).toBe(false);
  });
});

describe("splitMessageLinks", () => {
  it("returns a single text segment when there are no links", () => {
    expect(splitMessageLinks("just text")).toEqual([{ type: "text", value: "just text" }]);
  });

  it("detects http and https URLs between text", () => {
    expect(splitMessageLinks("see http://a.com and https://b.org/x ok")).toEqual([
      { type: "text", value: "see " },
      { type: "link", value: "http://a.com", href: "http://a.com/" },
      { type: "text", value: " and " },
      { type: "link", value: "https://b.org/x", href: "https://b.org/x" },
      { type: "text", value: " ok" },
    ]);
  });

  it("strips trailing punctuation", () => {
    expect(links("Go to https://a.com/page. Or https://b.com/x?, https://c.com!")).toEqual([
      { type: "link", value: "https://a.com/page", href: "https://a.com/page" },
      { type: "link", value: "https://b.com/x", href: "https://b.com/x" },
      { type: "link", value: "https://c.com", href: "https://c.com/" },
    ]);
  });

  it("keeps balanced parentheses and drops unbalanced closers", () => {
    expect(links("(see https://en.wikipedia.org/wiki/Foo_(bar))")[0]).toMatchObject({
      value: "https://en.wikipedia.org/wiki/Foo_(bar)",
    });
    expect(links("[https://a.com/x]")[0]).toMatchObject({ value: "https://a.com/x" });
    expect(links("{https://a.com/x}.")[0]).toMatchObject({ value: "https://a.com/x" });
    expect(links("&#x27;https://a.com/x&#x27;")[0]).toMatchObject({ value: "https://a.com/x" });
  });

  it("stops at raw and escaped angle brackets and quotes", () => {
    expect(links("<https://a.com/x>")[0]).toMatchObject({ value: "https://a.com/x" });
    expect(links("&lt;https://a.com/x&gt;")[0]).toMatchObject({ value: "https://a.com/x" });
    expect(links("&quot;https://a.com/x&quot;")[0]).toMatchObject({ value: "https://a.com/x" });
  });

  it("decodes &amp; for the href and keeps the displayed value", () => {
    expect(links("https://a.com/?x=1&amp;y=2")).toEqual([
      { type: "link", value: "https://a.com/?x=1&amp;y=2", href: "https://a.com/?x=1&y=2" },
    ]);
  });

  it("never links javascript:, data:, file: or relative URLs", () => {
    for (const text of [
      "javascript:alert(1)",
      "data:text/html;base64,PHNjcmlwdD4=",
      "file:///etc/passwd",
      "/relative/path",
      "click javascript:alert('https://x')",
    ]) {
      const result = splitMessageLinks(text);
      if (text.includes("https://x")) {
        // Only the embedded https URL may become a link, never the javascript: scheme.
        expect(result.filter((s) => s.type === "link").every((s) => s.type === "link" && s.href.startsWith("https:"))).toBe(true);
      } else {
        expect(result).toEqual([{ type: "text", value: text }]);
      }
    }
  });

  it("keeps URLs with credentials as text", () => {
    expect(splitMessageLinks("https://user:pw@a.com/")).toEqual([
      { type: "text", value: "https://user:pw@a.com/" },
    ]);
  });

  it("keeps very long URLs as text", () => {
    const longUrl = "https://a.com/" + "x".repeat(3000);
    expect(splitMessageLinks(longUrl)).toEqual([{ type: "text", value: longUrl }]);
  });

  it("links at most 20 URLs per message", () => {
    const text = Array.from({ length: 25 }, (_, i) => `https://a.com/${i}`).join(" ");
    const result = splitMessageLinks(text);
    expect(result.filter((s) => s.type === "link")).toHaveLength(MAX_LINKS_PER_MESSAGE);
    expect(result.map((s) => s.value).join("")).toBe(text);
    expect(result[result.length - 1]).toEqual({
      type: "text",
      value: " " + Array.from({ length: 5 }, (_, i) => `https://a.com/${i + 20}`).join(" "),
    });
  });

  it("round-trips the original text", () => {
    const text = "a https://a.com/(x)), b &lt;https://b.com&gt; c";
    expect(splitMessageLinks(text).map((s) => s.value).join("")).toBe(text);
  });
});

describe("getPreviewCandidates", () => {
  it("returns only the first safe unique URL", () => {
    expect(MAX_PREVIEWS_PER_MESSAGE).toBe(1);
    expect(
      getPreviewCandidates("javascript:x https://user:p@a.com https://b.com/1 https://c.com/2"),
    ).toEqual(["https://b.com/1"]);
  });

  it("returns nothing for messages without safe URLs", () => {
    expect(getPreviewCandidates("no links here data:text/plain,hi")).toEqual([]);
  });
});
