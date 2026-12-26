import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { LinkPreviewCard } from "./link-preview-card";
import { ChatMessageBubble, type ChatMessage } from "./chat-message-bubble";
import { clearLinkPreviewCache } from "@/lib/link-preview/use-link-preview";
import { HIDDEN_PREVIEWS_STORAGE_KEY } from "@/lib/link-preview/hidden-previews";

const URL_A = "https://example.com/article";

function jsonResponse(body: unknown, status = 200) {
  return Promise.resolve(
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }),
  );
}

const OK_BODY = {
  status: "ok",
  url: URL_A,
  hostname: "example.com",
  title: "<script>alert(1)</script> Example title",
  description: "An <b>example</b> description",
  image: "https://cdn.example.com/a.png",
};

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  clearLinkPreviewCache();
  window.localStorage.clear();
  fetchMock = vi.fn(() => jsonResponse(OK_BODY));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("LinkPreviewCard", () => {
  it("shows a compact skeleton while loading", async () => {
    let resolve: (value: Response) => void = () => {};
    fetchMock.mockImplementation(() => new Promise<Response>((r) => (resolve = r)));
    render(<LinkPreviewCard url={URL_A} messageId="m1" isMe={false} />);

    const skeleton = await screen.findByTestId("link-preview-skeleton");
    expect(skeleton.getAttribute("aria-busy")).toBe("true");
    expect(skeleton.className).toContain("h-16");
    expect(screen.getByText("Loading link preview")).toBeDefined();
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/link-preview?url=${encodeURIComponent(URL_A)}`,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    await act(async () => resolve(new Response(JSON.stringify(OK_BODY))));
    await screen.findByTestId("link-preview");
  });

  it("renders title and description as escaped text inside one external link", async () => {
    const { container } = render(<LinkPreviewCard url={URL_A} messageId="m1" isMe={false} />);
    const title = await screen.findByText("<script>alert(1)</script> Example title");
    expect(screen.getByText("An <b>example</b> description")).toBeDefined();
    expect(screen.getByText("example.com")).toBeDefined();
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("b")).toBeNull();

    const link = title.closest("a");
    expect(link?.getAttribute("href")).toBe(URL_A);
    expect(link?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.className).toContain("max-w-sm");
    expect(link?.className).toContain("min-w-0");

    const img = container.querySelector("img");
    expect(img?.getAttribute("src")).toBe("https://cdn.example.com/a.png");
    expect(img?.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(img?.getAttribute("loading")).toBe("lazy");
    expect(img?.getAttribute("decoding")).toBe("async");
    expect(img?.getAttribute("alt")).toBe("");
  });

  it("clamps long titles and descriptions to two lines", async () => {
    fetchMock.mockImplementation(() =>
      jsonResponse({ ...OK_BODY, title: "T".repeat(120), description: "D".repeat(240) }),
    );
    render(<LinkPreviewCard url={URL_A} messageId="m1" isMe />);
    const title = await screen.findByText("T".repeat(120));
    expect(title.className).toContain("line-clamp-2");
    expect(title.className).toContain("break-words");
    expect(screen.getByText("D".repeat(240)).className).toContain("line-clamp-2");
  });

  it.each([
    ["malformed JSON shape", { status: "ok", url: URL_A }],
    ["wrong field types", { status: "ok", url: URL_A, hostname: "example.com", title: 42 }],
    ["unknown status", { status: "weird" }],
    ["array body", []],
  ])("renders nothing for a %s", async (_label, body) => {
    fetchMock.mockImplementation(() => jsonResponse(body));
    const { container } = render(<LinkPreviewCard url={URL_A} messageId="m1" isMe={false} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await waitFor(() => expect(container.innerHTML).toBe(""));
  });

  it("renders nothing when the preview is unavailable or the request fails", async () => {
    fetchMock.mockImplementation(() => jsonResponse({ status: "unavailable", url: URL_A, reason: "blocked" }));
    const first = render(<LinkPreviewCard url={URL_A} messageId="m1" isMe={false} />);
    await waitFor(() => expect(first.container.innerHTML).toBe(""));
    first.unmount();

    clearLinkPreviewCache();
    fetchMock.mockImplementation(() => jsonResponse({ error: "Too many" }, 429));
    const second = render(<LinkPreviewCard url={URL_A} messageId="m2" isMe={false} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(second.container.innerHTML).toBe(""));
  });

  it("drops a non-https image from the response", async () => {
    fetchMock.mockImplementation(() => jsonResponse({ ...OK_BODY, image: "javascript:alert(1)" }));
    const { container } = render(<LinkPreviewCard url={URL_A} messageId="m1" isMe={false} />);
    await screen.findByTestId("link-preview");
    expect(container.querySelector("img")).toBeNull();
  });

  it("hides the image when it fails to load and keeps the card", async () => {
    const { container } = render(<LinkPreviewCard url={URL_A} messageId="m1" isMe={false} />);
    await screen.findByTestId("link-preview");
    const img = container.querySelector("img");
    expect(img).not.toBeNull();
    fireEvent.error(img!);
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText("<script>alert(1)</script> Example title")).toBeDefined();
  });

  it("makes one request for the same URL in two bubbles", async () => {
    render(
      <>
        <LinkPreviewCard url={URL_A} messageId="m1" isMe={false} />
        <LinkPreviewCard url={URL_A} messageId="m2" isMe />
      </>,
    );
    await waitFor(() => expect(screen.getAllByTestId("link-preview")).toHaveLength(2));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps the hide button reachable with the keyboard", async () => {
    render(<LinkPreviewCard url={URL_A} messageId="m1" isMe={false} />);
    const button = await screen.findByRole("button", { name: "Hide link preview" });
    expect(button.tagName).toBe("BUTTON");
    expect(button.getAttribute("tabindex")).toBeNull();
    expect(button.closest("a")).toBeNull();
    button.focus();
    expect(document.activeElement).toBe(button);
  });
});

describe("hiding a preview in a message bubble", () => {
  const message: ChatMessage = {
    id: "msg_link",
    author: "them",
    text: "read this https://example.com/article please",
    time: "12:00",
    status: "sent",
  };

  it("stores the message id, removes the card and keeps the text", async () => {
    const { container } = render(<ChatMessageBubble message={message} />);
    const textBefore = container.querySelector("#msg-msg_link-text")?.textContent;

    fireEvent.click(await screen.findByRole("button", { name: "Hide link preview" }));

    expect(screen.queryByTestId("link-preview")).toBeNull();
    expect(JSON.parse(window.localStorage.getItem(HIDDEN_PREVIEWS_STORAGE_KEY) ?? "[]")).toEqual(["msg_link"]);
    expect(container.querySelector("#msg-msg_link-text")?.textContent).toBe(textBefore);
    expect(screen.getByRole("link", { name: /https:\/\/example\.com\/article/ })).toBeDefined();
  });

  it("does not request a preview that was hidden before", async () => {
    window.localStorage.setItem(HIDDEN_PREVIEWS_STORAGE_KEY, JSON.stringify(["msg_link"]));
    render(<ChatMessageBubble message={message} />);
    await act(async () => {});
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId("link-preview")).toBeNull();
    expect(screen.getByRole("link")).toBeDefined();
  });

  it("caps the hidden list at 500 ids, dropping the oldest", async () => {
    const ids = Array.from({ length: 500 }, (_, i) => `old_${i}`);
    window.localStorage.setItem(HIDDEN_PREVIEWS_STORAGE_KEY, JSON.stringify(ids));
    render(<ChatMessageBubble message={message} />);
    fireEvent.click(await screen.findByRole("button", { name: "Hide link preview" }));
    const stored = JSON.parse(window.localStorage.getItem(HIDDEN_PREVIEWS_STORAGE_KEY) ?? "[]");
    expect(stored).toHaveLength(500);
    expect(stored[0]).toBe("old_1");
    expect(stored[499]).toBe("msg_link");
  });

  it("can be turned off with enableLinkPreviews", async () => {
    render(<ChatMessageBubble message={message} enableLinkPreviews={false} />);
    await act(async () => {});
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
