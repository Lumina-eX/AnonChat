/**
 * Transaction State Model for Stellar reliability utilities.
 *
 * Extends the existing TransactionConfirmationState with new states required
 * for safe submission, ambiguous outcome handling, and retry management:
 *
 *   pending_submission  — transaction is queued, not yet sent to the network
 *   submitted           — sent to Horizon; outcome not yet confirmed
 *   confirmed           — Horizon confirmed inclusion in a ledger
 *   failed              — definitively rejected by the network (non-retryable)
 *   unknown_outcome     — submission response was ambiguous (network/timeout error)
 *   retry_eligible      — outcome is known-safe to retry (e.g. pre-submit failure)
 *   retry_blocked       — retrying would risk a duplicate execution
 *
 * State transition rules enforce that retries only happen when outcome is safe.
 */

import { randomUUID } from "crypto";
import { logBlockchainOperation, generateCorrelationId } from "@/lib/blockchain/logger";

// ── Types ─────────────────────────────────────────────────────────────────────

/**
 * All lifecycle states for a reliable Stellar transaction.
 */
export type ReliableTransactionState =
  | "pending_submission"
  | "submitted"
  | "confirmed"
  | "failed"
  | "unknown_outcome"
  | "retry_eligible"
  | "retry_blocked";

/**
 * Human-readable labels and descriptions for each state.
 */
export const RELIABLE_STATE_LABELS: Record<
  ReliableTransactionState,
  { label: string; description: string }
> = {
  pending_submission: {
    label: "Pending Submission",
    description: "Transaction is prepared and queued for submission to the network.",
  },
  submitted: {
    label: "Submitted",
    description: "Transaction has been sent to the Stellar network; awaiting confirmation.",
  },
  confirmed: {
    label: "Confirmed",
    description: "Transaction was accepted and included in a ledger.",
  },
  failed: {
    label: "Failed",
    description: "Transaction was definitively rejected. Retrying is not safe.",
  },
  unknown_outcome: {
    label: "Unknown Outcome",
    description:
      "The submission response was ambiguous. Verification is required before proceeding.",
  },
  retry_eligible: {
    label: "Retry Eligible",
    description:
      "The transaction failed before reaching the network. It is safe to retry.",
  },
  retry_blocked: {
    label: "Retry Blocked",
    description:
      "The transaction may have reached the network. Retrying without verification risks duplication.",
  },
};

/**
 * Valid state transitions for the reliable transaction flow.
 *
 * Key invariant: transitions into retry_eligible are only allowed from states
 * where it is known the transaction never reached the network. Transitions into
 * unknown_outcome require explicit verification before allowing any retry.
 */
export const RELIABLE_STATE_TRANSITIONS: Record<
  ReliableTransactionState,
  ReliableTransactionState[]
> = {
  pending_submission: ["submitted", "retry_eligible", "failed", "unknown_outcome"],
  submitted: ["confirmed", "failed", "unknown_outcome"],
  confirmed: [], // terminal
  failed: [], // terminal
  unknown_outcome: ["confirmed", "failed", "retry_eligible", "retry_blocked"],
  retry_eligible: ["pending_submission", "retry_blocked"],
  retry_blocked: [], // terminal; requires manual intervention or explicit override
};

/**
 * States from which a transaction will never progress without external action.
 */
export const TERMINAL_STATES: ReadonlySet<ReliableTransactionState> = new Set([
  "confirmed",
  "failed",
  "retry_blocked",
]);

/**
 * States that indicate the transaction is actively being processed.
 */
export const ACTIVE_STATES: ReadonlySet<ReliableTransactionState> = new Set([
  "pending_submission",
  "submitted",
  "unknown_outcome",
  "retry_eligible",
]);

// ── Context ───────────────────────────────────────────────────────────────────

export interface ReliableTransactionContext {
  /** Unique identifier for this transaction flow instance. */
  id: string;
  /** Current lifecycle state. */
  state: ReliableTransactionState;
  /** Stellar transaction hash — available after submission. */
  transactionHash: string | null;
  /** Stellar account sequence number used when building this transaction. */
  sequenceNumber: string | null;
  /** Ledger sequence number — available after confirmation. */
  ledger: number | null;
  /** Fee charged in stroops — available after confirmation. */
  feeCharged: string | null;
  /** Stellar Explorer URL for the transaction. */
  explorerUrl: string | null;
  /** Error message when state is failed, unknown_outcome, or retry_blocked. */
  errorMessage: string | null;
  /** Error code for programmatic handling (e.g. "tx_bad_seq"). */
  errorCode: string | null;
  /** Number of submission attempts made. */
  attemptCount: number;
  /** Maximum allowed submission attempts. */
  maxAttempts: number;
  /** ISO timestamp when this flow was first created. */
  createdAt: string;
  /** ISO timestamp of the most recent state change. */
  updatedAt: string;
  /** ISO timestamp when the last submission was attempted. */
  lastSubmittedAt: string | null;
  /** ISO timestamp when verification was last attempted. */
  lastVerifiedAt: string | null;
  /** Optional source account public key. */
  sourceAccount: string | null;
  /** Optional correlation ID for log tracing. */
  correlationId: string;
}

// ── Actions ───────────────────────────────────────────────────────────────────

export type ReliableTransactionAction =
  | { type: "QUEUE" }
  | { type: "SUBMIT"; transactionHash: string; sequenceNumber: string; feeCharged?: string; explorerUrl?: string }
  | { type: "CONFIRM"; ledger: number; feeCharged?: string }
  | { type: "FAIL"; errorMessage: string; errorCode?: string }
  | { type: "UNKNOWN_OUTCOME"; errorMessage: string; errorCode?: string }
  | { type: "MARK_RETRY_ELIGIBLE"; reason?: string }
  | { type: "MARK_RETRY_BLOCKED"; reason?: string }
  | { type: "SCHEDULE_RETRY" };

// ── Factory ───────────────────────────────────────────────────────────────────

/**
 * Creates a fresh ReliableTransactionContext in the pending_submission state.
 */
export function createReliableTransactionContext(
  options: Partial<
    Pick<
      ReliableTransactionContext,
      "sourceAccount" | "maxAttempts" | "correlationId"
    >
  > = {},
): ReliableTransactionContext {
  const now = new Date().toISOString();
  return {
    id: randomUUID(),
    state: "pending_submission",
    transactionHash: null,
    sequenceNumber: null,
    ledger: null,
    feeCharged: null,
    explorerUrl: null,
    errorMessage: null,
    errorCode: null,
    attemptCount: 0,
    maxAttempts: options.maxAttempts ?? 3,
    createdAt: now,
    updatedAt: now,
    lastSubmittedAt: null,
    lastVerifiedAt: null,
    sourceAccount: options.sourceAccount ?? null,
    correlationId: options.correlationId ?? generateCorrelationId(),
  };
}

// ── Reducer ───────────────────────────────────────────────────────────────────

/**
 * Checks whether a state transition is valid.
 */
export function isValidReliableTransition(
  from: ReliableTransactionState,
  to: ReliableTransactionState,
): boolean {
  return RELIABLE_STATE_TRANSITIONS[from]?.includes(to) ?? false;
}

/**
 * Pure reducer: applies an action and returns the next context.
 * Throws on invalid transitions.
 */
export function reliableTransactionReducer(
  context: ReliableTransactionContext,
  action: ReliableTransactionAction,
): ReliableTransactionContext {
  const now = new Date().toISOString();

  switch (action.type) {
    case "QUEUE": {
      if (!isValidReliableTransition(context.state, "pending_submission")) {
        throw new Error(
          `Invalid transition: ${context.state} → pending_submission via QUEUE`,
        );
      }
      return {
        ...context,
        state: "pending_submission",
        errorMessage: null,
        errorCode: null,
        updatedAt: now,
      };
    }

    case "SUBMIT": {
      if (!isValidReliableTransition(context.state, "submitted")) {
        throw new Error(
          `Invalid transition: ${context.state} → submitted via SUBMIT`,
        );
      }
      return {
        ...context,
        state: "submitted",
        transactionHash: action.transactionHash,
        sequenceNumber: action.sequenceNumber,
        feeCharged: action.feeCharged ?? context.feeCharged,
        explorerUrl: action.explorerUrl ?? context.explorerUrl,
        attemptCount: context.attemptCount + 1,
        lastSubmittedAt: now,
        updatedAt: now,
      };
    }

    case "CONFIRM": {
      if (!isValidReliableTransition(context.state, "confirmed")) {
        throw new Error(
          `Invalid transition: ${context.state} → confirmed via CONFIRM`,
        );
      }
      return {
        ...context,
        state: "confirmed",
        ledger: action.ledger,
        feeCharged: action.feeCharged ?? context.feeCharged,
        errorMessage: null,
        errorCode: null,
        lastVerifiedAt: now,
        updatedAt: now,
      };
    }

    case "FAIL": {
      if (!isValidReliableTransition(context.state, "failed")) {
        throw new Error(
          `Invalid transition: ${context.state} → failed via FAIL`,
        );
      }
      return {
        ...context,
        state: "failed",
        errorMessage: action.errorMessage,
        errorCode: action.errorCode ?? null,
        updatedAt: now,
      };
    }

    case "UNKNOWN_OUTCOME": {
      if (!isValidReliableTransition(context.state, "unknown_outcome")) {
        throw new Error(
          `Invalid transition: ${context.state} → unknown_outcome via UNKNOWN_OUTCOME`,
        );
      }
      return {
        ...context,
        state: "unknown_outcome",
        errorMessage: action.errorMessage,
        errorCode: action.errorCode ?? null,
        updatedAt: now,
      };
    }

    case "MARK_RETRY_ELIGIBLE": {
      if (!isValidReliableTransition(context.state, "retry_eligible")) {
        throw new Error(
          `Invalid transition: ${context.state} → retry_eligible via MARK_RETRY_ELIGIBLE`,
        );
      }
      return {
        ...context,
        state: "retry_eligible",
        errorMessage: action.reason ?? context.errorMessage,
        updatedAt: now,
      };
    }

    case "MARK_RETRY_BLOCKED": {
      if (!isValidReliableTransition(context.state, "retry_blocked")) {
        throw new Error(
          `Invalid transition: ${context.state} → retry_blocked via MARK_RETRY_BLOCKED`,
        );
      }
      return {
        ...context,
        state: "retry_blocked",
        errorMessage: action.reason ?? context.errorMessage,
        updatedAt: now,
      };
    }

    case "SCHEDULE_RETRY": {
      if (!isValidReliableTransition(context.state, "pending_submission")) {
        throw new Error(
          `Invalid transition: ${context.state} → pending_submission via SCHEDULE_RETRY`,
        );
      }
      if (context.attemptCount >= context.maxAttempts) {
        throw new Error(
          `Max submission attempts (${context.maxAttempts}) exceeded. Cannot schedule retry.`,
        );
      }
      return {
        ...context,
        state: "pending_submission",
        errorMessage: null,
        errorCode: null,
        updatedAt: now,
      };
    }

    default: {
      const _exhaustive: never = action;
      return context;
    }
  }
}

// ── Non-throwing wrapper ──────────────────────────────────────────────────────

/**
 * Applies an action to the context with logging. Returns the updated context
 * on success, or the original context plus an error string on failure.
 */
export function applyReliableAction(
  context: ReliableTransactionContext,
  action: ReliableTransactionAction,
): { context: ReliableTransactionContext; error?: string } {
  try {
    const next = reliableTransactionReducer(context, action);
    logBlockchainOperation(
      "info",
      `Reliable transaction state: ${context.state} → ${next.state}`,
      {
        flowId: context.id,
        action: action.type,
        fromState: context.state,
        toState: next.state,
        transactionHash: next.transactionHash ?? undefined,
        attemptCount: next.attemptCount,
        sequenceNumber: next.sequenceNumber ?? undefined,
      },
      context.correlationId,
    );
    return { context: next };
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : "Unknown state machine error";
    logBlockchainOperation(
      "warn",
      "Invalid reliable transaction state transition attempted",
      {
        flowId: context.id,
        action: action.type,
        currentState: context.state,
        error: errorMsg,
      },
      context.correlationId,
    );
    return { context, error: errorMsg };
  }
}

// ── Query helpers ─────────────────────────────────────────────────────────────

/** Returns true for states that never progress without external action. */
export function isTerminalReliableState(state: ReliableTransactionState): boolean {
  return TERMINAL_STATES.has(state);
}

/** Returns true for states where processing is actively underway. */
export function isActiveReliableState(state: ReliableTransactionState): boolean {
  return ACTIVE_STATES.has(state);
}

/**
 * Returns true when a retry is structurally permitted.
 * Does not check business-level rate limits or attempt counts.
 */
export function canRetry(context: ReliableTransactionContext): boolean {
  return (
    context.state === "retry_eligible" &&
    context.attemptCount < context.maxAttempts
  );
}

/**
 * Returns true when verification must be performed before any further action.
 * Any code path that hits unknown_outcome must call the verification workflow
 * before retrying or reporting failure.
 */
export function requiresVerification(context: ReliableTransactionContext): boolean {
  return context.state === "unknown_outcome";
}
