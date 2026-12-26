import React from "react";
import { ExternalLink } from "@/components/external-link";
import { highlightText } from "@/lib/highlight-text";
import { splitMessageLinks } from "@/lib/link-preview/urls";

interface LinkifiedTextProps {
  text: string;
  searchQuery?: string;
}

/**
 * Renders message text with http(s) URLs as external links. Text without
 * links renders exactly as `highlightText` does (a single text node when
 * there is no search match). Never injects HTML.
 */
export function LinkifiedText({ text, searchQuery = "" }: LinkifiedTextProps) {
  const segments = splitMessageLinks(text);
  if (!segments.some((segment) => segment.type === "link")) {
    return <>{highlightText(text, searchQuery)}</>;
  }

  return (
    <>
      {segments.map((segment, index) =>
        segment.type === "link" ? (
          <ExternalLink
            key={index}
            href={segment.href}
            className="underline underline-offset-2 break-all"
          >
            {highlightText(segment.value, searchQuery)}
          </ExternalLink>
        ) : (
          <React.Fragment key={index}>{highlightText(segment.value, searchQuery)}</React.Fragment>
        ),
      )}
    </>
  );
}
