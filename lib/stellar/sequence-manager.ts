/**
 * Sequence Management Utility
 *
 * Responsible for fetching current account sequence numbers from Horizon,
 * detecting stale or conflicting sequences, and refreshing account state
 * when sequence conflicts occur.
 *
 * Key design decisions:
 * - Sequence numbers are never cached indefinitely; every call that matters
 *   fetches fresh state from Horizon.
 * - Stale-sequence detection compares a locally recorded sequence against
 *   the current on-chain value.
 * - Sequence-conflict errors (tx_bad_seq) are treated as signals to refresh,
 *   never silently retried with the same value.
 */

import * as StellarSdk from "@stellar/stellar-sdk";
import { logBlockchainOperation, generateCorrelationId } from "@/lib/blockchain/logger";

// ── Error types ───────────────────────────────────────────────────────────────

export type SequenceErrorCode =
  | "tx_bad_seq"           // Horizon rejected: sequence mismatch
  | "account_not_found"    // Account does not exist on the network
  | "horizon_unavailable"  // Network/server error reaching Horizon
  | "stale_sequence";      // Locally detected: cached value is behind on-chain value

export interface SequenceError {
  code: SequenceErrorCode;
  message: string;
  accountId: string;
  /** The sequence number that was used (if known). */
  usedSequence?: string;
  /** The current on-chain sequence number (if retrievable). */
  currentSequence?: string;
}

// ── Account sequence record ───────────────────────────────────────────────────

export interface AccountSequenceInfo {
  accountId: string;
  /** The on-chain sequence number as a string (BigInt-safe serialization). */
  sequence: string;
  /** The balance in XLM for the native asset. */
  xlmBalance: string;
  /** ISO timestamp of when this was fetched. */
  fetchedAt: string;
}

// ── Horizon account shape (minimal) ──────────────────────────────────────────

interface HorizonAccountRecord {
  id: string;
  sequence: string;
  balances: Array<{ asset_type: string; balance: string }>;
}

/** Abstraction over StellarSdk.Horizon.Server to allow test injection. */
export interface HorizonServerLike {
  loadAccount(accountId: string): Promise<HorizonAccountRecord>;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function extractXlmBalance(
  balances: Array<{ asset_type: string; balance: string }>,
): string {
  const native = balances.find((b) => b.asset_type === "native");
  return native?.balance ?? "0";
}

function isBadSeqError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as Record<string, unknown>;
  // Horizon returns extras.result_codes.transaction = "tx_bad_seq"
  const extras = e["extras"] as Record<string, unknown> | undefined;
  if (extras) {
    const codes = extras["result_codes"] as Record<string, unknown> | undefined;
    if (codes?.["transaction"] === "tx_bad_seq") return true;
  }
  // Also check message string as a fallback
  const msg = String(e["message"] ?? "").toLowerCase();
  return msg.includes("tx_bad_seq") || msg.includes("bad sequence");
}

function isAccountNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as Record<string, unknown>;
  const status = (e["response"] as Record<string, unknown> | undefined)?.["status"];
  if (status === 404) return true;
  const msg = String(e["message"] ?? "").toLowerCase();
  return msg.includes("not found") || msg.includes("404");
}

// ── Core functions ────────────────────────────────────────────────────────────

/**
 * Fetches the latest account information from Horizon, returning sequence
 * number and XLM balance. This is the single source of truth for sequence
 * values used when building transactions.
 *
 * @param server  - Horizon server instance (or test double).
 * @param accountId - Stellar public key (G…).
 * @returns AccountSequenceInfo on success.
 * @throws SequenceError on account-not-found or network failures.
 */
export async function fetchAccountSequence(
  server: HorizonServerLike,
  accountId: string,
  correlationId?: string,
): Promise<AccountSequenceInfo> {
  const cid = correlationId ?? generateCorrelationId();

  logBlockchainOperation(
    "info",
    "Fetching account sequence",
    { accountId },
    cid,
  );

  try {
    const account = await server.loadAccount(accountId);
    const info: AccountSequenceInfo = {
      accountId: account.id,
      sequence: account.sequence,
      xlmBalance: extractXlmBalance(account.balances),
      fetchedAt: new Date().toISOString(),
    };

    logBlockchainOperation(
      "info",
      "Account sequence fetched",
      { accountId, sequence: info.sequence, xlmBalance: info.xlmBalance },
      cid,
    );

    return info;
  } catch (err: unknown) {
    if (isAccountNotFoundError(err)) {
      const se: SequenceError = {
        code: "account_not_found",
        message: `Account ${accountId} does not exist on the network.`,
        accountId,
      };
      logBlockchainOperation(
        "warn",
        "Account not found when fetching sequence",
        { accountId, error: se.message },
        cid,
      );
      throw se;
    }

    const msg = err instanceof Error ? err.message : String(err);
    const se: SequenceError = {
      code: "horizon_unavailable",
      message: `Failed to fetch account sequence: ${msg}`,
      accountId,
    };
    logBlockchainOperation(
      "error",
      "Horizon unavailable when fetching sequence",
      { accountId, error: msg },
      cid,
    );
    throw se;
  }
}

/**
 * Detects whether a locally recorded sequence number is stale relative to the
 * current on-chain value.
 *
 * Returns true when knownSequence is strictly less than the current on-chain
 * sequence, meaning any transaction built with knownSequence would be rejected
 * with tx_bad_seq.
 */
export function isSequenceStale(
  knownSequence: string,
  currentSequence: string,
): boolean {
  try {
    return BigInt(knownSequence) < BigInt(currentSequence);
  } catch {
    // Non-numeric sequence strings are treated as stale
    return true;
  }
}

/**
 * Checks whether a submission error is a sequence conflict (tx_bad_seq).
 * Callers should refresh the account sequence and rebuild the transaction
 * when this returns true.
 */
export function isSequenceConflictError(error: unknown): boolean {
  return isBadSeqError(error);
}

/**
 * Refreshes the account sequence after a conflict error. Fetches fresh state
 * from Horizon and returns a new AccountSequenceInfo. The caller is responsible
 * for rebuilding and re-signing the transaction with the new sequence.
 *
 * This must never be called speculatively — only after a confirmed sequence
 * conflict (tx_bad_seq) or a detected stale sequence.
 */
export async function refreshAccountSequence(
  server: HorizonServerLike,
  accountId: string,
  correlationId?: string,
): Promise<AccountSequenceInfo> {
  const cid = correlationId ?? generateCorrelationId();

  logBlockchainOperation(
    "info",
    "Refreshing account sequence after conflict",
    { accountId },
    cid,
  );

  return fetchAccountSequence(server, accountId, cid);
}

/**
 * Builds a SequenceError from a raw submission error returned by Horizon.
 * Returns null when the error is not sequence-related.
 */
export function classifySequenceError(
  error: unknown,
  accountId: string,
  usedSequence?: string,
  currentSequence?: string,
): SequenceError | null {
  if (isBadSeqError(error)) {
    return {
      code: "tx_bad_seq",
      message:
        "The transaction sequence number does not match the account. " +
        "Refresh the account sequence and rebuild the transaction.",
      accountId,
      usedSequence,
      currentSequence,
    };
  }
  if (isAccountNotFoundError(error)) {
    return {
      code: "account_not_found",
      message: `Account ${accountId} does not exist on the network.`,
      accountId,
      usedSequence,
    };
  }
  return null;
}

/**
 * Validates that a planned sequence number is correct before signing and
 * submitting. Fetches the current on-chain sequence and returns a SequenceError
 * if the planned value would be rejected.
 *
 * The correct next sequence number must be exactly currentOnChain + 1. This
 * function enforces that invariant without letting callers use a stale value.
 */
export async function validateSequenceBeforeSubmit(
  server: HorizonServerLike,
  accountId: string,
  plannedSequence: string,
  correlationId?: string,
): Promise<{ valid: true; info: AccountSequenceInfo } | { valid: false; error: SequenceError }> {
  const cid = correlationId ?? generateCorrelationId();
  let info: AccountSequenceInfo;

  try {
    info = await fetchAccountSequence(server, accountId, cid);
  } catch (err: unknown) {
    // Re-throw typed SequenceError from fetchAccountSequence
    return { valid: false, error: err as SequenceError };
  }

  // The expected next sequence is currentOnChain + 1
  const expectedNext = (BigInt(info.sequence) + 1n).toString();
  if (plannedSequence !== expectedNext) {
    const se: SequenceError = {
      code: isSequenceStale(plannedSequence, expectedNext) ? "stale_sequence" : "tx_bad_seq",
      message:
        `Planned sequence ${plannedSequence} does not match expected next sequence ` +
        `${expectedNext} for account ${accountId}.`,
      accountId,
      usedSequence: plannedSequence,
      currentSequence: info.sequence,
    };
    logBlockchainOperation(
      "warn",
      "Sequence validation failed before submission",
      {
        accountId,
        plannedSequence,
        expectedNext,
        currentOnChain: info.sequence,
        code: se.code,
      },
      cid,
    );
    return { valid: false, error: se };
  }

  logBlockchainOperation(
    "info",
    "Sequence validated successfully before submission",
    { accountId, plannedSequence, currentOnChain: info.sequence },
    cid,
  );

  return { valid: true, info };
}

// ── Factory helper ────────────────────────────────────────────────────────────

/**
 * Creates a Horizon server instance from a URL.
 * Provided as a convenience; callers may pass their own server instance instead.
 */
export function createHorizonServer(horizonUrl: string): StellarSdk.Horizon.Server {
  return new StellarSdk.Horizon.Server(horizonUrl);
}
