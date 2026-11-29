/**
 * Recovery Workflow
 *
 * Handles the ambiguous-outcome path that arises when a Stellar transaction
 * submission returns a network or timeout error rather than a clear accept or
 * reject response. In that case the transaction may or may not have been
 * included in a ledger.
 *
 * The recovery workflow:
 *
 * 1. Accepts a context in unknown_outcome state.
 * 2. Queries Horizon for the transaction by hash.
 * 3. If Horizon confirms success → transitions to confirmed.
 * 4. If Horizon returns a definitive failure → transitions to failed.
 * 5. If Horizon does not know the transaction → it was never accepted;
 *    transitions to retry_eligible only when the sequence is still valid.
 * 6. If Horizon is unreachable during verification → leaves state as
 *    unknown_outcome and reports the verification attempt.
 *
 * This workflow enforces the principle that retries must only happen after the
 * outcome is known to be safe. It is intentionally separate from the submission
 * service so that callers must explicitly invoke verification.
 */

import { logBlockchainOperation, generateCorrelationId } from "@/lib/blockchain/logger";
import {
  applyReliableAction,
  requiresVerification,
  type ReliableTransactionContext,
} from "./transaction-state-model";
import {
  fetchAccountSequence,
  isSequenceStale,
  type HorizonServerLike,
  type SequenceError,
} from "./sequence-manager";

// ── Types ─────────────────────────────────────────────────────────────────────

/**
 * Result returned by the transaction status query.
 */
export type TransactionStatusResult =
  | { found: true; successful: true; ledger: number; feeCharged: string | null }
  | { found: true; successful: false; errorMessage: string }
  | { found: false }
  | { queryError: string };

/**
 * Server interface required by the recovery workflow.
 * Extends HorizonServerLike with the ability to look up a transaction by hash.
 */
export interface RecoveryServerLike extends HorizonServerLike {
  transactions(): {
    transaction(hash: string): {
      call(): Promise<HorizonTransactionRecord>;
    };
  };
}

/**
 * Minimal shape of a Horizon transaction record.
 */
export interface HorizonTransactionRecord {
  successful: boolean;
  ledger: number;
  fee_charged: string;
  hash: string;
}

/**
 * Input for the recovery workflow.
 */
export interface RecoverTransactionInput {
  /** Context that is in unknown_outcome state. */
  context: ReliableTransactionContext;
  /** Horizon server used to query the transaction and account. */
  server: RecoveryServerLike;
  /**
   * Maximum number of verification poll attempts before giving up.
   * Defaults to 5.
   */
  maxPolls?: number;
  /**
   * Milliseconds between poll attempts.
   * Defaults to 2000.
   */
  pollIntervalMs?: number;
}

/**
 * Output of the recovery workflow.
 */
export interface RecoverTransactionResult {
  /** Final context after recovery. */
  context: ReliableTransactionContext;
  /**
   * Outcome of the recovery attempt:
   * - "confirmed"       — transaction was found on-chain and successful
   * - "failed"          — transaction was found on-chain and failed
   * - "retry_eligible"  — transaction was not found; safe to retry
   * - "retry_blocked"   — not found but sequence is stale (prior tx consumed it)
   * - "unknown"         — Horizon was unreachable; state unchanged
   */
  outcome: "confirmed" | "failed" | "retry_eligible" | "retry_blocked" | "unknown";
  /** Human-readable explanation of the outcome. */
  message: string;
}

// ── Polling helper ────────────────────────────────────────────────────────────

/**
 * Queries Horizon for a transaction by hash. Returns a typed status result.
 */
async function queryTransactionStatus(
  server: RecoveryServerLike,
  transactionHash: string,
): Promise<TransactionStatusResult> {
  try {
    const tx = await server.transactions().transaction(transactionHash).call();
    if (tx.successful) {
      return {
        found: true,
        successful: true,
        ledger: tx.ledger,
        feeCharged: tx.fee_charged ?? null,
      };
    }
    return {
      found: true,
      successful: false,
      errorMessage: "Transaction was included in a ledger but failed execution.",
    };
  } catch (err: unknown) {
    // A 404 from Horizon means the transaction is not known
    const is404 =
      typeof err === "object" &&
      err !== null &&
      (err as Record<string, unknown>)["response"] !== undefined &&
      ((err as Record<string, unknown>)["response"] as Record<string, unknown>)[
        "status"
      ] === 404;

    if (is404) {
      return { found: false };
    }

    const msg = err instanceof Error ? err.message : String(err);
    return { queryError: msg };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── Main workflow ─────────────────────────────────────────────────────────────

/**
 * Runs the recovery workflow for a transaction in unknown_outcome state.
 *
 * The workflow polls Horizon until it gets a definitive answer, the max polls
 * limit is reached, or Horizon consistently returns an error.
 */
export async function recoverTransaction(
  input: RecoverTransactionInput,
): Promise<RecoverTransactionResult> {
  const { context, server } = input;
  const maxPolls = input.maxPolls ?? 5;
  const pollIntervalMs = input.pollIntervalMs ?? 2000;
  const cid = context.correlationId ?? generateCorrelationId();

  if (!requiresVerification(context)) {
    const msg = `Recovery workflow called on context in state '${context.state}'. Only unknown_outcome contexts require recovery.`;
    logBlockchainOperation("warn", msg, { contextId: context.id }, cid);
    return { context, outcome: "unknown", message: msg };
  }

  const txHash = context.transactionHash;
  if (!txHash) {
    // If we have no hash, the submission never reached Horizon; safe to retry
    logBlockchainOperation(
      "info",
      "No transaction hash in unknown_outcome context — safe to retry",
      { contextId: context.id },
      cid,
    );
    const { context: eligible } = applyReliableAction(context, {
      type: "MARK_RETRY_ELIGIBLE",
      reason: "No transaction hash recorded; submission did not reach Horizon.",
    });
    return {
      context: eligible,
      outcome: "retry_eligible",
      message: "No transaction hash recorded; submission did not reach Horizon.",
    };
  }

  logBlockchainOperation(
    "info",
    "Starting transaction recovery workflow",
    { contextId: context.id, transactionHash: txHash, maxPolls },
    cid,
  );

  let currentContext = context;
  let lastQueryError: string | null = null;

  for (let poll = 1; poll <= maxPolls; poll++) {
    if (poll > 1) {
      await sleep(pollIntervalMs);
    }

    logBlockchainOperation(
      "info",
      `Recovery poll ${poll}/${maxPolls}`,
      { transactionHash: txHash },
      cid,
    );

    const status = await queryTransactionStatus(server, txHash);

    // Transaction found and successful
    if ("found" in status && status.found && status.successful) {
      const { context: confirmed } = applyReliableAction(currentContext, {
        type: "CONFIRM",
        ledger: status.ledger,
        feeCharged: status.feeCharged ?? undefined,
      });
      logBlockchainOperation(
        "info",
        "Recovery: transaction confirmed on-chain",
        { transactionHash: txHash, ledger: status.ledger },
        cid,
      );
      return {
        context: confirmed,
        outcome: "confirmed",
        message: `Transaction ${txHash} confirmed in ledger ${status.ledger}.`,
      };
    }

    // Transaction found but failed
    if ("found" in status && status.found && !status.successful) {
      const { context: failed } = applyReliableAction(currentContext, {
        type: "FAIL",
        errorMessage: status.errorMessage,
        errorCode: "tx_failed",
      });
      logBlockchainOperation(
        "warn",
        "Recovery: transaction failed on-chain",
        { transactionHash: txHash },
        cid,
      );
      return {
        context: failed,
        outcome: "failed",
        message: `Transaction ${txHash} was included in a ledger but failed execution.`,
      };
    }

    // Transaction not found — may not have reached the network yet
    if ("found" in status && !status.found) {
      // Before declaring it safe to retry, check whether the sequence has been
      // consumed by a different transaction (which would indicate a prior
      // successful submission we weren't aware of).
      const retryDecision = await evaluateRetryAfterNotFound(
        server,
        currentContext,
        txHash,
        cid,
      );
      return retryDecision;
    }

    // Horizon query error — log and continue polling
    if ("queryError" in status) {
      lastQueryError = status.queryError;
      logBlockchainOperation(
        "warn",
        `Recovery poll ${poll}/${maxPolls} failed with Horizon error`,
        { transactionHash: txHash, error: lastQueryError },
        cid,
      );
    }
  }

  // Max polls reached without a definitive answer
  logBlockchainOperation(
    "warn",
    "Recovery workflow exhausted max polls without definitive outcome",
    {
      transactionHash: txHash,
      maxPolls,
      lastQueryError: lastQueryError ?? "none",
    },
    cid,
  );

  return {
    context: currentContext,
    outcome: "unknown",
    message:
      `Could not determine outcome for transaction ${txHash} after ${maxPolls} attempts.` +
      (lastQueryError ? ` Last error: ${lastQueryError}` : ""),
  };
}

// ── Retry safety evaluation ───────────────────────────────────────────────────

/**
 * After Horizon returns "not found" for a transaction, checks whether the
 * account's current sequence means that transaction was already consumed by
 * a different submission.
 *
 * If the on-chain sequence is higher than the one used in the hash transaction,
 * another transaction has since been accepted — we block the retry to prevent
 * duplication.
 *
 * If the on-chain sequence is still at or below the one used, the transaction
 * was never accepted and it is safe to retry.
 */
async function evaluateRetryAfterNotFound(
  server: HorizonServerLike,
  context: ReliableTransactionContext,
  txHash: string,
  correlationId: string,
): Promise<RecoverTransactionResult> {
  const { sequenceNumber } = context;

  if (!sequenceNumber || !context.sourceAccount) {
    // No sequence info available — cannot determine safety; block retry
    const { context: blocked } = applyReliableAction(context, {
      type: "MARK_RETRY_BLOCKED",
      reason:
        "Transaction not found on-chain but source account or sequence is unknown. " +
        "Manual verification required before retrying.",
    });
    return {
      context: blocked,
      outcome: "retry_blocked",
      message:
        "Transaction not found but cannot verify sequence safety (missing source account or sequence number).",
    };
  }

  let currentSequence: string;
  try {
    const info = await fetchAccountSequence(server, context.sourceAccount, correlationId);
    currentSequence = info.sequence;
  } catch (err: unknown) {
    const msg = (err as SequenceError)?.message ?? String(err);
    logBlockchainOperation(
      "warn",
      "Recovery: failed to fetch account sequence for safety check",
      { sourceAccount: context.sourceAccount, error: msg },
      correlationId,
    );
    // Cannot verify — block the retry conservatively
    const { context: blocked } = applyReliableAction(context, {
      type: "MARK_RETRY_BLOCKED",
      reason: `Cannot verify sequence safety: ${msg}`,
    });
    return {
      context: blocked,
      outcome: "retry_blocked",
      message: `Transaction not found but could not verify sequence: ${msg}`,
    };
  }

  // The transaction used sequenceNumber as its sequence. The on-chain sequence
  // represents the last accepted transaction's sequence number.
  // If currentSequence >= sequenceNumber, something else already consumed it.
  const usedSeqBig = BigInt(sequenceNumber);
  const currentSeqBig = BigInt(currentSequence);

  if (currentSeqBig >= usedSeqBig) {
    // Sequence has been consumed — another transaction ran; block retry
    logBlockchainOperation(
      "warn",
      "Recovery: account sequence consumed by another transaction; blocking retry",
      {
        transactionHash: txHash,
        usedSequence: sequenceNumber,
        currentSequence,
      },
      correlationId,
    );
    const { context: blocked } = applyReliableAction(context, {
      type: "MARK_RETRY_BLOCKED",
      reason:
        `Account sequence ${currentSequence} has advanced past the used sequence ${sequenceNumber}. ` +
        "A different transaction may have been accepted. Retry blocked to prevent duplicate execution.",
    });
    return {
      context: blocked,
      outcome: "retry_blocked",
      message:
        `Transaction ${txHash} not found but account sequence has advanced (current: ${currentSequence}, used: ${sequenceNumber}). ` +
        "Retry blocked.",
    };
  }

  // Sequence is still fresh — the transaction genuinely never reached the network
  logBlockchainOperation(
    "info",
    "Recovery: transaction not found and sequence still valid — safe to retry",
    {
      transactionHash: txHash,
      usedSequence: sequenceNumber,
      currentSequence,
    },
    correlationId,
  );
  const { context: eligible } = applyReliableAction(context, {
    type: "MARK_RETRY_ELIGIBLE",
    reason:
      `Transaction ${txHash} not found on Horizon and sequence ${sequenceNumber} is still valid. ` +
      "Safe to rebuild and retry.",
  });
  return {
    context: eligible,
    outcome: "retry_eligible",
    message:
      `Transaction ${txHash} was not accepted by the network. Sequence is still valid; safe to retry.`,
  };
}

// ── Standalone helpers ────────────────────────────────────────────────────────

/**
 * Queries the status of a transaction by hash without altering any context.
 * Useful for polling from UI components or background workers.
 */
export async function queryTransactionOutcome(
  server: RecoveryServerLike,
  transactionHash: string,
): Promise<TransactionStatusResult> {
  return queryTransactionStatus(server, transactionHash);
}

/**
 * Returns true when the context requires the recovery workflow to run before
 * any further submission or state-change is safe.
 */
export { requiresVerification } from "./transaction-state-model";
