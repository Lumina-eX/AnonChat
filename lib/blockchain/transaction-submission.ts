/**
 * Stellar transaction submission safety layer.
 *
 * Centralises submission handling for every Stellar operation in the app:
 *  - a single submission attempt per signed transaction (no blind resubmits),
 *  - classification of submission failures, separating definitive rejections,
 *    sequence conflicts, rate-limit refusals, and ambiguous network answers,
 *  - recovery for ambiguous outcomes by querying the transaction on-chain
 *    before success or failure is reported,
 *  - retry-eligibility evaluation so callers only retry when it is safe.
 *
 * All Horizon access is injected (`submit`, `getTransaction`), which keeps the
 * module unit-testable and reusable across wallet, escrow, payment and dispute
 * workflows.
 */

import { classifySequenceError } from "./account-sequence";
import { logBlockchainOperation, generateCorrelationId } from "./logger";
import type {
  StellarTransaction,
  SubmissionFailureKind,
  TransactionRetryEligibility,
} from "@/types/blockchain";

export interface SubmissionFailure {
  kind: SubmissionFailureKind;
  code: string | null;
  message: string;
  retryEligibility: TransactionRetryEligibility;
  /** True when the outcome must be verified on-chain before any retry. */
  requiresOutcomeVerification: boolean;
  diagnostics: {
    errorType: string;
    errorCode: string | null;
    retryable: boolean;
    rawMessage: string;
  };
}

export type SafeSubmissionStatus = "confirmed" | "failed" | "unknown_outcome";

export interface SafeSubmissionResult {
  status: SafeSubmissionStatus;
  /** True only when the network (or an on-chain lookup) proved the outcome. */
  verified: boolean;
  transactionHash?: string | null;
  ledger?: number | null;
  feeCharged?: string | null;
  /** Present when the ambiguous outcome was resolved by a status query. */
  recoveryUsed?: boolean;
  failure?: SubmissionFailure;
  errorMessage?: string;
}

export type SubmissionResultLike = {
  hash?: string;
  ledger?: number;
  fee_charged?: string | number;
  successful?: boolean;
};

function errorStatus(error: unknown): number | null {
  const candidate = error as { response?: { status?: number }; status?: number } | null;
  return candidate?.response?.status ?? candidate?.status ?? null;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : "Unknown submission error";
}

function errorName(error: unknown): string {
  return (error as { name?: string } | null)?.name || "UnknownError";
}

function loweredMessage(error: unknown): string {
  return errorMessage(error).toLowerCase();
}

function horizonResultCodes(error: unknown): { transaction: string | null; operations: string | null } {
  const candidate = error as {
    extras?: { result_codes?: { transaction?: string | string[]; operations?: string[] } };
    response?: { data?: { extras?: { result_codes?: { transaction?: string | string[]; operations?: string[] } } } };
  } | null;
  const raw =
    candidate?.extras?.result_codes ??
    candidate?.response?.data?.extras?.result_codes ??
    null;

  const join = (value: string | string[] | undefined) =>
    Array.isArray(value) ? value.join(",") : (value ?? null);

  return {
    transaction: join(raw?.transaction),
    operations: join(raw?.operations),
  };
}

function isRateLimitRefusal(error: unknown): boolean {
  const status = errorStatus(error);
  if (status === 429) return true;
  const lowered = loweredMessage(error);
  return lowered.includes("rate limit") || lowered.includes("too many requests");
}

/**
 * Ambiguous failures: the request may or may not have reached Horizon and been
 * applied. Timeouts, socket resets and gateway errors all fall here. These must
 * never trigger an automatic resubmission of the same signed transaction.
 */
export function isAmbiguousNetworkError(error: unknown): boolean {
  const status = errorStatus(error);
  const lowered = loweredMessage(error);
  const name = errorName(error).toLowerCase();

  if (
    status === 502 ||
    status === 503 ||
    status === 504 ||
    status === null && (lowered.includes("502") || lowered.includes("503") || lowered.includes("504"))
  ) {
    return true;
  }

  return (
    lowered.includes("timeout") ||
    lowered.includes("timed out") ||
    lowered.includes("network") ||
    lowered.includes("econnreset") ||
    lowered.includes("econnrefused") ||
    lowered.includes("enotfound") ||
    lowered.includes("socket hang up") ||
    lowered.includes("socket") ||
    lowered.includes("aborted") ||
    lowered.includes("fetch failed") ||
    name.includes("timeouterror") ||
    name.includes("networkerror") ||
    name.includes("badresponseerror")
  );
}

const REJECTION_RESULT_CODES = [
  "tx_failed",
  "tx_insufficient_fee",
  "tx_no_source_account",
  "tx_too_early",
  "tx_too_late",
  "tx_expired",
  "tx_bad_auth",
  "tx_bad_auth_extra",
  "tx_missing_change",
  "tx_malformed",
  "op_underfunded",
  "op_no_destination",
  "op_bad_auth",
  "op_no_issuer",
];

/**
 * Classifies a submission failure.
 *
 * `sequence_conflict` — definitively rejected; retry only after refreshing the
 *   account sequence and rebuilding the transaction.
 * `ambiguous_network` — outcome unknown; verify on-chain before anything else.
 * `retryable_network` — clean refusal (Horizon rate limit) that never applied
 *   the transaction, so a fresh attempt is safe.
 * `rejected` — the network refused the transaction for a permanent reason.
 */
export function classifySubmissionFailure(error: unknown): SubmissionFailure {
  const diagnostics = {
    errorType: errorName(error),
    errorCode: errorStatus(error)?.toString() ?? null,
    retryable: false,
    rawMessage: errorMessage(error),
  };

  const sequenceFailure = classifySequenceError(error);
  if (sequenceFailure) {
    return {
      kind: "sequence_conflict",
      code: (sequenceFailure.diagnostics.resultCode as string | null) ?? "tx_bad_seq",
      message: sequenceFailure.message,
      retryEligibility: "retry_blocked_sequence_refresh_required",
      requiresOutcomeVerification: false,
      diagnostics: {
        ...diagnostics,
        errorCode:
          (sequenceFailure.diagnostics.resultCode as string | null) ?? diagnostics.errorCode,
      },
    };
  }

  const resultCodes = horizonResultCodes(error);
  const combinedCodes = `${resultCodes.transaction ?? ""},${resultCodes.operations ?? ""}`;

  if (isRateLimitRefusal(error)) {
    return {
      kind: "retryable_network",
      code: "429",
      message:
        "Stellar Horizon rate limited the submission request. The transaction was not applied; retry with a fresh transaction.",
      retryEligibility: "retry_eligible",
      requiresOutcomeVerification: false,
      diagnostics: { ...diagnostics, retryable: true },
    };
  }

  if (isAmbiguousNetworkError(error)) {
    return {
      kind: "ambiguous_network",
      code: resultCodes.transaction ?? diagnostics.errorCode,
      message:
        "The submission request failed ambiguously. The transaction outcome is unknown until verified on-chain.",
      retryEligibility: "retry_blocked_unknown_outcome",
      requiresOutcomeVerification: true,
      diagnostics: { ...diagnostics, retryable: true },
    };
  }

  const lowered = loweredMessage(error);
  const rejectedByResultCode =
    resultCodes.transaction !== null || REJECTION_RESULT_CODES.some((code) => combinedCodes.includes(code) || lowered.includes(code));
  const horizonClientError = (diagnostics.errorCode ?? "").startsWith("4");

  if (rejectedByResultCode || horizonClientError) {
    return {
      kind: "rejected",
      code: resultCodes.transaction ?? diagnostics.errorCode,
      message:
        "Stellar rejected the transaction. Update the transaction (fee, sequence, or operations) before trying again.",
      retryEligibility: "retry_blocked_non_retryable",
      requiresOutcomeVerification: false,
      diagnostics,
    };
  }

  return {
    kind: "unknown_error",
    code: resultCodes.transaction ?? diagnostics.errorCode,
    message: "Transaction submission failed for an unknown reason.",
    retryEligibility: "retry_blocked_unknown_outcome",
    requiresOutcomeVerification: true,
    diagnostics,
  };
}

/** Applies the attempt budget to a classified failure. */
export function evaluateRetryEligibility({
  failure,
  attemptCount,
  maxAttempts,
}: {
  failure: SubmissionFailure;
  attemptCount: number;
  maxAttempts: number;
}): TransactionRetryEligibility {
  if (attemptCount >= maxAttempts) {
    return "retry_blocked_max_attempts";
  }
  return failure.retryEligibility;
}

/**
 * Queries the network for the transaction record until it is found or the
 * attempts run out. A missing record is reported as `unknown_outcome`, never
 * as failure: absence of evidence is not a rejection.
 */
export async function recoverSubmissionOutcome({
  transactionHash,
  getTransaction,
  pollAttempts = 2,
  pollDelayMs = 0,
  correlationId,
}: {
  transactionHash: string;
  getTransaction: (hash: string) => Promise<StellarTransaction | null>;
  pollAttempts?: number;
  pollDelayMs?: number;
  correlationId?: string;
}): Promise<SafeSubmissionResult> {
  for (let attempt = 1; attempt <= Math.max(1, pollAttempts); attempt++) {
    try {
      const record = await getTransaction(transactionHash);
      if (record) {
        const confirmed = record.successful === true;
        logBlockchainOperation(
          confirmed ? "info" : "warn",
          "Resolved ambiguous submission outcome from Horizon",
          {
            transactionHash,
            successful: record.successful,
            ledger: record.ledger,
            pollAttempt: attempt,
          },
          correlationId,
        );
        return {
          status: confirmed ? "confirmed" : "failed",
          verified: true,
          transactionHash,
          ledger: record.ledger ?? null,
          recoveryUsed: true,
          failure: confirmed
            ? undefined
            : {
                kind: "rejected",
                code: "tx_failed",
                message: "The transaction was included in the ledger but failed.",
                retryEligibility: "retry_blocked_non_retryable",
                requiresOutcomeVerification: false,
                diagnostics: {
                  errorType: "OnChainVerification",
                  errorCode: "tx_failed",
                  retryable: false,
                  rawMessage: "Transaction record reports successful=false",
                },
              },
        };
      }
    } catch (error) {
      logBlockchainOperation(
        "warn",
        "Outcome verification query failed",
        {
          transactionHash,
          pollAttempt: attempt,
          error: {
            type: errorName(error),
            message: errorMessage(error),
          },
        },
        correlationId,
      );
    }

    if (attempt < pollAttempts && pollDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, pollDelayMs));
    }
  }

  return {
    status: "unknown_outcome",
    verified: false,
    transactionHash,
    recoveryUsed: true,
    failure: {
      kind: "ambiguous_network",
      code: null,
      message:
        "The transaction could not be found on-chain after an ambiguous failure. Its outcome remains unknown; verify before retrying.",
      retryEligibility: "retry_blocked_unknown_outcome",
      requiresOutcomeVerification: true,
      diagnostics: {
        errorType: "OutcomeVerification",
        errorCode: null,
        retryable: false,
        rawMessage: "Transaction record not found",
      },
    },
  };
}

/**
 * Validates that a Horizon submission response proves acceptance.
 * A response only counts when it carries a transaction hash and does not flag
 * the transaction as unsuccessful; ledger/fee fields strengthen the evidence.
 */
export function submissionResponseProvesAcceptance(
  result: SubmissionResultLike,
): boolean {
  if (!result || typeof result.hash !== "string" || result.hash.length === 0) {
    return false;
  }
  if (result.successful === false) return false;
  if (typeof result.ledger === "number" && result.ledger <= 0) return false;
  return true;
}

/**
 * Submits a Stellar transaction exactly once and determines its outcome
 * safely:
 *  - acceptance is only reported when the Horizon response proves it, or when
 *    an on-chain verification confirms the transaction record,
 *  - ambiguous failures trigger outcome recovery (never a resubmission),
 *  - definitive failures and sequence conflicts come back with retry guidance.
 *
 * The same signed transaction is never submitted twice by this function.
 */
export async function submitTransactionSafely({
  submit,
  transactionHash,
  getTransaction,
  verifySubmission,
  attemptCount = 1,
  maxAttempts = 3,
  pollAttempts,
  pollDelayMs,
  correlationId,
}: {
  /** Performs the single network submission of the signed transaction. */
  submit: () => Promise<SubmissionResultLike>;
  /** Hash of the signed transaction, known before submission. */
  transactionHash?: string;
  /** Horizon lookup used for outcome recovery. */
  getTransaction?: (hash: string) => Promise<StellarTransaction | null>;
  /** Optional extra acceptance check over the submission response. */
  verifySubmission?: (result: SubmissionResultLike) => Promise<boolean> | boolean;
  attemptCount?: number;
  maxAttempts?: number;
  pollAttempts?: number;
  pollDelayMs?: number;
  correlationId?: string;
}): Promise<SafeSubmissionResult & { result?: SubmissionResultLike }> {
  const cid = correlationId ?? generateCorrelationId();

  let result: SubmissionResultLike;
  try {
    result = await submit();
  } catch (error) {
    const failure = classifySubmissionFailure(error);
    const eligibility = evaluateRetryEligibility({ failure, attemptCount, maxAttempts });

    logBlockchainOperation(
      failure.kind === "ambiguous_network" ? "warn" : "error",
      "Stellar transaction submission failed",
      {
        transactionHash: transactionHash ?? undefined,
        failureKind: failure.kind,
        retryEligibility: eligibility,
        requiresOutcomeVerification: failure.requiresOutcomeVerification,
        failureDiagnostics: failure.diagnostics,
      },
      cid,
    );

    if (failure.requiresOutcomeVerification && transactionHash && getTransaction) {
      const recovered = await recoverSubmissionOutcome({
        transactionHash,
        getTransaction,
        pollAttempts,
        pollDelayMs,
        correlationId: cid,
      });
      if (recovered.status !== "unknown_outcome") {
        return recovered;
      }
      return { ...recovered, transactionHash };
    }

    return {
      status: failure.kind === "ambiguous_network" || failure.kind === "unknown_error"
        ? "unknown_outcome"
        : "failed",
      verified: false,
      transactionHash: transactionHash ?? undefined,
      failure: { ...failure, retryEligibility: eligibility },
      errorMessage: failure.message,
    };
  }

  const provesAcceptance =
    submissionResponseProvesAcceptance(result) &&
    (verifySubmission ? await verifySubmission(result) : true);

  if (provesAcceptance) {
    logBlockchainOperation(
      "info",
      "Stellar transaction submission accepted",
      {
        transactionHash: result.hash ?? transactionHash ?? undefined,
        ledger: result.ledger ?? null,
        verified: true,
      },
      cid,
    );
    return {
      status: "confirmed",
      verified: true,
      transactionHash: result.hash ?? transactionHash ?? undefined,
      ledger: result.ledger ?? null,
      feeCharged:
        result.fee_charged === undefined || result.fee_charged === null
          ? null
          : String(result.fee_charged),
      result,
    };
  }

  // The response did not prove acceptance (no hash, explicit unsuccessful
  // flag, or caller-supplied verification failed): fall back to an on-chain
  // lookup before reporting anything to the user.
  const hash = result.hash ?? transactionHash;
  if (hash && getTransaction) {
    const recovered = await recoverSubmissionOutcome({
      transactionHash: hash,
      getTransaction,
      pollAttempts,
      pollDelayMs,
      correlationId: cid,
    });
    return { ...recovered, result };
  }

  logBlockchainOperation(
    "warn",
    "Stellar submission response could not be verified",
    {
      transactionHash: hash ?? undefined,
      hasHash: Boolean(result.hash),
      successfulFlag: result.successful ?? null,
    },
    cid,
  );

  return {
    status: "unknown_outcome",
    verified: false,
    transactionHash: hash ?? undefined,
    result,
    failure: {
      kind: "unknown_error",
      code: null,
      message:
        "The submission response did not prove the transaction was applied, and on-chain verification was unavailable.",
      retryEligibility: "retry_blocked_unknown_outcome",
      requiresOutcomeVerification: true,
      diagnostics: {
        errorType: "SubmissionVerification",
        errorCode: null,
        retryable: false,
        rawMessage: "Acceptance not proven by submission response",
      },
    },
  };
}

/** Only confirmed-and-verified results may change application state. */
export function shouldApplyStateChanges(
  result: SafeSubmissionResult,
): boolean {
  return result.status === "confirmed" && result.verified;
}
