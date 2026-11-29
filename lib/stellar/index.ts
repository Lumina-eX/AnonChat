/**
 * Stellar Transaction Reliability Utilities
 *
 * Re-exports all public APIs from the four utility modules so callers can
 * import from a single entry point:
 *
 *   import { prepareTransaction, recoverTransaction, ... }
 *     from "@/lib/stellar";
 *
 * Modules:
 *   transaction-state-model  — lifecycle state machine for reliable transactions
 *   sequence-manager         — account sequence fetch, validation, and conflict handling
 *   submission-service       — transaction preparation, submission, and retry scheduling
 *   recovery-workflow        — verification and recovery for ambiguous network outcomes
 */

// ── Transaction State Model ───────────────────────────────────────────────────
export type {
  ReliableTransactionState,
  ReliableTransactionContext,
  ReliableTransactionAction,
} from "./transaction-state-model";

export {
  RELIABLE_STATE_LABELS,
  RELIABLE_STATE_TRANSITIONS,
  TERMINAL_STATES,
  ACTIVE_STATES,
  createReliableTransactionContext,
  isValidReliableTransition,
  reliableTransactionReducer,
  applyReliableAction,
  isTerminalReliableState,
  isActiveReliableState,
  canRetry,
  requiresVerification,
} from "./transaction-state-model";

// ── Sequence Manager ──────────────────────────────────────────────────────────
export type {
  SequenceErrorCode,
  SequenceError,
  AccountSequenceInfo,
  HorizonServerLike,
} from "./sequence-manager";

export {
  fetchAccountSequence,
  isSequenceStale,
  isSequenceConflictError,
  refreshAccountSequence,
  classifySequenceError,
  validateSequenceBeforeSubmit,
  createHorizonServer,
} from "./sequence-manager";

// ── Submission Service ────────────────────────────────────────────────────────
export type {
  PrepareTransactionInput,
  PrepareTransactionResult,
  SubmitTransactionInput,
  SubmitTransactionResult,
  SubmissionServerLike,
  TransactionLike,
} from "./submission-service";

export {
  prepareTransaction,
  submitTransaction,
  scheduleRetry,
  markConfirmed,
} from "./submission-service";

// ── Recovery Workflow ─────────────────────────────────────────────────────────
export type {
  TransactionStatusResult,
  RecoveryServerLike,
  HorizonTransactionRecord,
  RecoverTransactionInput,
  RecoverTransactionResult,
} from "./recovery-workflow";

export {
  recoverTransaction,
  queryTransactionOutcome,
} from "./recovery-workflow";
