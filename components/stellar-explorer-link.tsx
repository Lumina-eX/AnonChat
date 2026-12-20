/**
 * Stellar Explorer Link Component
 *
 * A reusable component that renders a secure external link to view a Stellar
 * transaction on the configured explorer (Stellar.expert).
 *
 * Features:
 * - Network-aware URL generation
 * - Safe external link behavior (rel="noopener noreferrer")
 * - Keyboard accessible with proper ARIA labels
 * - Graceful handling of invalid/pending transactions
 * - Customizable appearance and icon display
 *
 * @module components/stellar-explorer-link
 */

"use client";

import React from "react";
import { ExternalLink } from "lucide-react";
import { cn } from "@/lib/utils";
import { buildExplorerLink, buildExplorerLinkForNetwork } from "@/lib/stellar/explorer-links";

// ───────────────────────────────────────────────────────────────────────────
// Types
// ───────────────────────────────────────────────────────────────────────────

export interface StellarExplorerLinkProps {
  /** The Stellar transaction hash to link to */
  txHash: string | null | undefined;
  
  /** Optional: Specify network directly ("testnet" or "mainnet") */
  network?: string | null;
  
  /** Optional: Custom link text (defaults to "View on Explorer") */
  children?: React.ReactNode;
  
  /** Optional: Show external link icon (default: true) */
  showIcon?: boolean;
  
  /** Optional: Additional CSS classes */
  className?: string;
  
  /** Optional: Render as inline text instead of a styled link */
  variant?: "default" | "inline" | "compact";
  
  /** Optional: Custom aria-label for accessibility */
  ariaLabel?: string;
  
  /** Optional: Callback when link is clicked */
  onClick?: (event: React.MouseEvent<HTMLAnchorElement>) => void;
}

// ───────────────────────────────────────────────────────────────────────────
// Component
// ───────────────────────────────────────────────────────────────────────────

/**
 * StellarExplorerLink
 *
 * Renders a link to view a Stellar transaction on the network-appropriate explorer.
 * Returns null if the transaction hash is invalid or pending.
 *
 * @example
 * ```tsx
 * // Auto-detect network from config
 * <StellarExplorerLink txHash={tx.hash} />
 *
 * // Explicit network
 * <StellarExplorerLink txHash={tx.hash} network="testnet" />
 *
 * // Custom styling and text
 * <StellarExplorerLink
 *   txHash={tx.hash}
 *   variant="compact"
 *   className="text-sm"
 * >
 *   View Transaction
 * </StellarExplorerLink>
 * ```
 */
export function StellarExplorerLink({
  txHash,
  network,
  children,
  showIcon = true,
  className,
  variant = "default",
  ariaLabel,
  onClick,
}: StellarExplorerLinkProps) {
  // Build the explorer URL using the appropriate method
  const result = network
    ? buildExplorerLinkForNetwork(txHash, network)
    : buildExplorerLink(txHash);

  // Don't render anything if the URL is not available
  if (!result.available || !result.url) {
    return null;
  }

  // Default link text
  const linkText = children || "View on Explorer";

  // Determine accessible label
  const accessibleLabel = ariaLabel || `View transaction on Stellar explorer (opens in new tab)`;

  // Variant-specific styles
  const variantStyles = {
    default: "inline-flex items-center gap-1.5 text-sm text-primary hover:underline font-medium",
    inline: "inline-flex items-center gap-1 text-current hover:underline",
    compact: "inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition",
  };

  return (
    <a
      href={result.url}
      target="_blank"
      rel="noopener noreferrer"
      className={cn(variantStyles[variant], className)}
      aria-label={accessibleLabel}
      onClick={onClick}
    >
      {showIcon && <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />}
      <span>{linkText}</span>
    </a>
  );
}

// ───────────────────────────────────────────────────────────────────────────
// Hook for programmatic access
// ───────────────────────────────────────────────────────────────────────────

/**
 * React hook that returns explorer link information for a transaction.
 *
 * @param txHash - The Stellar transaction hash
 * @param network - Optional network override
 * @returns Explorer link result with URL and availability
 *
 * @example
 * ```tsx
 * function TransactionDetails({ hash }: { hash: string }) {
 *   const explorer = useStellarExplorerLink(hash);
 *   
 *   if (!explorer.available) {
 *     return <span>Transaction pending</span>;
 *   }
 *   
 *   return (
 *     <a href={explorer.url!} target="_blank" rel="noopener noreferrer">
 *       View on {explorer.environment}
 *     </a>
 *   );
 * }
 * ```
 */
export function useStellarExplorerLink(
  txHash: string | null | undefined,
  network?: string | null,
) {
  return React.useMemo(() => {
    return network
      ? buildExplorerLinkForNetwork(txHash, network)
      : buildExplorerLink(txHash);
  }, [txHash, network]);
}

// ───────────────────────────────────────────────────────────────────────────
// Compact Badge Variant
// ───────────────────────────────────────────────────────────────────────────

export interface StellarExplorerBadgeProps {
  /** The Stellar transaction hash to link to */
  txHash: string | null | undefined;
  
  /** Optional: Specify network directly */
  network?: string | null;
  
  /** Optional: Additional CSS classes */
  className?: string;
}

/**
 * Compact badge-style explorer link with just an icon.
 * Useful for inline displays where space is limited.
 *
 * @example
 * ```tsx
 * <div className="flex items-center gap-2">
 *   <span className="font-mono text-xs">{shortHash}</span>
 *   <StellarExplorerBadge txHash={tx.hash} />
 * </div>
 * ```
 */
export function StellarExplorerBadge({
  txHash,
  network,
  className,
}: StellarExplorerBadgeProps) {
  const result = network
    ? buildExplorerLinkForNetwork(txHash, network)
    : buildExplorerLink(txHash);

  if (!result.available || !result.url) {
    return null;
  }

  return (
    <a
      href={result.url}
      target="_blank"
      rel="noopener noreferrer"
      className={cn(
        "inline-flex items-center justify-center rounded-md p-1 hover:bg-muted/30 text-muted-foreground hover:text-foreground transition",
        className
      )}
      aria-label="View transaction on Stellar explorer (opens in new tab)"
      title="View on Stellar explorer"
    >
      <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
    </a>
  );
}
