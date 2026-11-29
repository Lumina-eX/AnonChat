/**
 * Transaction Submission Service
 *
 * Centralises transaction preparation, submission, response validation, and
 * status tracking. The service is the single entry point for sending a Stellar
 * transaction; it enforces the following invariants:
 *
 * 1. Sequence is validated against the network before submission.
 * 2. Submission errors that may indicate prior acceptance move the transaction
 *    to unknown_outcome, not to retry_eligible.
 * 3. Definitive rejections (tx_bad_seq, tx_bad_auth, etc.) move to failed or
 *    retry_eligible depending on whether a retry is safe.
 * 4. Successful submissions move to submitted; confirmation requires calling
 *    the recovery/verification workflow separately.
 * 5. All lifecycle changes are logged with a consistent correlationId.
 */

import * as StellarSdk from "@stellar/stellar-sdk";
import { logBlockchainOperation, generateCorrelationId } from "@/lib/blockchain/logger";
import {
  validateSequenceBeforeSubmit,
  classifySequenceError,
  type HorizonServerLike,
  type SequenceError,
  type AccountSequenceInfo,
} from "./sequence-manager";
import {
  createReliableTransactionContext,
  applyReliableAction,
  type ReliableTransactionContext,
  type ReliableTransactionAction,
} from "./transaction-state-model";

// ── Types ─────────────────────────────────────────────────────────────────────

/**
 * Input required to prepare a transaction for submission.
 */
export interface PrepareTransactionInput {
  /** Stellar public key of the source account. */
  sourceAccountId: string;
  /** Horizon server used for sequence lookup. */
  server: HorizonServerLike;
  /** Fee in stroops per operation. Defaults to 100. */
  baseFeeStroops?: number;
  /** Transaction timeout in seconds. Defaults to 30. */
  timeoutSeconds?: number;
  /** Network passphrase (defaults to testnet). */
  networkPassphrase?: string;
  /** Correlation ID for log tracing. */
  correlationId?: string;
}

/**
 * Result of a successful transaction preparation.
 */
export interface PrepareTransactionResult {
  /** Horizon account object for transaction building. */
  account: StellarSdk.Account;
  /** Validated sequence info at preparation time. */
  sequenceInfo: AccountSequenceInfo;
  /** Transaction builder, ready for operations. */
  builder: StellarSdk.TransactionBuilder;
  /** Context tracking the preparation state. */
  context: ReliableTransactionContext;
}

/**
 * Minimal abstraction over a Stellar transaction for injection in tests.
 */
export interface TransactionLike {
  toEnvelope(): { toXDR(): Buffer };
  toXDR(): string;
  hash(networkPassphrase: string): Buffer;
}

/**
 * Abstraction over Horizon Server's transaction submission.
 */
export interface SubmissionServerLike extends HorizonServerLike {
  submitTransaction(
    tx: StellarSdk.Transaction,
  ): Promise<StellarSdk.Horizon.HorizonApi.SubmitTransactionResponse>;
}

/**
 * Input required to submit a prepared and signed transaction.
 */
export interface SubmitTransactionInput {
  /** The signed Stellar transaction. */
  transaction: StellarSdk.Transaction;
  /** Horizon server for submission. */
  server: SubmissionServerLike;
  /** Context created during preparation. */
  context: ReliableTransactionContext;
  /** Source account ID (for sequence validation). */
  sourceAccountId: string;
  /** Network passphrase for hash derivation. */
  networkPassphrase?: string;
  /** Explorer URL template, e.g. "https://stellar.expert/explorer/testnet/tx/{hash}". */
  explorerBaseUrl?: string;
}

/**
 * Result of a submission attempt.
 */
export interface SubmitTransactionResult {
  /** Final context after the submission attempt. */
  context: ReliableTransactionContext;
  /**
   * True when Horizon accepted the transaction (HTTP 200).
   * The transaction is not yet confirmed at this point.
   */
  accepted: boolean;
  /** Horizon's response body when available. */
  horizonResponse?: StellarSdk.Horizon.HorizonApi.SubmitTransactionResponse;
  /** Error detail when accepted is false. */
  error?: string;
  /** Sequence error detail when the rejection was sequence-related. */
  sequenceError?: SequenceError;
}

// ── Error classification ──────────────────────────────────────────────────────

/**
 * Result-code strings from Horizon that mean the transaction was definitively
 * rejected and can safely be retried with the same intent (after rebuilding).
 */
const SAFE_TO_RETRY_CODES = new Set([
  "tx_bad_seq",
  "tx_insufficient_fee",
  "tx_too_early",
  "tx_too_late",
]);

/**
 * Result-code strings that indicate the transaction was rejected definitively
 * and should not be retried without user intervention.
 */
const NON_RETRYABLE_CODES = new Set([
  "tx_bad_auth",
  "tx_bad_auth_extra",
  "tx_no_account",
  "tx_not_supported",
  "tx_fee_bump_inner_failed",
  "tx_bad_minseq_age_or_gap",
]);

/**
 * Network-level error patterns that mean the outcome is ambiguous — Horizon
 * may or may not have processed the transaction before the error was thrown.
 */
const AMBIGUOUS_ERROR_PATTERNS = [
  "timeout",
  "econnreset",
  "econnrefused",
  "socket hang up",
  "network",
  "503",
  "504",
  "502",
  "enotfound",
];

function extractResultCode(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;
  const e = error as Record<string, unknown>;
  const extras = e["extras"] as Record<string, unknown> | undefined;
  const codes = extras?.["result_codes"] as Record<string, unknown> | undefined;
  return (codes?.["transaction"] as string) ?? null;
}

function isAmbiguousNetworkError(error: unknown): boolean {
  if (!error) return false;
  const msg = String(
    (error as Record<string, unknown>)["message"] ?? error,
  ).toLowerCase();
  return AMBIGUOUS_ERROR_PATTERNS.some((p) => msg.includes(p));
}

function buildExplorerUrl(txHash: string, baseUrl?: string): string {
  const base =
    baseUrl ?? "https://stellar.expert/explorer/testnet/tx";
  return `${base}/${txHash}`;
}

// ── Preparation ───────────────────────────────────────────────────────────────

/**
 * Prepares a transaction by:
 * 1. Fetching and validating the current account sequence from Horizon.
 * 2. Creating a TransactionBuilder with correct timeout and fee settings.
 * 3. Returning a context in pending_submission state.
 *
 * Always call this fresh — never reuse a stale Account object across attempts.
 */
export async function prepareTransaction(
  input: PrepareTransactionInput,
): Promise<PrepareTransactionResult> {
  const cid = input.correlationId ?? generateCorrelationId();
  const networkPassphrase =
    input.networkPassphrase ?? StellarSdk.Networks.TESTNET;
  const timeoutSeconds = input.timeoutSeconds ?? 30;
  const baseFeeStroops = input.baseFeeStroops ?? 100;

  logBlockchainOperation(
    "info",
    "Preparing Stellar transaction",
    { sourceAccountId: input.sourceAccountId, timeoutSeconds, baseFeeStroops },
    cid,
  );

  // We build a temporary Account just to derive the expected next sequence
  // before full validation. This is overwritten after validation.
  let account: StellarSdk.Account;
  let sequenceInfo: AccountSequenceInfo;

  // Load account to get a fresh Account object — Horizon returns current sequence
  try {
    const raw = await input.server.loadAccount(input.sourceAccountId);
    // StellarSdk.Account increments sequence on each call to incrementSequenceNumber
    account = new StellarSdk.Account(raw.id, raw.sequence);
    sequenceInfo = {
      accountId: raw.id,
      sequence: raw.sequence,
      xlmBalance:
        (raw.balances as Array<{ asset_type: string; balance: string }>).find(
          (b) => b.asset_type === "native",
        )?.balance ?? "0",
      fetchedAt: new Date().toISOString(),
    };
  } catch (err: unknown) {
    // If the account was not found, re-throw as a plain Error so callers can
    // distinguish it from submission failures.
    const msg = err instanceof Error ? err.message : String(err);
    logBlockchainOperation(
      "error",
      "Failed to load account for transaction preparation",
      { sourceAccountId: input.sourceAccountId, error: msg },
      cid,
    );
    throw new Error(`Cannot prepare transaction: ${msg}`);
  }

  // Validate the sequence we are about to use. The Account constructor already
  // stores the current on-chain sequence; TransactionBuilder will call
  // incrementSequenceNumber() when building, so the transaction will use
  // sequence + 1. We validate that +1 value is correct.
  const plannedSequence = (BigInt(sequenceInfo.sequence) + 1n).toString();
  const validation = await validateSequenceBeforeSubmit(
    input.server,
    input.sourceAccountId,
    plannedSequence,
    cid,
  );

  if (!validation.valid) {
    logBlockchainOperation(
      "warn",
      "Sequence validation failed during preparation",
      {
        sourceAccountId: input.sourceAccountId,
        plannedSequence,
        errorCode: validation.error.code,
        errorMessage: validation.error.message,
      },
      cid,
    );
    throw validation.error;
  }

  const builder = new StellarSdk.TransactionBuilder(account, {
    fee: String(baseFeeStroops),
    networkPassphrase,
  }).setTimeout(timeoutSeconds);

  const context = createReliableTransactionContext({
    sourceAccount: input.sourceAccountId,
    correlationId: cid,
  });

  logBlockchainOperation(
    "info",
    "Transaction preparation complete",
    {
      sourceAccountId: input.sourceAccountId,
      sequence: sequenceInfo.sequence,
      contextId: context.id,
    },
    cid,
  );

  return { account, sequenceInfo, builder, context };
}

// ── Submission ────────────────────────────────────────────────────────────────

/**
 * Submits a signed Stellar transaction to Horizon and classifies the response:
 *
 * - HTTP 200 → submitted (accepted by the network; not yet confirmed)
 * - tx_bad_seq → retry_eligible (safe to rebuild with refreshed sequence)
 * - Other definitive rejections → failed or retry_eligible per code
 * - Network/timeout errors → unknown_outcome (do NOT retry blindly)
 *
 * The caller must call the recovery workflow after any unknown_outcome before
 * triggering a retry.
 */
export async function submitTransaction(
  input: SubmitTransactionInput,
): Promise<SubmitTransactionResult> {
  const cid = input.context.correlationId ?? generateCorrelationId();
  const networkPassphrase =
    input.networkPassphrase ?? StellarSdk.Networks.TESTNET;

  // Derive the transaction hash before submission so we have it regardless of outcome
  const txHash = input.transaction
    .hash(networkPassphrase)
    .toString("hex");

  const sequenceNumber = input.transaction.sequence;
  const explorerUrl = buildExplorerUrl(txHash, input.explorerBaseUrl);

  logBlockchainOperation(
    "info",
    "Submitting transaction to Stellar network",
    {
      sourceAccountId: input.sourceAccountId,
      transactionHash: txHash,
      sequenceNumber,
    },
    cid,
  );

  try {
    const response = await input.server.submitTransaction(input.transaction);

    // HTTP 200 — Horizon accepted the transaction envelope
    const { context: submitted } = applyReliableAction(input.context, {
      type: "SUBMIT",
      transactionHash: txHash,
      sequenceNumber,
      feeCharged: response.fee_charged ? String(response.fee_charged) : undefined,
      explorerUrl,
    });

    logBlockchainOperation(
      "info",
      "Transaction accepted by Horizon",
      {
        transactionHash: txHash,
        sequenceNumber,
        ledger: response.ledger,
        feeCharged: response.fee_charged,
      },
      cid,
    );

    return {
      context: submitted,
      accepted: true,
      horizonResponse: response,
    };
  } catch (err: unknown) {
    return classifyAndHandleSubmissionError({
      error: err,
      txHash,
      sequenceNumber,
      explorerUrl,
      sourceAccountId: input.sourceAccountId,
      context: input.context,
      correlationId: cid,
    });
  }
}

// ── Error classification helper ───────────────────────────────────────────────

function classifyAndHandleSubmissionError(params: {
  error: unknown;
  txHash: string;
  sequenceNumber: string;
  explorerUrl: string;
  sourceAccountId: string;
  context: ReliableTransactionContext;
  correlationId: string;
}): SubmitTransactionResult {
  const { error, txHash, sequenceNumber, sourceAccountId, context, correlationId } = params;
  const resultCode = extractResultCode(error);
  const errorMsg =
    error instanceof Error
      ? error.message
      : String((error as Record<string, unknown>)?.["message"] ?? error);

  logBlockchainOperation(
    "warn",
    "Transaction submission failed",
    {
      sourceAccountId,
      transactionHash: txHash,
      resultCode: resultCode ?? "unknown",
      errorMessage: errorMsg,
      isAmbiguous: isAmbiguousNetworkError(error),
    },
    correlationId,
  );

  // Network/timeout error — outcome is ambiguous; do NOT retry automatically
  if (isAmbiguousNetworkError(error) && !resultCode) {
    const { context: unknown } = applyReliableAction(context, {
      type: "UNKNOWN_OUTCOME",
      errorMessage: `Ambiguous network error during submission: ${errorMsg}`,
      errorCode: "horizon_unavailable",
    });
    return {
      context: unknown,
      accepted: false,
      error: errorMsg,
    };
  }

  // Sequence conflict — safe to rebuild with a fresh sequence
  const seqError = classifySequenceError(
    error,
    sourceAccountId,
    sequenceNumber,
  );
  if (seqError?.code === "tx_bad_seq") {
    const { context: eligible } = applyReliableAction(context, {
      type: "MARK_RETRY_ELIGIBLE",
      reason: `Sequence conflict (tx_bad_seq). Refresh sequence and rebuild. Used: ${sequenceNumber}`,
    });
    return {
      context: eligible,
      accepted: false,
      error: seqError.message,
      sequenceError: seqError,
    };
  }

  // Definitive rejections that are safe to retry after rebuilding
  if (resultCode && SAFE_TO_RETRY_CODES.has(resultCode) && resultCode !== "tx_bad_seq") {
    const { context: eligible } = applyReliableAction(context, {
      type: "MARK_RETRY_ELIGIBLE",
      reason: `Transaction rejected with ${resultCode}. Safe to rebuild and retry.`,
    });
    return {
      context: eligible,
      accepted: false,
      error: `Transaction rejected: ${resultCode}`,
    };
  }

  // Non-retryable definitive rejections
  if (resultCode && NON_RETRYABLE_CODES.has(resultCode)) {
    const { context: failed } = applyReliableAction(context, {
      type: "FAIL",
      errorMessage: `Transaction definitively rejected: ${resultCode}. ${errorMsg}`,
      errorCode: resultCode,
    });
    return {
      context: failed,
      accepted: false,
      error: `Non-retryable rejection: ${resultCode}`,
    };
  }

  // Unknown error code — treat as potentially ambiguous to be safe
  const { context: unknown } = applyReliableAction(context, {
    type: "UNKNOWN_OUTCOME",
    errorMessage: `Unclassified submission error: ${resultCode ?? "unknown"} — ${errorMsg}`,
    errorCode: resultCode ?? undefined,
  });
  return {
    context: unknown,
    accepted: false,
    error: errorMsg,
  };
}

// ── Retry scheduling ──────────────────────────────────────────────────────────

/**
 * Schedules a retry by transitioning a retry_eligible context back to
 * pending_submission. Returns an error message when retry is not permitted.
 */
export function scheduleRetry(
  context: ReliableTransactionContext,
): { context: ReliableTransactionContext; error?: string } {
  if (context.state !== "retry_eligible") {
    return {
      context,
      error: `Cannot schedule retry from state '${context.state}'. Only retry_eligible transactions may be retried.`,
    };
  }
  if (context.attemptCount >= context.maxAttempts) {
    const { context: blocked } = applyReliableAction(context, {
      type: "MARK_RETRY_BLOCKED",
      reason: `Max submission attempts (${context.maxAttempts}) reached.`,
    });
    return {
      context: blocked,
      error: `Max submission attempts (${context.maxAttempts}) reached.`,
    };
  }
  return applyReliableAction(context, { type: "SCHEDULE_RETRY" });
}

// ── Confirmation ──────────────────────────────────────────────────────────────

/**
 * Marks a submitted transaction as confirmed after the caller has verified
 * it appears in the ledger via the Horizon API or the recovery workflow.
 *
 * Application state must only be updated after calling this function
 * (i.e. after verification, not after submission).
 */
export function markConfirmed(
  context: ReliableTransactionContext,
  ledger: number,
  feeCharged?: string,
): { context: ReliableTransactionContext; error?: string } {
  return applyReliableAction(context, {
    type: "CONFIRM",
    ledger,
    feeCharged,
  });
}
