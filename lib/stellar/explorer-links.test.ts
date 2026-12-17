/**
 * Tests for Stellar Explorer Link Utilities
 *
 * Coverage:
 * - Valid transaction hash formatting
 * - Invalid and malformed hashes
 * - Pending and placeholder values
 * - Testnet and Mainnet URL generation
 * - Network mismatch prevention
 * - Unsupported and local networks
 * - Missing configuration handling
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  isValidTransactionHash,
  isPendingTransactionHash,
  buildExplorerLink,
  buildExplorerLinkForEnvironment,
  buildExplorerLinkForNetwork,
  getExplorerUrl,
} from "./explorer-links";

// Valid 64-character hex transaction hash
const VALID_TX_HASH = "a".repeat(64);
const ANOTHER_VALID_HASH = "1234567890abcdef".repeat(4); // 64 chars

// Store original environment
const originalEnv = { ...process.env };

describe("Stellar Explorer Links", () => {
  beforeEach(() => {
    // Reset environment for each test
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    // Restore original environment
    process.env = originalEnv;
  });

  // ─────────────────────────────────────────────────────────────────────────
  // Transaction Hash Validation
  // ─────────────────────────────────────────────────────────────────────────

  describe("isValidTransactionHash", () => {
    it("accepts valid 64-character hex transaction hashes", () => {
      expect(isValidTransactionHash(VALID_TX_HASH)).toBe(true);
      expect(isValidTransactionHash(ANOTHER_VALID_HASH)).toBe(true);
      expect(isValidTransactionHash("ABCDEF1234567890".repeat(4))).toBe(true);
    });

    it("accepts both uppercase and lowercase hex", () => {
      expect(isValidTransactionHash("a".repeat(64))).toBe(true);
      expect(isValidTransactionHash("A".repeat(64))).toBe(true);
      expect(isValidTransactionHash("aAbBcC" + "d".repeat(58))).toBe(true);
    });

    it("rejects malformed transaction hashes", () => {
      expect(isValidTransactionHash("not-a-stellar-hash")).toBe(false);
      expect(isValidTransactionHash("g".repeat(64))).toBe(false); // Invalid hex char
      expect(isValidTransactionHash("a".repeat(63))).toBe(false); // Too short
      expect(isValidTransactionHash("a".repeat(65))).toBe(false); // Too long
      expect(isValidTransactionHash("")).toBe(false);
      expect(isValidTransactionHash("   ")).toBe(false);
    });

    it("rejects null and undefined", () => {
      expect(isValidTransactionHash(null)).toBe(false);
      expect(isValidTransactionHash(undefined)).toBe(false);
    });

    it("handles whitespace by trimming", () => {
      expect(isValidTransactionHash(`  ${VALID_TX_HASH}  `)).toBe(true);
      expect(isValidTransactionHash(`\n${VALID_TX_HASH}\t`)).toBe(true);
    });
  });

  describe("isPendingTransactionHash", () => {
    it("identifies pending placeholder values", () => {
      expect(isPendingTransactionHash("pending")).toBe(true);
      expect(isPendingTransactionHash("PENDING")).toBe(true);
      expect(isPendingTransactionHash("unknown")).toBe(true);
      expect(isPendingTransactionHash("n/a")).toBe(true);
      expect(isPendingTransactionHash("null")).toBe(true);
      expect(isPendingTransactionHash("undefined")).toBe(true);
      expect(isPendingTransactionHash("0x0")).toBe(true);
      expect(isPendingTransactionHash("0".repeat(64))).toBe(true);
    });

    it("identifies empty or missing values", () => {
      expect(isPendingTransactionHash("")).toBe(true);
      expect(isPendingTransactionHash("   ")).toBe(true);
      expect(isPendingTransactionHash(null)).toBe(true);
      expect(isPendingTransactionHash(undefined)).toBe(true);
    });

    it("does not flag valid transaction hashes as pending", () => {
      expect(isPendingTransactionHash(VALID_TX_HASH)).toBe(false);
      expect(isPendingTransactionHash(ANOTHER_VALID_HASH)).toBe(false);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────
  // Environment-Based URL Building
  // ─────────────────────────────────────────────────────────────────────────

  describe("buildExplorerLinkForEnvironment", () => {
    it("builds correct Testnet URLs", () => {
      const result = buildExplorerLinkForEnvironment(VALID_TX_HASH, "testnet");
      
      expect(result.available).toBe(true);
      expect(result.url).toBe(
        `https://stellar.expert/explorer/testnet/tx/${VALID_TX_HASH}`
      );
      expect(result.environment).toBe("testnet");
      expect(result.reason).toBeUndefined();
    });

    it("builds correct Mainnet URLs", () => {
      const result = buildExplorerLinkForEnvironment(VALID_TX_HASH, "mainnet");
      
      expect(result.available).toBe(true);
      expect(result.url).toBe(
        `https://stellar.expert/explorer/public/tx/${VALID_TX_HASH}`
      );
      expect(result.environment).toBe("mainnet");
    });

    it("builds correct Local network URLs", () => {
      const result = buildExplorerLinkForEnvironment(VALID_TX_HASH, "local");
      
      // Local networks point to testnet explorer by default
      expect(result.available).toBe(true);
      expect(result.url).toBe(
        `https://stellar.expert/explorer/testnet/tx/${VALID_TX_HASH}`
      );
      expect(result.environment).toBe("local");
    });

    it("returns unavailable for invalid transaction hashes", () => {
      const result = buildExplorerLinkForEnvironment("invalid-hash", "testnet");
      
      expect(result.available).toBe(false);
      expect(result.url).toBeNull();
      expect(result.reason).toBe("Invalid or malformed transaction hash");
    });

    it("returns unavailable for pending transaction hashes", () => {
      const result = buildExplorerLinkForEnvironment("pending", "testnet");
      
      expect(result.available).toBe(false);
      expect(result.url).toBeNull();
      expect(result.reason).toBe("Transaction hash is pending or not yet available");
    });

    it("returns unavailable for null transaction hash", () => {
      const result = buildExplorerLinkForEnvironment(null, "testnet");
      
      expect(result.available).toBe(false);
      expect(result.url).toBeNull();
    });

    it("trims whitespace from transaction hashes", () => {
      const result = buildExplorerLinkForEnvironment(
        `  ${VALID_TX_HASH}  `,
        "testnet"
      );
      
      expect(result.available).toBe(true);
      expect(result.url).toBe(
        `https://stellar.expert/explorer/testnet/tx/${VALID_TX_HASH}`
      );
    });
  });

  // ─────────────────────────────────────────────────────────────────────────
  // Network String-Based URL Building
  // ─────────────────────────────────────────────────────────────────────────

  describe("buildExplorerLinkForNetwork", () => {
    it("builds URLs from testnet network string", () => {
      const result = buildExplorerLinkForNetwork(VALID_TX_HASH, "testnet");
      
      expect(result.available).toBe(true);
      expect(result.url).toContain("/testnet/tx/");
      expect(result.environment).toBe("testnet");
    });

    it("builds URLs from mainnet network string", () => {
      const result = buildExplorerLinkForNetwork(VALID_TX_HASH, "mainnet");
      
      expect(result.available).toBe(true);
      expect(result.url).toContain("/public/tx/");
      expect(result.environment).toBe("mainnet");
    });

    it("accepts alternative network names", () => {
      const testResult = buildExplorerLinkForNetwork(VALID_TX_HASH, "test");
      expect(testResult.available).toBe(true);
      expect(testResult.environment).toBe("testnet");

      const prodResult = buildExplorerLinkForNetwork(VALID_TX_HASH, "production");
      expect(prodResult.available).toBe(true);
      expect(prodResult.environment).toBe("mainnet");
    });

    it("returns unavailable for unrecognized network names", () => {
      const result = buildExplorerLinkForNetwork(VALID_TX_HASH, "unsupported");
      
      expect(result.available).toBe(false);
      expect(result.url).toBeNull();
      expect(result.reason).toContain("Unrecognized network");
    });

    it("returns unavailable for null network", () => {
      const result = buildExplorerLinkForNetwork(VALID_TX_HASH, null);
      
      expect(result.available).toBe(false);
      expect(result.url).toBeNull();
      expect(result.reason).toBe("Network parameter is required");
    });

    it("returns unavailable for empty network string", () => {
      const result = buildExplorerLinkForNetwork(VALID_TX_HASH, "");
      
      expect(result.available).toBe(false);
      expect(result.url).toBeNull();
    });
  });

  // ─────────────────────────────────────────────────────────────────────────
  // Auto-Configured URL Building
  // ─────────────────────────────────────────────────────────────────────────

  describe("buildExplorerLink (auto-configured)", () => {
    it("uses STELLAR_NETWORK environment variable for testnet", () => {
      process.env.STELLAR_NETWORK = "testnet";
      
      const result = buildExplorerLink(VALID_TX_HASH);
      
      expect(result.available).toBe(true);
      expect(result.url).toContain("/testnet/tx/");
      expect(result.environment).toBe("testnet");
    });

    it("uses STELLAR_NETWORK environment variable for mainnet", () => {
      process.env.STELLAR_NETWORK = "mainnet";
      
      const result = buildExplorerLink(VALID_TX_HASH);
      
      expect(result.available).toBe(true);
      expect(result.url).toContain("/public/tx/");
      expect(result.environment).toBe("mainnet");
    });

    it("uses NEXT_PUBLIC_STELLAR_NETWORK when STELLAR_NETWORK is missing", () => {
      delete process.env.STELLAR_NETWORK;
      process.env.NEXT_PUBLIC_STELLAR_NETWORK = "testnet";
      
      const result = buildExplorerLink(VALID_TX_HASH);
      
      expect(result.available).toBe(true);
      expect(result.environment).toBe("testnet");
    });

    it("returns unavailable when network config is missing", () => {
      delete process.env.STELLAR_NETWORK;
      delete process.env.NEXT_PUBLIC_STELLAR_NETWORK;
      
      const result = buildExplorerLink(VALID_TX_HASH);
      
      expect(result.available).toBe(false);
      expect(result.url).toBeNull();
      expect(result.reason).toBe("Stellar network configuration not available");
    });

    it("returns unavailable for invalid transaction hash", () => {
      process.env.STELLAR_NETWORK = "testnet";
      
      const result = buildExplorerLink("not-valid");
      
      expect(result.available).toBe(false);
      expect(result.reason).toBe("Invalid or malformed transaction hash");
    });

    it("returns unavailable for pending transaction hash", () => {
      process.env.STELLAR_NETWORK = "testnet";
      
      const result = buildExplorerLink("pending");
      
      expect(result.available).toBe(false);
      expect(result.reason).toBe("Transaction hash is pending or not yet available");
    });
  });

  // ─────────────────────────────────────────────────────────────────────────
  // Network Mismatch Prevention
  // ─────────────────────────────────────────────────────────────────────────

  describe("Network Mismatch Prevention", () => {
    it("never links testnet transactions to mainnet explorer", () => {
      const testnetResult = buildExplorerLinkForEnvironment(VALID_TX_HASH, "testnet");
      
      expect(testnetResult.url).not.toContain("/public/");
      expect(testnetResult.url).toContain("/testnet/");
    });

    it("never links mainnet transactions to testnet explorer", () => {
      const mainnetResult = buildExplorerLinkForEnvironment(VALID_TX_HASH, "mainnet");
      
      expect(mainnetResult.url).not.toContain("/testnet/");
      expect(mainnetResult.url).toContain("/public/");
    });

    it("prevents cross-network URLs via network parameter", () => {
      // If user mistakenly passes wrong network, we use what they specified
      const testnetResult = buildExplorerLinkForNetwork(VALID_TX_HASH, "testnet");
      const mainnetResult = buildExplorerLinkForNetwork(VALID_TX_HASH, "mainnet");
      
      expect(testnetResult.url).toContain("/testnet/");
      expect(mainnetResult.url).toContain("/public/");
      expect(testnetResult.url).not.toBe(mainnetResult.url);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────
  // Legacy API Compatibility
  // ─────────────────────────────────────────────────────────────────────────

  describe("getExplorerUrl (legacy)", () => {
    it("returns URL string for valid testnet transaction", () => {
      const url = getExplorerUrl(VALID_TX_HASH, "testnet");
      
      expect(url).toBe(
        `https://stellar.expert/explorer/testnet/tx/${VALID_TX_HASH}`
      );
    });

    it("returns URL string for valid mainnet transaction", () => {
      const url = getExplorerUrl(VALID_TX_HASH, "mainnet");
      
      expect(url).toBe(
        `https://stellar.expert/explorer/public/tx/${VALID_TX_HASH}`
      );
    });

    it("returns null for invalid transaction hash", () => {
      const url = getExplorerUrl("invalid", "testnet");
      expect(url).toBeNull();
    });

    it("returns null for pending transaction hash", () => {
      const url = getExplorerUrl("pending", "testnet");
      expect(url).toBeNull();
    });

    it("returns null for null transaction hash", () => {
      const url = getExplorerUrl(null, "testnet");
      expect(url).toBeNull();
    });
  });

  // ─────────────────────────────────────────────────────────────────────────
  // Edge Cases
  // ─────────────────────────────────────────────────────────────────────────

  describe("Edge Cases", () => {
    it("handles mixed case transaction hashes", () => {
      const mixedCaseHash = "AbCdEf1234567890".repeat(4); // Exactly 64 chars
      const result = buildExplorerLinkForEnvironment(mixedCaseHash, "testnet");
      
      expect(result.available).toBe(true);
      expect(result.url).toContain(mixedCaseHash);
    });

    it("handles transaction hash with leading/trailing spaces", () => {
      const result = buildExplorerLinkForEnvironment(
        `\n\t  ${VALID_TX_HASH}  \t\n`,
        "testnet"
      );
      
      expect(result.available).toBe(true);
      expect(result.url).toBe(
        `https://stellar.expert/explorer/testnet/tx/${VALID_TX_HASH}`
      );
    });

    it("does not build URL for all-zero hash", () => {
      const result = buildExplorerLinkForEnvironment("0".repeat(64), "testnet");
      
      expect(result.available).toBe(false);
      expect(result.reason).toBe("Transaction hash is pending or not yet available");
    });

    it("handles case-insensitive network names", () => {
      const result1 = buildExplorerLinkForNetwork(VALID_TX_HASH, "TESTNET");
      const result2 = buildExplorerLinkForNetwork(VALID_TX_HASH, "TestNet");
      const result3 = buildExplorerLinkForNetwork(VALID_TX_HASH, "testnet");
      
      expect(result1.available).toBe(true);
      expect(result2.available).toBe(true);
      expect(result3.available).toBe(true);
      expect(result1.url).toBe(result2.url);
      expect(result2.url).toBe(result3.url);
    });
  });
});
