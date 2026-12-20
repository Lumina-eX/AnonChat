"use client";

import React, { useState } from "react";
import { X } from "lucide-react";
import { ExternalLink } from "@/components/external-link";
import { cn } from "@/lib/utils";
import { hideLinkPreview, isLinkPreviewHidden } from "@/lib/link-preview/hidden-previews";
import { useLinkPreview } from "@/lib/link-preview/use-link-preview";

interface LinkPreviewCardProps {
  url: string;
  messageId: string;
  isMe: boolean;
}

/**
 * Compact preview for the first link of a message. Renders nothing while
 * hidden, on any failure or on a malformed response; the link in the message
 * text stays clickable. All remote values are rendered as React text.
 */
export function LinkPreviewCard({ url, messageId, isMe }: LinkPreviewCardProps) {
  const [hidden, setHidden] = useState(() => isLinkPreviewHidden(messageId));
  const [imageFailed, setImageFailed] = useState(false);
  const preview = useLinkPreview(hidden ? null : url);

  if (hidden || preview.status === "idle" || preview.status === "unavailable") return null;

  const surface = isMe
    ? "border-primary-foreground/25 bg-primary-foreground/10 text-primary-foreground"
    : "border-border bg-muted/60 text-foreground";

  if (preview.status === "loading") {
    return (
      <div
        aria-busy="true"
        data-testid="link-preview-skeleton"
        className={cn("mt-2 flex h-16 w-full max-w-sm min-w-0 animate-pulse gap-2 rounded-lg border p-2", surface)}
      >
        <span className="sr-only">Loading link preview</span>
        <div className="flex flex-1 flex-col justify-center gap-1.5" aria-hidden="true">
          <div className="h-2.5 w-1/3 rounded bg-current opacity-20" />
          <div className="h-3 w-4/5 rounded bg-current opacity-20" />
          <div className="h-2.5 w-3/5 rounded bg-current opacity-20" />
        </div>
      </div>
    );
  }

  const { data } = preview;
  const showImage = Boolean(data.image) && !imageFailed;

  const handleHide = () => {
    hideLinkPreview(messageId);
    setHidden(true);
  };

  return (
    <div className="mt-2 flex w-full max-w-sm min-w-0 items-start gap-1" data-testid="link-preview">
      <ExternalLink
        href={url}
        className={cn(
          "flex w-full max-w-sm min-w-0 flex-1 gap-2 rounded-lg border p-2 text-left no-underline transition-colors",
          "hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          surface,
        )}
      >
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate text-[11px] opacity-75">{data.siteName || data.hostname}</span>
          {data.title && (
            <span className="line-clamp-2 break-words text-xs font-semibold leading-snug">{data.title}</span>
          )}
          {data.description && (
            <span className="line-clamp-2 break-words text-[11px] leading-snug opacity-85">
              {data.description}
            </span>
          )}
        </span>
        {showImage && (
          // Remote image loaded by the browser; plain <img> on purpose (no optimizer, no referrer).
          <img
            src={data.image}
            alt=""
            width={64}
            height={64}
            loading="lazy"
            decoding="async"
            referrerPolicy="no-referrer"
            onError={() => setImageFailed(true)}
            className="h-16 w-16 shrink-0 rounded-md object-cover"
          />
        )}
      </ExternalLink>
      <button
        type="button"
        onClick={handleHide}
        aria-label="Hide link preview"
        title="Hide link preview"
        className={cn(
          "shrink-0 rounded-full p-1 opacity-70 transition-opacity hover:opacity-100",
          "focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          isMe ? "text-primary-foreground" : "text-muted-foreground",
        )}
      >
        <X className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}
