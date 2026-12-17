/**
 * Stellar Explorer Link Utilities
 *
 * Network-aware utilities for building Stellar transaction explorer URLs.
 * Uses the centralized network configuration to prevent network mismatches.
 *
 * @module lib/stellar/explorer-links
 */

import {
  type StellarEnvironment,
  EXPLORER_BASE_URLS,
  parseEnvironmentName,
  resolveNetworkConfig,
} from "./network-config";

// ───────────────────────────────────────────────────────────────────────────
// Types
// ───────────────────────────────────────────────────────────────────────────

/**
 * Result of building an explorer URL for a transaction.
 */
export interface ExplorerLinkResult {
  /** Whether a valid URL could be built */
  available: boolean;
  /** The complete explorer URL, or null if unavailable */
  url: string | null;
  /** The network environment used */
  environment: StellarEnvironment | null;
  /** Human-readable reason when unavailable */
  reason?: string;
}

// ───────────────────────────────────────────────────────────────────────────
// Validation
// ───────────────────────────────────────────────────────────────────────────

/**
 * Validates whether a string is a valid Stellar transaction hash.
 * Transaction hashes are 64-character lowercase hexadecimal strings.
 *
 * @param txHash - The transaction hash to validate
 * @returns true if valid, false otherwise
 */
export function isValidTransactionHash(txHash: string | null | undefined): boolean {
  if (!txHash || typeof txHash !== "string") return false;
  // Stellar transaction hashes are 64 hex characters
  return /^[0-9a-f]{64}$/i.test(txHash.trim());
}

/**
 * Checks whether a transaction hash appears to be in a pending state.
 * Returns true for empty strings, placeholder values, or common pending indicators.
 *
 * @param txHash - The transaction hash to check
 * @returns true if the hash indicates a pending state
 */
export function isPendingTransactionHash(txHash: string | null | undefined): boolean {
  if (!txHash || txHash.trim() === "") return true;
  
  const normalized = txHash.trim().toLowerCase();
  const pendingPatterns = ["pending", "unknown", "n/a", "null", "undefined", "0x0", "0".repeat(64)];
  
  return pendingPatterns.some(pattern => normalized === pattern);
}

// ───────────────────────────────────────────────────────────────────────────
// URL Building
// ───────────────────────────────────────────────────────────────────────────

/**
 * Builds a Stellar transaction explorer URL for a given hash and environment.
 *
 * Returns an unavailable result for:
 * - Invalid or malformed transaction hashes
 * - Pending or placeholder hash values
 * - Unsupported or unrecognized network environments
 *
 * @param txHash - The Stellar transaction hash
 * @param environment - The Stellar network environment (local, testnet, mainnet)
 * @returns An ExplorerLinkResult with the URL or unavailable state
 *
 * @example
 * ```ts
 * const result = buildExplorerLinkForEnvironment(
 *   "a1b2c3...",
 *   "testnet"
 * );
 * if (result.available) {
 *   console.log(result.url); // https://stellar.expert/explorer/testnet/tx/a1b2c3...
 * }
 * ```
 */
export function buildExplorerLinkForEnvironment(
  txHash: string | null | undefined,
  environment: StellarEnvironment,
): ExplorerLinkResult {
  // Check for pending state first
  if (isPendingTransactionHash(txHash)) {
    return {
      available: false,
      url: null,
      environment: null,
      reason: "Transaction hash is pending or not yet available",
    };
  }

  // Validate transaction hash format
  if (!isValidTransactionHash(txHash)) {
    return {
      available: false,
      url: null,
      environment: null,
      reason: "Invalid or malformed transaction hash",
    };
  }

  // Get the explorer base URL for this environment
  const baseUrl = EXPLORER_BASE_URLS[environment];
  if (!baseUrl) {
    return {
      available: false,
      url: null,
      environment,
      reason: `No explorer configured for environment: ${environment}`,
    };
  }

  // Build the complete URL
  const url = `${baseUrl}/tx/${txHash!.trim()}`;

  return {
    available: true,
    url,
    environment,
  };
}

/**
 * Builds a Stellar transaction explorer URL using the current network configuration.
 *
 * Automatically detects the network from environment variables and constructs
 * the appropriate explorer URL. Prevents network mismatches by using the
 * centralized configuration.
 *
 * Returns an unavailable result for:
 * - Invalid or malformed transaction hashes
 * - Pending or placeholder hash values
 * - Missing network configuration
 * - Unsupported networks (unless explicitly configured)
 *
 * @param txHash - The Stellar transaction hash
 * @returns An ExplorerLinkResult with the URL or unavailable state
 *
 * @example
 * ```ts
 * // With STELLAR_NETWORK=testnet in environment
 * const result = buildExplorerLink("a1b2c3...");
 * if (result.available) {
 *   console.log(result.url); // https://stellar.expert/explorer/testnet/tx/a1b2c3...
 * }
 * ```
 */
export function buildExplorerLink(
  txHash: string | null | undefined,
): ExplorerLinkResult {
  // Check for pending state first
  if (isPendingTransactionHash(txHash)) {
    return {
      available: false,
      url: null,
      environment: null,
      reason: "Transaction hash is pending or not yet available",
    };
  }

  // Validate transaction hash format
  if (!isValidTransactionHash(txHash)) {
    return {
      available: false,
      url: null,
      environment: null,
      reason: "Invalid or malformed transaction hash",
    };
  }

  // Resolve the current network configuration
  const config = resolveNetworkConfig();
  if (!config) {
    return {
      available: false,
      url: null,
      environment: null,
      reason: "Stellar network configuration not available",
    };
  }

  // Use the configured explorer base URL
  const url = `${config.explorerBaseUrl}/tx/${txHash!.trim()}`;

  return {
    available: true,
    url,
    environment: config.environment,
  };
}

/**
 * Builds a Stellar transaction explorer URL from a network string.
 *
 * Convenience wrapper that accepts "testnet" or "mainnet" strings directly
 * instead of requiring a typed StellarEnvironment.
 *
 * @param txHash - The Stellar transaction hash
 * @param network - The network name as a string ("testnet" or "mainnet")
 * @returns An ExplorerLinkResult with the URL or unavailable state
 *
 * @example
 * ```ts
 * const result = buildExplorerLinkForNetwork("a1b2c3...", "testnet");
 * ```
 */
export function buildExplorerLinkForNetwork(
  txHash: string | null | undefined,
  network: string | null | undefined,
): ExplorerLinkResult {
  if (!network) {
    return {
      available: false,
      url: null,
      environment: null,
      reason: "Network parameter is required",
    };
  }

  const environment = parseEnvironmentName(network);
  if (!environment) {
    return {
      available: false,
      url: null,
      environment: null,
      reason: `Unrecognized network: ${network}`,
    };
  }

  return buildExplorerLinkForEnvironment(txHash, environment);
}

// ───────────────────────────────────────────────────────────────────────────
// Legacy Compatibility
// ───────────────────────────────────────────────────────────────────────────

/**
 * Legacy helper that returns a URL string or null.
 * Provided for backward compatibility with existing code that expects a simple string.
 *
 * @deprecated Use buildExplorerLink() for richer result information
 * @param txHash - The Stellar transaction hash
 * @param network - The network ("testnet" or "mainnet")
 * @returns The explorer URL string, or null if unavailable
 */
export function getExplorerUrl(
  txHash: string | null | undefined,
  network: "testnet" | "mainnet",
): string | null {
  const result = buildExplorerLinkForNetwork(txHash, network);
  return result.available ? result.url : null;
}
