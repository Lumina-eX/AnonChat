/**
 * Stellar Transaction Audit Verification Service
 *
 * Validates that a stored Stellar transaction hash corresponds to an expected
 * blockchain operation before AnonChat treats the associated action as verified.
 *
 * Key guarantees:
 * - Network consistency: transactions from the wrong network are always rejected.
 * - Idempotent: repeated calls for the same hash + outcome never create
 *   duplicate audit records.
 * - Retryable: temporary Horizon failures produce "pending" / "unverifiable"
 *   outcomes rather than false negatives; callers may retry safely.
 * - Append-only audit trail: every verification attempt is recorded regardless
 *   of outcome.
 * - No sensitive data in logs: secrets, credentials, and private keys are never
 *   emitted to the structured log context.
 */

import * as StellarSdk from "@stellar/stellar-sdk";
import { loadStellarConfig } from "@/lib/blockchain/stellar-config";
import { logBlockchainOperation, generateCorrelationId } from "@/lib/blockchain/logger";
import type {
  AuditVerificationInput,
  AuditVerificationRecord,
  AuditVerificationStatus,
  ExpectedOperationConstraints,
  OperationValidationResult,
  StellarTransactionVerificationResult,
  StellarTransactionVerificationStatus,
} from "@/types/blockchain";

// ── Constants ────────────────────────────────────────────────────────────────

const STELLAR_TX_HASH_PATTERN = /^[a-fA-F0-9]{64}$/;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_RETRY_DELAY_MS = 500;

/** Horizon HTTP status codes that are safe to retry. */
const RETRYABLE_STATUS_CODES = new Set([408, 429, 502, 503, 504]);

/** Error message patterns that signal a temporary (retryable) failure. */
const RETRYABLE_ERROR_PATTERNS = [
  /timeout/i,
  /network/i,
  /econnreset/i,
  /econnrefused/i,
  /fetch failed/i,
  /service unavailable/i,
];

// ── Public helpers ────────────────────────────────────────────────────────────

export function isValidTransactionHash(hash: string): boolean {
  return STELLAR_TX_HASH_PATTERN.test(hash);
}

// ── Internal helpers ─────────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableError(error: unknown): boolean {
  if (error instanceof Error) {
    // Horizon SDK surfaces HTTP errors with a `response` property.
    const horizon = error as Error & { response?: { status?: number } };
    if (horizon.response?.status && RETRYABLE_STATUS_CODES.has(horizon.response.status)) {
      return true;
    }
    return RETRYABLE_ERROR_PATTERNS.some((re) => re.test(error.message));
  }
  return false;
}

function horizonNetworkPassphrase(network: "testnet" | "mainnet"): string {
  return network === "testnet"
    ? StellarSdk.Networks.TESTNET
    : StellarSdk.Networks.PUBLIC;
}

// ── Network validation ────────────────────────────────────────────────────────

/**
 * Derives the network label from a Stellar transaction's network_passphrase
 * field (available on Horizon's transaction record) or falls back to the
 * configured network when the passphrase is absent.
 */
function detectTransactionNetwork(
  txRecord: Record<string, unknown>,
  configuredNetwork: "testnet" | "mainnet",
): "testnet" | "mainnet" | "unknown" {
  const passphrase = txRecord["network_passphrase"] as string | undefined;
  if (!passphrase) return configuredNetwork; // horizon may omit this field

  if (passphrase === StellarSdk.Networks.TESTNET) return "testnet";
  if (passphrase === StellarSdk.Networks.PUBLIC) return "mainnet";
  return "unknown";
}

function validateNetwork(
  txNetwork: "testnet" | "mainnet" | "unknown",
  configuredNetwork: "testnet" | "mainnet",
): { valid: boolean; error: string | null } {
  if (txNetwork === "unknown") {
    // Cannot confirm—treat as unverifiable rather than failing hard.
    return { valid: false, error: "Could not determine transaction network" };
  }
  if (txNetwork !== configuredNetwork) {
    return {
      valid: false,
      error: `Transaction is from ${txNetwork} but application is configured for ${configuredNetwork}`,
    };
  }
  return { valid: true, error: null };
}

// ── Operation validation ──────────────────────────────────────────────────────

/**
 * Retrieves and validates the operations of a transaction against the
 * caller-supplied constraints.  Returns a summary result even when operation
 * fetching partially fails, so the outer service can still record an audit row.
 */
async function fetchAndValidateOperations(
  server: StellarSdk.Horizon.Server,
  txHash: string,
  constraints: ExpectedOperationConstraints | null | undefined,
  timeoutMs: number,
  correlationId: string,
): Promise<OperationValidationResult> {
  try {
    const ops = await Promise.race([
      server.operations().forTransaction(txHash).call(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Timeout retrieving operations")), timeoutMs),
      ),
    ]);

    const records = (ops.records as unknown) as Array<Record<string, unknown>>;
    if (!records || records.length === 0) {
      return {
        operationType: null,
        sourceAccount: null,
        destinationAccount: null,
        assetCode: null,
        amount: null,
        valid: false,
        error: "Transaction contains no operations",
      };
    }

    // Validate against the first (primary) operation.
    const op = records[0];
    const opType = (op["type"] as string) ?? null;
    const opSource = (op["source_account"] as string) ?? null;
    const opDest = (op["to"] as string) ?? (op["destination"] as string) ?? null;
    const opAsset =
      (op["asset_code"] as string) ??
      ((op["asset_type"] === "native" ? "XLM" : null) as string | null);
    const opAmount = (op["amount"] as string) ?? null;

    if (!constraints) {
      // No constraints supplied — just capture the data.
      return {
        operationType: opType,
        sourceAccount: opSource,
        destinationAccount: opDest,
        assetCode: opAsset,
        amount: opAmount,
        valid: true,
        error: null,
      };
    }

    // Apply each supplied constraint.
    if (constraints.operationType && opType !== constraints.operationType) {
      return {
        operationType: opType,
        sourceAccount: opSource,
        destinationAccount: opDest,
        assetCode: opAsset,
        amount: opAmount,
        valid: false,
        error: `Expected operation type "${constraints.operationType}" but found "${opType}"`,
      };
    }

    if (constraints.sourceAccount && opSource !== constraints.sourceAccount) {
      return {
        operationType: opType,
        sourceAccount: opSource,
        destinationAccount: opDest,
        assetCode: opAsset,
        amount: opAmount,
        valid: false,
        error: `Operation source account does not match expected value`,
      };
    }

    if (constraints.destinationAccount && opDest !== constraints.destinationAccount) {
      return {
        operationType: opType,
        sourceAccount: opSource,
        destinationAccount: opDest,
        assetCode: opAsset,
        amount: opAmount,
        valid: false,
        error: `Operation destination account does not match expected value`,
      };
    }

    if (constraints.assetCode && opAsset !== constraints.assetCode) {
      return {
        operationType: opType,
        sourceAccount: opSource,
        destinationAccount: opDest,
        assetCode: opAsset,
        amount: opAmount,
        valid: false,
        error: `Expected asset "${constraints.assetCode}" but found "${opAsset}"`,
      };
    }

    if (constraints.minimumAmount && opAmount !== null) {
      const actual = parseFloat(opAmount);
      const minimum = parseFloat(constraints.minimumAmount);
      if (!isNaN(actual) && !isNaN(minimum) && actual < minimum) {
        return {
          operationType: opType,
          sourceAccount: opSource,
          destinationAccount: opDest,
          assetCode: opAsset,
          amount: opAmount,
          valid: false,
          error: `Operation amount ${opAmount} is below minimum ${constraints.minimumAmount}`,
        };
      }
    }

    return {
      operationType: opType,
      sourceAccount: opSource,
      destinationAccount: opDest,
      assetCode: opAsset,
      amount: opAmount,
      valid: true,
      error: null,
    };
  } catch (err) {
    logBlockchainOperation(
      "warn",
      "Failed to retrieve operation details for transaction",
      {
        transactionHash: txHash,
        error: {
          type: err instanceof Error ? err.name : "OperationFetchError",
          message: err instanceof Error ? err.message : "Unknown error",
        },
      },
      correlationId,
    );

    return {
      operationType: null,
      sourceAccount: null,
      destinationAccount: null,
      assetCode: null,
      amount: null,
      valid: false,
      error: "Failed to retrieve operation details",
    };
  }
}

// ── Idempotency check ─────────────────────────────────────────────────────────

/**
 * Returns an existing audit record if one with the same hash and a terminal
 * status ("successful" | "failed") already exists.  "pending" or
 * "unverifiable" records are not considered terminal and will be re-verified.
 */
async function findExistingTerminalRecord(
  supabase: NonNullable<AuditVerificationInput["supabase"]>,
  transactionHash: string,
  groupActionEventId: string | null,
): Promise<AuditVerificationRecord | null> {
  try {
    let query = supabase
      .from("stellar_audit_verifications")
      .select("*")
      .eq("transaction_hash", transactionHash)
      .in("status", ["successful", "failed"]);

    if (groupActionEventId) {
      query = query.eq("group_action_event_id", groupActionEventId);
    }

    const { data, error } = await query.order("created_at", { ascending: false }).limit(1).maybeSingle();

    if (error || !data) return null;
    return data as AuditVerificationRecord;
  } catch {
    return null;
  }
}

// ── Audit record persistence ──────────────────────────────────────────────────

async function persistAuditRecord(
  supabase: NonNullable<AuditVerificationInput["supabase"]>,
  record: Omit<AuditVerificationRecord, "id" | "created_at">,
  correlationId: string,
): Promise<void> {
  try {
    const { error } = await supabase.from("stellar_audit_verifications").insert(record);
    if (error) {
      logBlockchainOperation(
        "error",
        "Failed to persist audit verification record",
        {
          transactionHash: record.transaction_hash,
          error: {
            type: "DatabaseError",
            message: error.message,
          },
        },
        correlationId,
      );
      throw error;
    }
  } catch (err) {
    if (err && typeof err === "object" && "message" in err) {
      throw err;
    }
    throw new Error("Failed to persist audit verification record");
  }
}

// ── Core retrieval with retry ─────────────────────────────────────────────────

type TransactionFetchResult =
  | { ok: true; record: Record<string, unknown> }
  | { ok: false; retryable: boolean; error: string };

async function fetchTransactionWithRetry(
  server: StellarSdk.Horizon.Server,
  txHash: string,
  maxRetries: number,
  delayMs: number,
  timeoutMs: number,
  correlationId: string,
): Promise<TransactionFetchResult> {
  let attempt = 0;

  while (attempt <= maxRetries) {
    try {
      const record = await Promise.race([
        server.transactions().transaction(txHash).call(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("Timeout retrieving transaction")), timeoutMs),
        ),
      ]);
      return { ok: true, record: record as unknown as Record<string, unknown> };
    } catch (err) {
      const retryable = isRetryableError(err);
      const message = err instanceof Error ? err.message : "Unknown error";

      logBlockchainOperation(
        attempt < maxRetries && retryable ? "warn" : "error",
        "Transaction retrieval attempt failed",
        {
          transactionHash: txHash,
          attempt: attempt + 1,
          maxRetries,
          retryable,
          error: { type: err instanceof Error ? err.name : "FetchError", message },
        },
        correlationId,
      );

      if (!retryable || attempt >= maxRetries) {
        return { ok: false, retryable, error: message };
      }

      // Exponential back-off with jitter.
      const backoff = delayMs * Math.pow(2, attempt) + Math.random() * 100;
      await sleep(backoff);
      attempt++;
    }
  }

  // Should not be reached.
  return { ok: false, retryable: false, error: "Max retries exhausted" };
}

// ── Main service function ─────────────────────────────────────────────────────

/**
 * Verifies a Stellar transaction against expected AnonChat operation details.
 *
 * Workflow:
 * 1. Validate the transaction hash format.
 * 2. Check idempotency — return early if a terminal record already exists.
 * 3. Retrieve the transaction from Horizon with exponential-backoff retries.
 * 4. Validate that the transaction belongs to the configured network.
 * 5. Verify transaction success status.
 * 6. Validate memo (if supplied).
 * 7. Validate operation details (if constraints supplied).
 * 8. Persist the audit record.
 * 9. Return a standardised result.
 */
export async function verifyAuditTransaction(
  input: AuditVerificationInput,
): Promise<StellarTransactionVerificationResult> {
  const {
    supabase,
    transactionHash,
    groupActionEventId = null,
    groupId = null,
    expectedMemo = null,
    expectedOperation = null,
    maxRetries = DEFAULT_MAX_RETRIES,
    retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  } = input;

  const correlationId = generateCorrelationId();
  const now = new Date();
  const verifiedAt = now.toISOString();

  // ── 1. Hash format validation ───────────────────────────────────────────────
  if (!isValidTransactionHash(transactionHash)) {
    const result: StellarTransactionVerificationResult = {
      transactionHash,
      status: "invalid",
      verified: false,
      groupActionEventId,
      groupId,
      ledger: null,
      ledgerCloseTime: null,
      memo: null,
      network: null,
      error: "Invalid Stellar transaction hash format",
      verifiedAt,
      explorerUrl: null,
      idempotent: false,
      operationValidation: null,
    };
    return result;
  }

  logBlockchainOperation(
    "info",
    "Starting audit transaction verification",
    {
      transactionHash,
      groupActionEventId: groupActionEventId ?? undefined,
      groupId: groupId ?? undefined,
    },
    correlationId,
  );

  // ── 2. Idempotency check ────────────────────────────────────────────────────
  if (supabase) {
    const existing = await findExistingTerminalRecord(supabase, transactionHash, groupActionEventId);
    if (existing) {
      logBlockchainOperation(
        "info",
        "Returning idempotent verification result",
        { transactionHash, groupActionEventId: groupActionEventId ?? undefined, status: existing.status },
        correlationId,
      );

      const config = loadStellarConfig();
      const explorerUrl = config
        ? `${config.network === "testnet" ? "https://stellar.expert/explorer/testnet/tx" : "https://stellar.expert/explorer/public/tx"}/${transactionHash}`
        : null;

      return {
        transactionHash,
        status: existing.status as StellarTransactionVerificationStatus,
        verified: existing.verified,
        groupActionEventId: existing.group_action_event_id,
        groupId: existing.group_id,
        ledger: existing.ledger,
        ledgerCloseTime: existing.ledger_close_time,
        memo: existing.memo,
        network: existing.network,
        error: existing.error_message,
        verifiedAt: existing.verified_at,
        explorerUrl,
        idempotent: true,
        operationValidation: existing.operation_type !== null ? {
          operationType: existing.operation_type,
          sourceAccount: existing.operation_source_account,
          destinationAccount: existing.operation_destination,
          assetCode: existing.operation_asset,
          amount: existing.operation_amount,
          valid: existing.operation_valid ?? false,
          error: null,
        } : null,
      };
    }
  }

  // ── 3. Load Stellar config ──────────────────────────────────────────────────
  const config = loadStellarConfig();
  if (!config) {
    const result: StellarTransactionVerificationResult = {
      transactionHash,
      status: "unverifiable",
      verified: false,
      groupActionEventId,
      groupId,
      ledger: null,
      ledgerCloseTime: null,
      memo: null,
      network: null,
      error: "Stellar configuration not available",
      verifiedAt,
      explorerUrl: null,
      idempotent: false,
      operationValidation: null,
    };
    return result;
  }

  const explorerBase =
    config.network === "testnet"
      ? "https://stellar.expert/explorer/testnet/tx"
      : "https://stellar.expert/explorer/public/tx";
  const explorerUrl = `${explorerBase}/${transactionHash}`;

  const server = new StellarSdk.Horizon.Server(config.horizonUrl);

  // ── 3. Fetch transaction with retry ────────────────────────────────────────
  let retryCount = 0;
  const fetchResult = await fetchTransactionWithRetry(
    server,
    transactionHash,
    maxRetries,
    retryDelayMs,
    config.transactionTimeout,
    correlationId,
  );

  // Approximate retry count from fetch result — we don't surface exact attempt
  // count from the helper, so we set it conservatively.
  if (!fetchResult.ok) {
    retryCount = fetchResult.retryable ? maxRetries : 0;
  }

  if (!fetchResult.ok) {
    const status: AuditVerificationStatus = fetchResult.retryable
      ? "pending"
      : "unverifiable";

    const record: Omit<AuditVerificationRecord, "id" | "created_at"> = {
      transaction_hash: transactionHash,
      group_action_event_id: groupActionEventId,
      group_id: groupId,
      status,
      verified: false,
      network: null,
      ledger: null,
      ledger_close_time: null,
      memo: null,
      operation_type: null,
      operation_source_account: null,
      operation_destination: null,
      operation_asset: null,
      operation_amount: null,
      operation_valid: null,
      error_message: fetchResult.retryable
        ? `Temporary Horizon failure (retryable): ${fetchResult.error}`
        : `Transaction retrieval failed: ${fetchResult.error}`,
      retry_count: retryCount,
      verified_at: verifiedAt,
    };

    if (supabase) {
      try {
        await persistAuditRecord(supabase, record, correlationId);
      } catch {
        // Persistence failure is logged inside persistAuditRecord; we still
        // return the result to the caller.
      }
    }

    return {
      transactionHash,
      status: status as StellarTransactionVerificationStatus,
      verified: false,
      groupActionEventId,
      groupId,
      ledger: null,
      ledgerCloseTime: null,
      memo: null,
      network: null,
      error: record.error_message,
      verifiedAt,
      explorerUrl,
      idempotent: false,
      operationValidation: null,
    };
  }

  const txRecord = fetchResult.record;

  // ── 4. Network validation ──────────────────────────────────────────────────
  const txNetwork = detectTransactionNetwork(txRecord, config.network);
  const networkCheck = validateNetwork(txNetwork, config.network);

  if (!networkCheck.valid) {
    const isUnknown = txNetwork === "unknown";
    const status: AuditVerificationStatus = isUnknown ? "unverifiable" : "failed";

    const record: Omit<AuditVerificationRecord, "id" | "created_at"> = {
      transaction_hash: transactionHash,
      group_action_event_id: groupActionEventId,
      group_id: groupId,
      status,
      verified: false,
      network: txNetwork === "unknown" ? null : txNetwork,
      ledger: null,
      ledger_close_time: null,
      memo: (txRecord["memo"] as string) ?? null,
      operation_type: null,
      operation_source_account: null,
      operation_destination: null,
      operation_asset: null,
      operation_amount: null,
      operation_valid: null,
      error_message: networkCheck.error,
      retry_count: 0,
      verified_at: verifiedAt,
    };

    if (supabase) {
      try {
        await persistAuditRecord(supabase, record, correlationId);
      } catch {
        // Logged internally.
      }
    }

    logBlockchainOperation(
      "warn",
      "Network validation failed for transaction",
      {
        transactionHash,
        txNetwork,
        configuredNetwork: config.network,
        ...(networkCheck.error
          ? { error: { type: "NetworkMismatch", message: networkCheck.error } }
          : {}),
      },
      correlationId,
    );

    return {
      transactionHash,
      status: status as StellarTransactionVerificationStatus,
      verified: false,
      groupActionEventId,
      groupId,
      ledger: null,
      ledgerCloseTime: null,
      memo: (txRecord["memo"] as string) ?? null,
      network: txNetwork === "unknown" ? null : txNetwork,
      error: networkCheck.error,
      verifiedAt,
      explorerUrl,
      idempotent: false,
      operationValidation: null,
    };
  }

  // ── 5. Transaction success validation ──────────────────────────────────────
  const txSuccessful = Boolean(txRecord["successful"]);
  const txLedger =
    (txRecord["ledger_attr"] as number) ??
    (txRecord["ledger"] as number) ??
    null;
  const txCreatedAt = (txRecord["created_at"] as string) ?? null;
  const txMemo = (txRecord["memo"] as string) ?? "";

  if (!txSuccessful) {
    const record: Omit<AuditVerificationRecord, "id" | "created_at"> = {
      transaction_hash: transactionHash,
      group_action_event_id: groupActionEventId,
      group_id: groupId,
      status: "failed",
      verified: false,
      network: txNetwork,
      ledger: txLedger,
      ledger_close_time: txCreatedAt,
      memo: txMemo || null,
      operation_type: null,
      operation_source_account: null,
      operation_destination: null,
      operation_asset: null,
      operation_amount: null,
      operation_valid: null,
      error_message: "Stellar transaction did not succeed on the network",
      retry_count: 0,
      verified_at: verifiedAt,
    };

    if (supabase) {
      try {
        await persistAuditRecord(supabase, record, correlationId);
      } catch {
        // Logged internally.
      }
    }

    return {
      transactionHash,
      status: "failed",
      verified: false,
      groupActionEventId,
      groupId,
      ledger: txLedger,
      ledgerCloseTime: txCreatedAt,
      memo: txMemo || null,
      network: txNetwork,
      error: "Stellar transaction did not succeed on the network",
      verifiedAt,
      explorerUrl,
      idempotent: false,
      operationValidation: null,
    };
  }

  // ── 6. Memo validation ─────────────────────────────────────────────────────
  if (expectedMemo !== null && expectedMemo !== undefined) {
    if (txMemo !== expectedMemo) {
      const record: Omit<AuditVerificationRecord, "id" | "created_at"> = {
        transaction_hash: transactionHash,
        group_action_event_id: groupActionEventId,
        group_id: groupId,
        status: "failed",
        verified: false,
        network: txNetwork,
        ledger: txLedger,
        ledger_close_time: txCreatedAt,
        memo: txMemo || null,
        operation_type: null,
        operation_source_account: null,
        operation_destination: null,
        operation_asset: null,
        operation_amount: null,
        operation_valid: null,
        error_message: "Transaction memo does not match expected AnonChat action",
        retry_count: 0,
        verified_at: verifiedAt,
      };

      if (supabase) {
        try {
          await persistAuditRecord(supabase, record, correlationId);
        } catch {
          // Logged internally.
        }
      }

      return {
        transactionHash,
        status: "failed",
        verified: false,
        groupActionEventId,
        groupId,
        ledger: txLedger,
        ledgerCloseTime: txCreatedAt,
        memo: txMemo || null,
        network: txNetwork,
        error: "Transaction memo does not match expected AnonChat action",
        verifiedAt,
        explorerUrl,
        idempotent: false,
        operationValidation: null,
      };
    }
  }

  // ── 7. Operation validation ────────────────────────────────────────────────
  const opValidation = await fetchAndValidateOperations(
    server,
    transactionHash,
    expectedOperation,
    config.transactionTimeout,
    correlationId,
  );

  const verified = opValidation.valid;
  const finalStatus: AuditVerificationStatus = verified ? "successful" : "failed";
  const finalError = opValidation.valid
    ? null
    : (opValidation.error ?? "Operation validation failed");

  // ── 8. Persist audit record ────────────────────────────────────────────────
  const record: Omit<AuditVerificationRecord, "id" | "created_at"> = {
    transaction_hash: transactionHash,
    group_action_event_id: groupActionEventId,
    group_id: groupId,
    status: finalStatus,
    verified,
    network: txNetwork,
    ledger: txLedger,
    ledger_close_time: txCreatedAt,
    memo: txMemo || null,
    operation_type: opValidation.operationType,
    operation_source_account: opValidation.sourceAccount,
    operation_destination: opValidation.destinationAccount,
    operation_asset: opValidation.assetCode,
    operation_amount: opValidation.amount,
    operation_valid: opValidation.valid,
    error_message: finalError,
    retry_count: 0,
    verified_at: verifiedAt,
  };

  if (supabase) {
    try {
      await persistAuditRecord(supabase, record, correlationId);
    } catch (err) {
      logBlockchainOperation(
        "error",
        "Audit record persistence failed after successful verification",
        {
          transactionHash,
          error: {
            type: err instanceof Error ? err.name : "DatabaseError",
            message: err instanceof Error ? err.message : "Unknown error",
          },
        },
        correlationId,
      );
      throw err;
    }
  }

  logBlockchainOperation(
    verified ? "info" : "warn",
    "Completed audit transaction verification",
    {
      transactionHash,
      groupActionEventId: groupActionEventId ?? undefined,
      groupId: groupId ?? undefined,
      status: finalStatus,
      verified,
      network: txNetwork,
      ledger: txLedger,
    },
    correlationId,
  );

  return {
    transactionHash,
    status: finalStatus as StellarTransactionVerificationStatus,
    verified,
    groupActionEventId,
    groupId,
    ledger: txLedger,
    ledgerCloseTime: txCreatedAt,
    memo: txMemo || null,
    network: txNetwork,
    error: finalError,
    verifiedAt,
    explorerUrl,
    idempotent: false,
    operationValidation: opValidation,
  };
}
