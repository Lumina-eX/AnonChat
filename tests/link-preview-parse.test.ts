// @vitest-environment node
import { describe, expect, it } from "vitest";
import { decodeHtmlEntities, parseMetadata } from "@/lib/link-preview/parse-metadata";

const BASE = "https://example.com/articles/1";

function page(head: string, body = "") {
  return `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;
}

describe("parseMetadata", () => {
  it("prefers og over twitter over title and meta description", () => {
    const html = page(`
      <title>Plain title</title>
      <meta name="description" content="Plain description">
      <meta name="twitter:title" content="Twitter title">
      <meta name="twitter:description" content="Twitter description">
      <meta property="og:title" content="OG title">
      <meta property="og:description" content="OG description">
      <meta property="og:site_name" content="Example">
    `);
    expect(parseMetadata(html, BASE)).toEqual({
      status: "ok",
      metadata: { title: "OG title", description: "OG description", siteName: "Example" },
    });
  });

  it("falls back to twitter, then to title and meta description", () => {
    expect(
      parseMetadata(
        page(`<title>T</title><meta name="twitter:title" content="TW"><meta name="description" content="D">`),
        BASE,
      ),
    ).toEqual({ status: "ok", metadata: { title: "TW", description: "D" } });
    expect(parseMetadata(page(`<title> Only   title </title>`), BASE)).toEqual({
      status: "ok",
      metadata: { title: "Only title" },
    });
  });

  it("reads attributes in any order with single or double quotes", () => {
    const html = page(`<meta content='Reversed' property='og:title'><META CONTENT="Desc" NAME="description">`);
    expect(parseMetadata(html, BASE)).toEqual({
      status: "ok",
      metadata: { title: "Reversed", description: "Desc" },
    });
  });

  it("decodes named and numeric entities", () => {
    const html = page(`<meta property="og:title" content="Tom &amp; Jerry &#8212; &#x2014; &quot;caf&eacute;&quot; &hellip;">`);
    expect(parseMetadata(html, BASE)).toMatchObject({
      metadata: { title: 'Tom & Jerry — — "café" …' },
    });
  });

  it("keeps tags and scripts in the title out of the output as plain text", () => {
    const html = page(
      `<meta property="og:title" content="&lt;script&gt;alert(1)&lt;/script&gt;Hello &lt;b&gt;world&lt;/b&gt;">` +
        `<title>Hi <img src=x onerror=alert(1)> there</title>` +
        `<meta name="description" content="<i>emph</i> text">`,
    );
    const result = parseMetadata(html, BASE);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.metadata.title).toBe("alert(1) Hello world");
    expect(result.metadata.description).toBe("emph text");
    expect(JSON.stringify(result)).not.toMatch(/<[a-z/]/i);
  });

  it("ignores meta tags inside scripts and comments", () => {
    const html = page(
      `<script>var s = '<meta property="og:title" content="Evil">';</script>` +
        `<!-- <meta property="og:title" content="Commented"> -->` +
        `<meta property="og:title" content="Real">`,
    );
    expect(parseMetadata(html, BASE)).toMatchObject({ metadata: { title: "Real" } });
  });

  it("limits title to 120 and description to 240 characters with an ellipsis", () => {
    const html = page(
      `<meta property="og:title" content="${"t".repeat(300)}"><meta property="og:description" content="${"d".repeat(500)}">`,
    );
    const result = parseMetadata(html, BASE);
    if (result.status !== "ok") throw new Error("expected ok");
    expect(result.metadata.title).toHaveLength(120);
    expect(result.metadata.title?.endsWith("…")).toBe(true);
    expect(result.metadata.description).toHaveLength(240);
    expect(result.metadata.description?.endsWith("…")).toBe(true);
  });

  it("resolves relative images against the final URL and keeps only https", () => {
    expect(
      parseMetadata(page(`<meta property="og:title" content="A"><meta property="og:image" content="/img/a.png">`), BASE),
    ).toMatchObject({ metadata: { image: "https://example.com/img/a.png" } });

    expect(
      parseMetadata(
        page(`<meta property="og:title" content="A"><meta property="og:image" content="/img/a.png">`),
        "http://insecure.example/",
      ),
    ).toEqual({ status: "ok", metadata: { title: "A" } });

    for (const image of ["http://cdn.example/a.png", "javascript:alert(1)", "data:image/png;base64,AAAA", "https://u:p@cdn.example/a.png"]) {
      expect(
        parseMetadata(page(`<meta property="og:title" content="A"><meta property="og:image" content="${image}">`), BASE),
        image,
      ).toEqual({ status: "ok", metadata: { title: "A" } });
    }

    const longImage = "https://cdn.example/" + "a".repeat(2100);
    expect(
      parseMetadata(page(`<meta property="og:title" content="A"><meta property="og:image" content="${longImage}">`), BASE),
    ).toEqual({ status: "ok", metadata: { title: "A" } });

    expect(
      parseMetadata(
        page(`<meta property="og:title" content="A"><meta name="twitter:image" content="https://cdn.example/t.png">`),
        BASE,
      ),
    ).toMatchObject({ metadata: { image: "https://cdn.example/t.png" } });
  });

  it("returns no_metadata without title or description", () => {
    expect(parseMetadata(page(`<meta property="og:image" content="https://x/a.png">`), BASE)).toEqual({
      status: "unavailable",
      reason: "no_metadata",
    });
    expect(parseMetadata(page(`<title>   </title>`), BASE)).toEqual({
      status: "unavailable",
      reason: "no_metadata",
    });
    expect(parseMetadata("", BASE)).toEqual({ status: "unavailable", reason: "no_metadata" });
  });

  it("stays fast on pathological unterminated markup", () => {
    const inputs = [
      "<meta " + "a".repeat(512 * 1024),
      "<meta ".repeat(80_000),
      "<title>" + "<a".repeat(200_000),
      `<meta property="og:title" content="${"<a ".repeat(150_000)}">`,
    ];
    for (const html of inputs) {
      const started = Date.now();
      parseMetadata(html, BASE);
      expect(Date.now() - started).toBeLessThan(500);
    }
  });

  it("only reads the head", () => {
    expect(parseMetadata(page("", `<meta property="og:title" content="Body">`), BASE)).toEqual({
      status: "unavailable",
      reason: "no_metadata",
    });
  });
});

describe("decodeHtmlEntities", () => {
  it("replaces invalid code points and keeps unknown entities", () => {
    expect(decodeHtmlEntities("&#0;&#xD800;&#x110000;")).toBe("\uFFFD\uFFFD\uFFFD");
    expect(decodeHtmlEntities("&unknown; &#39;")).toBe("&unknown; '");
  });
});
