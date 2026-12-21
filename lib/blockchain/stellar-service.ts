import * as StellarSdk from "@stellar/stellar-sdk";
import { createHash } from "crypto";
import {
  AuditEventType,
  StellarTransactionResult,
  StellarTransaction,
  SubmissionFailureKind,
  TransactionRetryEligibility,
} from "@/types/blockchain";
import { loadStellarConfig, isConfigured, getExplorerUrl } from "./stellar-config";
import { logBlockchainOperation, generateCorrelationId } from "./logger";
import { deriveMemoGroupId, validateMemoGroupId, STELLAR_MEMO_MAX_BYTES } from "./memo";
import { upsertTransactionReceipt } from "./transaction-receipts";
import { assessWalletBalance, stroopsToXlm, type HorizonBalanceRecord } from "./wallet-balance";
import {
  AccountSequenceCoordinator,
  AccountSequenceUnavailableError,
  buildSequenceSnapshot,
  createHorizonAccountLoader,
} from "./account-sequence";
import {
  submitTransactionSafely,
  type SafeSubmissionResult,
  type SubmissionFailure,
} from "./transaction-submission";

// Retry configuration
const DEFAULT_MAX_ATTEMPTS = 3;
const BASE_RETRY_DELAY_MS = 1000;
const MAX_RETRY_DELAY_MS = 30000;
const NATIVE_ANCHOR_AMOUNT = "0.0000001";

/** Attempt statuses recorded for ambiguous submissions whose outcome is unknown. */
const UNKNOWN_OUTCOME_ERROR_TYPES = ["UnknownOutcome", "AmbiguousNetworkOutcome"];

/**
 * Determines if an error is retryable based on its type and content.
 * Used for read-only Horizon queries (transaction lookups); submission
 * failures go through the safety layer in transaction-submission.ts.
 */
function isRetryableError(error: any): boolean {
  if (!error) return false;

  const message = (error.message || "").toLowerCase();
  const name = (error.name || "").toLowerCase();

  // Retry on timeout, network errors, and rate limiting
  if (
    message.includes("timeout") ||
    message.includes("network") ||
    message.includes("econnreset") ||
    message.includes("econnrefused") ||
    message.includes("enotfound") ||
    message.includes("socket") ||
    message.includes("rate limit") ||
    message.includes("429") ||
    message.includes("503") ||
    message.includes("502") ||
    message.includes("504") ||
    name.includes("timeouterror") ||
    name.includes("networkerror")
  ) {
    return true;
  }

  // Check for Horizon-specific error codes
  if (error.response) {
    const status = error.response.status;
    if (status === 429 || status === 502 || status === 503 || status === 504) {
      return true;
    }
  }

  // Stellar SDK BadResponseError for retryable status codes
  if (name.includes("badresponseerror")) {
    const status = error.response?.status;
    if (status === 429 || status === 502 || status === 503 || status === 504) {
      return true;
    }
  }

  return false;
}

/**
 * Calculates exponential backoff delay with jitter.
 */
function calculateBackoffDelay(attempt: number): number {
  const exponentialDelay = BASE_RETRY_DELAY_MS * Math.pow(2, attempt - 1);
  const jitter = Math.random() * 1000;
  return Math.min(exponentialDelay + jitter, MAX_RETRY_DELAY_MS);
}

/**
 * Generates a deterministic idempotency key for a submission.
 * Same payload will always produce the same key.
 */
export function generateIdempotencyKey(
  groupId: string,
  submissionType: "metadata_hash" | "audit_event",
  payload: string
): string {
  const hash = createHash("sha256")
    .update(`${groupId}:${submissionType}:${payload}`)
    .digest("hex");
  return `stellar_attempt_${hash.slice(0, 32)}`;
}

/**
 * Supabase client interface for database operations
 */
type SupabaseInsertResult = PromiseLike<{ error: any; data?: any }> & {
  select: (columns?: string) => SupabaseInsertResult;
  single: () => PromiseLike<{ error: any; data: any }>;
};

type SupabaseSelectResult = PromiseLike<{ data: any; error: any }> & {
  eq: (column: string, value: string) => SupabaseSelectResult;
  in: (column: string, values: any[]) => SupabaseSelectResult;
  order: (column: string, options: { ascending: boolean }) => SupabaseSelectResult;
  limit: (count: number) => SupabaseSelectResult;
  single: () => PromiseLike<{ error: any; data: any }>;
  maybeSingle: () => PromiseLike<{ data: any; error: any }>;
};

type SupabaseTableLike = {
  insert: (values: Record<string, unknown>) => SupabaseInsertResult;
  update: (values: Record<string, unknown>) => {
    eq: (column: string, value: string) => PromiseLike<{ error: any }>;
    match: (values: Record<string, unknown>) => PromiseLike<{ error: any }>;
  };
  select: (columns?: string) => SupabaseSelectResult;
};

export type SupabaseClientLike = {
  from: (table: string) => SupabaseTableLike;
};

export type RecordAttemptInput = {
  supabase: SupabaseClientLike;
  idempotencyKey: string;
  submissionType: "metadata_hash" | "audit_event";
  groupId: string;
  payloadHash: string;
  auditEventId?: string;
  maxAttempts?: number;
};

/**
 * Records a transaction attempt in the database.
 * Returns existing attempt if idempotency key already exists.
 */
export async function recordTransactionAttempt({
  supabase,
  idempotencyKey,
  submissionType,
  groupId,
  payloadHash,
  auditEventId,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
}: RecordAttemptInput): Promise<{ attempt: any; isDuplicate: boolean } | null> {
  // Check for existing attempt with same idempotency key
  const { data: existing } = await supabase
    .from("stellar_transaction_attempts")
    .select("*")
    .eq("idempotency_key", idempotencyKey)
    .maybeSingle();

  if (existing) {
    // If previous attempt was successful, return as duplicate
    if (existing.status === "submitted") {
      return { attempt: existing, isDuplicate: true };
    }
    // If previous attempt failed but retries remain, we can retry
    if (existing.status === "failed" && existing.attempt_count < existing.max_attempts) {
      return { attempt: existing, isDuplicate: false };
    }
    // If max attempts reached, mark as expired
    if (existing.status === "failed" && existing.attempt_count >= existing.max_attempts) {
      await supabase
        .from("stellar_transaction_attempts")
        .update({ status: "expired" })
        .eq("id", existing.id);
      return { attempt: existing, isDuplicate: true };
    }
    return { attempt: existing, isDuplicate: false };
  }

  // Create new attempt record
  const { data: created, error } = await supabase
    .from("stellar_transaction_attempts")
    .insert({
      idempotency_key: idempotencyKey,
      submission_type: submissionType,
      group_id: groupId,
      audit_event_id: auditEventId ?? null,
      payload_hash: payloadHash,
      status: "pending",
      attempt_count: 0,
      max_attempts: maxAttempts,
    })
    .select()
    .single();

  if (error) {
    logBlockchainOperation("warn", "Failed to record transaction attempt", {
      idempotencyKey,
      groupId,
      error: { type: "DatabaseError", message: error.message },
    });
    return null;
  }

  return { attempt: created, isDuplicate: false };
}

/**
 * Updates a transaction attempt with submission result.
 */
export async function updateTransactionAttemptStatus(
  supabase: SupabaseClientLike,
  attemptId: string,
  updates: {
    status?: string;
    stellarTxHash?: string;
    stellarMemo?: string;
    feeCharged?: string;
    ledger?: number;
    lastError?: string;
    lastErrorType?: string;
    lastErrorCode?: string;
    submittedAt?: string;
    confirmedAt?: string;
    failedAt?: string;
    incrementAttempt?: boolean;
    nextRetryAt?: string;
  }
): Promise<void> {
  const dbUpdates: Record<string, unknown> = { ...updates };
  delete dbUpdates.incrementAttempt;

  if (updates.incrementAttempt) {
    // Atomic increment via raw SQL would be better, but for now fetch and update
    const { data: current } = await supabase
      .from("stellar_transaction_attempts")
      .select("attempt_count")
      .eq("id", attemptId)
      .single();

    if (current) {
      dbUpdates.attempt_count = (current.attempt_count || 0) + 1;
    }
  }

  const { error } = await supabase
    .from("stellar_transaction_attempts")
    .update(dbUpdates)
    .eq("id", attemptId);

  if (error) {
    logBlockchainOperation("warn", "Failed to update transaction attempt", {
      attemptId,
      error: { type: "DatabaseError", message: error.message },
    });
  }
}

/**
 * Blocks submission when the source account cannot cover the fee in XLM.
 * Returns an error message when execution must stop, or null when it may proceed.
 */
async function rejectionForInsufficientBalance({
  walletId,
  balances,
  feeStroops,
  attemptId,
  supabase,
}: {
  walletId: string;
  balances: HorizonBalanceRecord[];
  feeStroops: string;
  attemptId?: string;
  supabase?: SupabaseClientLike;
}): Promise<string | null> {
  const check = assessWalletBalance({
    walletId,
    balances,
    requiredFee: stroopsToXlm(feeStroops),
    operationAmount: NATIVE_ANCHOR_AMOUNT,
  });

  if (check.status === "ok") return null;

  const errorMsg = check.error ?? "Wallet balance check failed";
  if (attemptId && supabase) {
    await updateTransactionAttemptStatus(supabase, attemptId, {
      status: "failed",
      lastError: errorMsg,
      lastErrorType: check.status === "insufficient_funds" ? "InsufficientFunds" : "HorizonError",
      failedAt: new Date().toISOString(),
      incrementAttempt: true,
    });
  }

  return errorMsg;
}

// ── Account sequence coordination ────────────────────────────────────────────

const sequenceCoordinators = new Map<string, AccountSequenceCoordinator>();

/**
 * Returns the process-wide sequence coordinator for a Horizon server, creating
 * it on first use. Coordinators are keyed by Horizon URL so configuration
 * changes never reuse a stale loader.
 */
function getSequenceCoordinator(horizonUrl: string, server: StellarSdk.Horizon.Server): AccountSequenceCoordinator {
  let coordinator = sequenceCoordinators.get(horizonUrl);
  if (!coordinator) {
    coordinator = new AccountSequenceCoordinator({
      loadAccount: createHorizonAccountLoader(server as unknown as {
        loadAccount: (accountId: string) => Promise<{ sequence: string | number }>;
      }),
    });
    sequenceCoordinators.set(horizonUrl, coordinator);
  }
  return coordinator;
}

async function loadAccountWithTimeout(
  server: StellarSdk.Horizon.Server,
  sourcePublicKey: string,
  timeoutMs: number,
): Promise<any> {
  return Promise.race([
    server.loadAccount(sourcePublicKey),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("Timeout loading account")), timeoutMs),
    ),
  ]);
}

function networkPassphraseFor(network: string) {
  return network === "testnet"
    ? StellarSdk.Networks.TESTNET
    : StellarSdk.Networks.PUBLIC;
}

function friendlySubmissionError(
  failure: SubmissionFailure | undefined,
  rawMessage: string,
): string {
  const message = failure?.message ?? rawMessage ?? "";

  if (failure?.kind === "sequence_conflict" || rawMessage.includes("tx_bad_seq")) {
    return "Transaction sequence error. The account sequence was refreshed; please retry the operation.";
  }
  if (rawMessage.includes("op_underfunded")) {
    return "Insufficient XLM balance to complete the transaction. Please fund your account.";
  }
  if (rawMessage.includes("tx_insufficient_fee")) {
    return "Network fee too low. Please try again with a higher fee.";
  }
  if (rawMessage.includes("timeout")) {
    return "The network request timed out. The transaction outcome is being verified.";
  }
  return message || "Transaction was rejected by the network. Please check your account and try again.";
}

// ── Centralised anchoring submission ─────────────────────────────────────────

type AnchoringSubmissionType = "metadata_hash" | "audit_event";

interface AnchoringSubmissionInput {
  submissionType: AnchoringSubmissionType;
  groupId: string;
  /** Validated memo embedded in the transaction. */
  memo: string;
  payloadHash: string;
  auditEventId?: string | null;
  maxFee?: string | number;
  options?: {
    supabase?: SupabaseClientLike;
    idempotencyKey?: string;
    maxAttempts?: number;
    skipDuplicateCheck?: boolean;
  };
}

/**
 * Runs one safe anchoring submission (metadata hash or audit event).
 *
 * Centralises preparation and submission so every Stellar write in the app
 * follows the same lifecycle:
 *  1. fetch the latest account sequence (and balance gate) before building,
 *  2. build and sign the transaction with a sequence reserved by the
 *     coordinator (distinct across concurrent submissions),
 *  3. submit exactly once through the safety layer, which verifies acceptance
 *     before success is reported and recovers ambiguous outcomes on-chain,
 *  4. on a definitive sequence conflict, refresh the sequence and rebuild —
 *     never resubmit the same signed envelope,
 *  5. persist attempt status, receipts, and lifecycle logs at every step.
 */
async function runAnchoringSubmission(
  input: AnchoringSubmissionInput,
): Promise<StellarTransactionResult & { attemptId?: string; isDuplicate?: boolean }> {
  const { submissionType, groupId, memo, payloadHash, auditEventId, maxFee, options } = input;
  const correlationId = generateCorrelationId();
  const startTime = Date.now();

  if (!isConfigured()) {
    logBlockchainOperation("warn", "Skipping blockchain submission - configuration missing", {
      groupId,
      payloadHash,
      submissionType,
      configured: false,
    }, correlationId);

    return {
      success: false,
      error: "Stellar configuration not available",
      outcome: "failed",
      verified: false,
    };
  }

  const config = loadStellarConfig();
  if (!config) {
    return {
      success: false,
      error: "Failed to load Stellar configuration",
      outcome: "failed",
      verified: false,
    };
  }

  // Idempotency check: a recorded attempt either short-circuits duplicates or
  // gives us the attempt row to attach lifecycle events to.
  let attemptId: string | undefined;
  let idempotencyKey: string | undefined;

  if (options?.supabase && !options?.skipDuplicateCheck) {
    idempotencyKey =
      options.idempotencyKey ||
      generateIdempotencyKey(groupId, submissionType, submissionType === "metadata_hash" ? payloadHash : `${auditEventId}:${payloadHash}`);

    const attemptResult = await recordTransactionAttempt({
      supabase: options.supabase,
      idempotencyKey,
      submissionType,
      groupId,
      payloadHash,
      auditEventId: auditEventId ?? undefined,
      maxAttempts: options.maxAttempts,
    });

    if (attemptResult) {
      if (attemptResult.isDuplicate) {
        const existing = attemptResult.attempt;
        logBlockchainOperation("info", "Duplicate submission detected, skipping", {
          groupId,
          idempotencyKey,
          existingStatus: existing.status,
          existingTxHash: existing.stellar_tx_hash,
        }, correlationId);

        return {
          success: existing.status === "submitted",
          transactionHash: existing.stellar_tx_hash ?? undefined,
          memoGroupId: submissionType === "metadata_hash" ? existing.stellar_memo ?? undefined : undefined,
          auditMemo: submissionType === "audit_event" ? existing.stellar_memo ?? undefined : undefined,
          feeCharged: existing.fee_charged ?? undefined,
          attemptId: existing.id,
          isDuplicate: true,
          outcome: existing.status === "submitted" ? "confirmed" : "failed",
          verified: existing.status === "submitted",
        };
      }
      attemptId = attemptResult.attempt?.id;
    }
  }

  logBlockchainOperation("info", "Initiating blockchain transaction", {
    groupId,
    payloadHash,
    submissionType,
    network: config.network,
    attemptId,
    memoByteLength: Buffer.byteLength(memo, "utf8"),
    memoMaxBytes: STELLAR_MEMO_MAX_BYTES,
  }, correlationId);

  const maxAttempts = options?.maxAttempts || DEFAULT_MAX_ATTEMPTS;
  const feeToUse = maxFee ? maxFee.toString() : StellarSdk.BASE_FEE;

  try {
    const server = new StellarSdk.Horizon.Server(config.horizonUrl);
    const sourceKeypair = StellarSdk.Keypair.fromSecret(config.sourceSecret);
    const sourcePublicKey = sourceKeypair.publicKey();
    const coordinator = getSequenceCoordinator(config.horizonUrl, server);

    // ── Latest account state: sequence snapshot + balance gate ──────────────
    let accountRecord: any;
    let sequenceSnapshotSequence: string;
    try {
      accountRecord = await loadAccountWithTimeout(server, sourcePublicKey, config.transactionTimeout);
    } catch (loadError: any) {
      if (loadError?.response?.status === 404) {
        const errorMsg = "Stellar source account not found. Account may need funding.";
        logBlockchainOperation("error", errorMsg, {
          groupId,
          sourcePublicKey,
        }, correlationId);

        if (attemptId && options?.supabase) {
          await updateTransactionAttemptStatus(options.supabase, attemptId, {
            status: "failed",
            lastError: errorMsg,
            lastErrorType: "AccountNotFoundError",
            failedAt: new Date().toISOString(),
            incrementAttempt: true,
          });
        }

        return {
          success: false,
          error: errorMsg,
          attemptId,
          outcome: "failed",
          verified: true,
          failureKind: "rejected",
        };
      }
      throw loadError;
    }

    // Seed the coordinator with the sequence we just observed so the build
    // below uses the freshest known account sequence.
    const snapshot = buildSequenceSnapshot(sourcePublicKey, accountRecord);
    coordinator.adopt(sourcePublicKey, snapshot);
    sequenceSnapshotSequence = snapshot.sequence;

    logBlockchainOperation("info", "Derived group memo for transaction", {
      groupId,
      memo,
    }, correlationId);

    const balanceError = await rejectionForInsufficientBalance({
      walletId: sourcePublicKey,
      balances: accountRecord.balances ?? [],
      feeStroops: feeToUse,
      attemptId,
      supabase: options?.supabase,
    });
    if (balanceError) {
      return {
        success: false,
        error: balanceError,
        attemptId,
        outcome: "failed",
        verified: true,
        failureKind: "rejected",
      };
    }

    let transactionHash: string | undefined;
    let lastSubmission: SafeSubmissionResult | null = null;

    for (let round = 1; round <= maxAttempts; round++) {
      // Reserve a sequence that is distinct from any concurrent build.
      const reservation = await coordinator.reserve(sourcePublicKey, correlationId);
      sequenceSnapshotSequence = reservation.sequence;

      const transaction = new StellarSdk.TransactionBuilder(
        {
          account_id: sourcePublicKey,
          sequence: reservation.sequence,
          // The SDK reads helper methods from the source account; supply them
          // from the reserved sequence so builds never share a sequence.
          accountId: () => sourcePublicKey,
          sequenceNumber: () => reservation.sequence,
          incrementSequenceNumber: () => {},
          incrementSequence: () => {},
        } as unknown as StellarSdk.Account,
        {
          fee: feeToUse,
          networkPassphrase: networkPassphraseFor(config.network),
        },
      )
        .addOperation(
          StellarSdk.Operation.payment({
            destination: sourcePublicKey,
            asset: StellarSdk.Asset.native(),
            amount: NATIVE_ANCHOR_AMOUNT,
          })
        )
        .addMemo(StellarSdk.Memo.text(memo))
        .setTimeout(30)
        .build();

      transaction.sign(sourceKeypair);
      transactionHash = transaction.hash().toString("hex");

      const submission = await submitTransactionSafely({
        submit: () => server.submitTransaction(transaction),
        transactionHash,
        getTransaction: (hash) => getTransaction(hash, 1),
        attemptCount: round,
        maxAttempts,
        correlationId,
      });
      lastSubmission = submission;

      if (submission.status === "confirmed" && submission.verified) {
        reservation.commit();

        const duration = Date.now() - startTime;
        const feeCharged =
          submission.feeCharged && submission.feeCharged !== ""
            ? submission.feeCharged
            : feeToUse.toString();
        const ledger = submission.ledger ?? null;

        logBlockchainOperation("info", "Blockchain transaction successful", {
          groupId,
          payloadHash,
          submissionType,
          memo,
          transactionHash: submission.transactionHash ?? transactionHash,
          feeCharged,
          duration,
          ledger,
          attempts: round,
        }, correlationId);

        if (attemptId && options?.supabase) {
          await updateTransactionAttemptStatus(options.supabase, attemptId, {
            status: "submitted",
            stellarTxHash: submission.transactionHash ?? transactionHash,
            stellarMemo: memo,
            feeCharged,
            ledger: ledger ?? undefined,
            submittedAt: new Date().toISOString(),
            confirmedAt: new Date().toISOString(),
            incrementAttempt: true,
          });
          try {
            await upsertTransactionReceipt({
              supabase: options.supabase,
              transactionHash: submission.transactionHash ?? transactionHash,
              operationId: auditEventId ?? attemptId,
              status: "confirmed",
              ledgerSequence: ledger ?? null,
              confirmedAt: new Date().toISOString(),
              metadata: { group_id: groupId, submission_type: submissionType, memo },
            });
          } catch (receiptError) {
            logBlockchainOperation("warn", "Failed to persist transaction receipt", {
              transactionHash: submission.transactionHash ?? transactionHash,
              operationId: auditEventId ?? attemptId ?? null,
              error: {
                type: receiptError instanceof Error ? receiptError.name : "UnknownError",
                message: receiptError instanceof Error ? receiptError.message : "Unknown error",
              },
            }, correlationId);
          }
        }

        return {
          success: true,
          transactionHash: submission.transactionHash ?? transactionHash,
          feeCharged,
          memoGroupId: submissionType === "metadata_hash" ? memo : undefined,
          auditMemo: submissionType === "audit_event" ? memo : undefined,
          attemptId,
          isDuplicate: false,
          outcome: "confirmed",
          verified: true,
        };
      }

      // Nothing was applied for this round; release the reserved sequence.
      reservation.rollback();

      if (submission.status === "unknown_outcome") {
        // Ambiguous outcome: never resubmit. Record the hash so the outcome can
        // be verified, and report the situation to the caller.
        if (attemptId && options?.supabase) {
          await updateTransactionAttemptStatus(options.supabase, attemptId, {
            status: "failed",
            stellarTxHash: transactionHash,
            stellarMemo: memo,
            lastError: submission.failure?.message ?? "Submission outcome unknown",
            lastErrorType: "UnknownOutcome",
            lastErrorCode: submission.failure?.code ?? undefined,
            submittedAt: new Date().toISOString(),
            failedAt: new Date().toISOString(),
            incrementAttempt: true,
          });
          try {
            await upsertTransactionReceipt({
              supabase: options.supabase,
              transactionHash: transactionHash!,
              operationId: auditEventId ?? attemptId,
              status: "pending",
              errorMessage: submission.failure?.message ?? "Outcome unknown; pending on-chain verification",
              metadata: { group_id: groupId, submission_type: submissionType, memo },
            });
          } catch (receiptError) {
            logBlockchainOperation("warn", "Failed to persist unknown-outcome receipt", {
              transactionHash,
              operationId: auditEventId ?? attemptId ?? null,
              error: {
                type: receiptError instanceof Error ? receiptError.name : "UnknownError",
                message: receiptError instanceof Error ? receiptError.message : "Unknown error",
              },
            }, correlationId);
          }
        }

        return {
          success: false,
          transactionHash,
          memoGroupId: submissionType === "metadata_hash" ? memo : undefined,
          auditMemo: submissionType === "audit_event" ? memo : undefined,
          attemptId,
          isDuplicate: false,
          outcome: "unknown_outcome",
          verified: false,
          requiresOutcomeVerification: true,
          retryEligibility: "retry_blocked_unknown_outcome",
          failureKind: submission.failure?.kind ?? "ambiguous_network",
          error:
            submission.failure?.message ??
            "The transaction outcome could not be determined. It will be verified before the operation is retried.",
        };
      }

      const failure = submission.failure;

      // Sequence conflict: definitively rejected, safe to rebuild with a fresh
      // sequence as long as rounds remain.
      if (failure?.kind === "sequence_conflict" && round < maxAttempts) {
        await coordinator.refreshAfterConflict({
          accountId: sourcePublicKey,
          previousSequence: sequenceSnapshotSequence,
          correlationId,
        });
        continue;
      }

      // Rate-limit refusal: the transaction was never applied, so a rebuilt
      // attempt is safe once the backoff has elapsed.
      if (failure?.retryEligibility === "retry_eligible" && round < maxAttempts) {
        const delay = calculateBackoffDelay(round);
        logBlockchainOperation("warn", `Retrying submission after backoff`, {
          transactionHash,
          delay,
          round,
          failureKind: failure.kind,
        }, correlationId);
        await new Promise((resolve) => setTimeout(resolve, delay));
        continue;
      }

      break;
    }

    // Definitive failure (rejection, exhausted retries, or sequence conflicts
    // that kept occurring after refreshes).
    const failure = lastSubmission?.failure;
    const rawMessage = failure?.diagnostics?.rawMessage ?? failure?.message ?? "Transaction failed";

    if (attemptId && options?.supabase) {
      await updateTransactionAttemptStatus(options.supabase, attemptId, {
        status: "failed",
        stellarTxHash: transactionHash,
        stellarMemo: memo,
        lastError: failure?.message ?? rawMessage,
        lastErrorType: failure?.kind === "sequence_conflict" ? "SequenceConflict" : failure?.diagnostics?.errorType,
        lastErrorCode: failure?.code ?? undefined,
        failedAt: new Date().toISOString(),
        incrementAttempt: true,
      });
      if (transactionHash) {
        try {
          await upsertTransactionReceipt({
            supabase: options.supabase,
            transactionHash,
            operationId: auditEventId ?? attemptId,
            status: "failed",
            errorMessage: failure?.message ?? rawMessage,
            metadata: { group_id: groupId, submission_type: submissionType, memo },
          });
        } catch (receiptError) {
          logBlockchainOperation("warn", "Failed to persist failed transaction receipt", {
            transactionHash,
            operationId: auditEventId ?? attemptId ?? null,
            error: {
              type: receiptError instanceof Error ? receiptError.name : "UnknownError",
              message: receiptError instanceof Error ? receiptError.message : "Unknown error",
            },
          }, correlationId);
        }
      }
    }

    return {
      success: false,
      transactionHash,
      memoGroupId: submissionType === "metadata_hash" ? memo : undefined,
      auditMemo: submissionType === "audit_event" ? memo : undefined,
      attemptId,
      isDuplicate: false,
      outcome: "failed",
      verified: true,
      retryEligibility: failure?.retryEligibility ?? "retry_blocked_non_retryable",
      failureKind: failure?.kind ?? "rejected",
      error: friendlySubmissionError(failure, rawMessage),
    };
  } catch (error: any) {
    const duration = Date.now() - startTime;
    const retryable = isRetryableError(error);
    const errorType = error.name || "UnknownError";
    const errorMessage = error.message || "Transaction failed";
    const errorCode = error.response?.status?.toString() || error.extras?.result_codes?.operations?.join(",");

    logBlockchainOperation("error", "Blockchain transaction failed", {
      groupId,
      payloadHash,
      submissionType,
      duration,
      retryable,
      error: {
        type: errorType,
        message: errorMessage,
      },
    }, correlationId);

    // Sequence-fetch failures carry their own actionable message.
    const sequenceMessage =
      error instanceof AccountSequenceUnavailableError
        ? `Failed to prepare transaction: ${error.message}`
        : null;

    if (attemptId && options?.supabase) {
      const nextRetryAt = retryable
        ? new Date(Date.now() + calculateBackoffDelay(1)).toISOString()
        : undefined;

      await updateTransactionAttemptStatus(options.supabase, attemptId, {
        status: "failed",
        lastError: sequenceMessage ?? errorMessage,
        lastErrorType: error instanceof AccountSequenceUnavailableError ? `Sequence${error.code}` : errorType,
        lastErrorCode: errorCode,
        failedAt: new Date().toISOString(),
        incrementAttempt: true,
        nextRetryAt,
      });
    }

    return {
      success: false,
      memoGroupId: submissionType === "metadata_hash" ? memo : undefined,
      auditMemo: submissionType === "audit_event" ? memo : undefined,
      attemptId,
      isDuplicate: false,
      outcome: "failed",
      verified: true,
      failureKind: "rejected",
      error: sequenceMessage ?? friendlySubmissionError(undefined, errorMessage),
    };
  }
}

/**
 * Submits a metadata hash to the Stellar blockchain with sequence safety,
 * idempotency, and verified outcomes.
 */
export async function submitMetadataHash(
  groupId: string,
  metadataHash: string,
  maxFee?: string | number,
  options?: {
    supabase?: SupabaseClientLike;
    idempotencyKey?: string;
    maxAttempts?: number;
    skipDuplicateCheck?: boolean;
  }
): Promise<StellarTransactionResult & { attemptId?: string; isDuplicate?: boolean }> {
  const memoGroupId = deriveMemoGroupId(groupId);
  const memoValidation = validateMemoGroupId(memoGroupId);
  if (!memoValidation.valid) {
    logBlockchainOperation("error", "Invalid memo derived for group", {
      groupId,
      memoGroupId,
      reason: memoValidation.reason,
    });
    return {
      success: false,
      error: `Memo validation failed: ${memoValidation.reason}`,
      outcome: "failed",
      verified: true,
      failureKind: "rejected",
    };
  }

  return runAnchoringSubmission({
    submissionType: "metadata_hash",
    groupId,
    memo: memoGroupId,
    payloadHash: metadataHash,
    maxFee,
    options,
  });
}

/**
 * Submits an immutable audit marker to Stellar with sequence safety,
 * idempotency, and verified outcomes.
 */
export async function submitAuditEvent(
  groupId: string,
  eventId: string,
  eventType: AuditEventType,
  metadataHash: string,
  maxFee?: string | number,
  options?: {
    supabase?: SupabaseClientLike;
    idempotencyKey?: string;
    maxAttempts?: number;
    skipDuplicateCheck?: boolean;
  }
): Promise<StellarTransactionResult & { attemptId?: string; isDuplicate?: boolean }> {
  const auditMemo = deriveMemoGroupId(groupId);
  const memoValidation = validateMemoGroupId(auditMemo);
  if (!memoValidation.valid) {
    return {
      success: false,
      error: `Audit memo validation failed: ${memoValidation.reason}`,
      outcome: "failed",
      verified: true,
      failureKind: "rejected",
    };
  }

  return runAnchoringSubmission({
    submissionType: "audit_event",
    groupId,
    memo: auditMemo,
    payloadHash: `${eventId}:${metadataHash}`,
    auditEventId: eventId,
    maxFee,
    options,
  });
}

/**
 * Retrieves a transaction from the Stellar blockchain with retry.
 */
export async function getTransaction(
  txHash: string,
  maxAttempts: number = 2
): Promise<StellarTransaction | null> {
  const correlationId = generateCorrelationId();

  if (!isConfigured()) {
    logBlockchainOperation("warn", "Cannot retrieve transaction - configuration missing", {
      transactionHash: txHash,
    }, correlationId);
    return null;
  }

  const config = loadStellarConfig();
  if (!config) {
    return null;
  }

  let lastError: any;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const server = new StellarSdk.Horizon.Server(config.horizonUrl);

      const transaction = await Promise.race([
        server.transactions().transaction(txHash).call(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("Timeout retrieving transaction")), config.transactionTimeout)
        ),
      ]);

      const ledger = (transaction as { ledger_attr?: number }).ledger_attr;

      return {
        hash: transaction.hash,
        memo: transaction.memo || "",
        memoType: (transaction as any).memo_type,
        ledger: ledger ?? 0,
        created_at: transaction.created_at,
        successful: Boolean(transaction.successful),
        source_account: transaction.source_account,
        operation_count: transaction.operation_count,
      };
    } catch (error: any) {
      lastError = error;
      const retryable = isRetryableError(error);

      if (attempt < maxAttempts && retryable) {
        const delay = calculateBackoffDelay(attempt);
        logBlockchainOperation("warn", `Retrying getTransaction (attempt ${attempt}/${maxAttempts})`, {
          transactionHash: txHash,
          delay,
          error: error.message,
        }, correlationId);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  logBlockchainOperation("error", "Failed to retrieve transaction", {
    transactionHash: txHash,
    error: {
      type: lastError?.name || "UnknownError",
      message: lastError?.message || "Unknown error occurred",
    },
  }, correlationId);

  return null;
}

/**
 * Gets the explorer URL for a transaction.
 */
export function getTransactionExplorerUrl(txHash: string): string | null {
  const config = loadStellarConfig();
  if (!config) {
    return null;
  }

  return getExplorerUrl(txHash, config.network);
}

/**
 * Retries a previously failed transaction attempt.
 *
 * Recovery workflow: attempts whose previous submission ended with an unknown
 * outcome are verified on-chain first. A retry only proceeds when the previous
 * outcome is known to be safe (definitive failure), which prevents duplicate
 * execution of non-idempotent operations.
 */
export async function retryFailedAttempt(
  supabase: SupabaseClientLike,
  attemptId: string
): Promise<StellarTransactionResult & { attemptId?: string }> {
  const correlationId = generateCorrelationId();

  // Fetch the attempt
  const { data: attempt, error } = await supabase
    .from("stellar_transaction_attempts")
    .select("*")
    .eq("id", attemptId)
    .single();

  if (error || !attempt) {
    return {
      success: false,
      error: "Transaction attempt not found",
      outcome: "failed",
      verified: true,
    };
  }

  if (attempt.status === "submitted") {
    return {
      success: true,
      transactionHash: attempt.stellar_tx_hash,
      memoGroupId: attempt.stellar_memo,
      feeCharged: attempt.fee_charged,
      attemptId,
      outcome: "confirmed",
      verified: true,
    };
  }

  // Unknown outcome from a previous submission: verify before doing anything
  // that could apply the transaction a second time.
  const hasUnknownOutcome =
    UNKNOWN_OUTCOME_ERROR_TYPES.includes(attempt.last_error_type) ||
    (attempt.stellar_tx_hash && attempt.status !== "submitted" && attempt.status !== "expired");

  if (hasUnknownOutcome && attempt.stellar_tx_hash) {
    const record = await getTransaction(attempt.stellar_tx_hash, 2);

    if (record && record.successful) {
      logBlockchainOperation("info", "Recovered unknown outcome as confirmed on-chain", {
        attemptId,
        transactionHash: attempt.stellar_tx_hash,
        ledger: record.ledger,
      }, correlationId);

      await updateTransactionAttemptStatus(supabase, attemptId, {
        status: "submitted",
        ledger: record.ledger,
        confirmedAt: new Date().toISOString(),
        lastError: "",
        lastErrorType: "",
      });
      try {
        await upsertTransactionReceipt({
          supabase,
          transactionHash: attempt.stellar_tx_hash,
          operationId: attempt.audit_event_id ?? attemptId,
          status: "confirmed",
          ledgerSequence: record.ledger,
          confirmedAt: new Date().toISOString(),
          metadata: { group_id: attempt.group_id, submission_type: attempt.submission_type },
        });
      } catch (receiptError) {
        logBlockchainOperation("warn", "Failed to persist recovered receipt", {
          attemptId,
          transactionHash: attempt.stellar_tx_hash,
          error: {
            type: receiptError instanceof Error ? receiptError.name : "UnknownError",
            message: receiptError instanceof Error ? receiptError.message : "Unknown error",
          },
        }, correlationId);
      }

      return {
        success: true,
        transactionHash: attempt.stellar_tx_hash,
        memoGroupId: attempt.stellar_memo,
        feeCharged: attempt.fee_charged,
        attemptId,
        outcome: "confirmed",
        verified: true,
      };
    }

    if (!record) {
      // Still unknown: block the retry rather than risk a duplicate submission.
      return {
        success: false,
        transactionHash: attempt.stellar_tx_hash,
        attemptId,
        outcome: "unknown_outcome",
        verified: false,
        requiresOutcomeVerification: true,
        retryEligibility: "retry_blocked_unknown_outcome" as TransactionRetryEligibility,
        failureKind: "ambiguous_network" as SubmissionFailureKind,
        error:
          "The previous submission's outcome is still unknown. Retrying now could submit the transaction twice; its status is being verified on-chain.",
      };
    }

    // Record found and unsuccessful: definitive failure, safe to retry below.
    logBlockchainOperation("info", "Verified previous submission failed on-chain; retry is safe", {
      attemptId,
      transactionHash: attempt.stellar_tx_hash,
    }, correlationId);
  }

  if (attempt.attempt_count >= attempt.max_attempts) {
    return {
      success: false,
      error: `Maximum retry attempts (${attempt.max_attempts}) exceeded. Please try again later.`,
      attemptId,
      outcome: "failed",
      verified: true,
      retryEligibility: "retry_blocked_max_attempts",
    };
  }

  logBlockchainOperation("info", "Retrying failed transaction attempt", {
    attemptId,
    submissionType: attempt.submission_type,
    groupId: attempt.group_id,
    previousAttempts: attempt.attempt_count,
    lastError: attempt.last_error,
  }, correlationId);

  // Retry based on submission type
  if (attempt.submission_type === "metadata_hash") {
    // For metadata hash, we need the original payload - reconstruct from group
    const { data: room } = await supabase
      .from("rooms")
      .select("metadata_hash")
      .eq("id", attempt.group_id)
      .single();

    if (!room?.metadata_hash) {
      return {
        success: false,
        error: "Cannot retry: original metadata hash not found",
        attemptId,
        outcome: "failed",
        verified: true,
      };
    }

    return submitMetadataHash(attempt.group_id, room.metadata_hash, undefined, {
      supabase,
      idempotencyKey: attempt.idempotency_key,
      skipDuplicateCheck: true, // Already have the attempt record
    });
  } else if (attempt.submission_type === "audit_event") {
    // For audit events, re-submit with stored info
    const { data: auditEvent } = await supabase
      .from("group_audit_events")
      .select("event_type, metadata_hash")
      .eq("event_id", attempt.audit_event_id)
      .single();

    if (!auditEvent) {
      return {
        success: false,
        error: "Cannot retry: original audit event not found",
        attemptId,
        outcome: "failed",
        verified: true,
      };
    }

    return submitAuditEvent(
      attempt.group_id,
      attempt.audit_event_id,
      auditEvent.event_type,
      auditEvent.metadata_hash,
      undefined,
      {
        supabase,
        idempotencyKey: attempt.idempotency_key,
        skipDuplicateCheck: true,
      }
    );
  }

  return {
    success: false,
    error: "Unknown submission type",
    attemptId,
    outcome: "failed",
    verified: true,
  };
}

/**
 * Lists failed transaction attempts eligible for retry for a group.
 * Attempts whose outcome is still unknown are excluded: they must be verified
 * on-chain before a retry can be considered safe.
 */
export async function getRetryableAttempts(
  supabase: SupabaseClientLike,
  groupId: string
): Promise<any[]> {
  // Fetch failed/pending attempts and filter in memory for retryable ones
  const { data, error } = await supabase
    .from("stellar_transaction_attempts")
    .select("*")
    .eq("group_id", groupId)
    .in("status", ["failed", "pending"])
    .order("created_at", { ascending: false })
    .limit(20);

  if (error) {
    logBlockchainOperation("error", "Failed to fetch retryable attempts", {
      groupId,
      error: { type: "DatabaseError", message: error.message },
    });
    return [];
  }

  return (data || []).filter(
    (attempt: any) =>
      attempt.attempt_count < attempt.max_attempts &&
      !UNKNOWN_OUTCOME_ERROR_TYPES.includes(attempt.last_error_type),
  );
}
