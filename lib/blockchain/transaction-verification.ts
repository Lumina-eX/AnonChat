import { createHash } from "crypto";
import {
  getTransactionExplorerUrl,
  getTransactionForVerification,
  type StellarVerificationLookup,
  type SupabaseClientLike,
} from "@/lib/blockchain/stellar-service";
import {
  deriveAuditEventMemo,
  deriveMetadataAnchorMemo,
  memoMatchesGroup,
} from "@/lib/blockchain/memo";
import {
  generateCorrelationId,
  logBlockchainOperation,
} from "@/lib/blockchain/logger";
import type {
  StellarTransaction,
  StellarTransactionVerificationResult,
  StellarTransactionVerificationStatus,
} from "@/types/blockchain";

export type ExpectedStellarAction =
  | { type: "metadata_hash"; groupId: string; metadataHash?: string }
  | { type: "audit_event"; groupId: string; eventId: string };

export type VerifyStellarTransactionInput = {
  supabase?: SupabaseClientLike;
  transactionHash: string;
  expectedAction?: ExpectedStellarAction;
};

const STELLAR_TX_HASH_PATTERN = /^[a-fA-F0-9]{64}$/;

type ResolvedAction = {
  type: "metadata_hash" | "audit_event";
  groupId: string;
  actionReference: string | null;
  groupActionEventId: string | null;
  expectedMemo: string | null;
};

function verificationLogContext({
  transactionHash,
  groupActionEventId,
  groupId,
}: {
  transactionHash: string;
  groupActionEventId: string | null;
  groupId: string | null;
}) {
  return {
    transactionHash,
    groupActionEventId,
    ...(groupId ? { groupId } : {}),
  };
}

export function isValidTransactionHash(transactionHash: string): boolean {
  return STELLAR_TX_HASH_PATTERN.test(transactionHash);
}

export function classifyTransactionStatus(
  transaction: Pick<StellarTransaction, "successful"> | null,
): StellarTransactionVerificationStatus {
  if (!transaction) return "pending";
  return transaction.successful ? "successful" : "failed";
}

async function resolveExpectedAction(
  supabase: SupabaseClientLike,
  transactionHash: string,
  action: ExpectedStellarAction,
): Promise<ResolvedAction | null> {
  if (action.type === "metadata_hash") {
    const { data: room, error: roomError } = await supabase
      .from("rooms")
      .select("id, metadata_hash, stellar_tx_hash")
      .eq("id", action.groupId)
      .maybeSingle();
    if (roomError) throw roomError;

    if (
      room &&
      typeof room.metadata_hash === "string" &&
      typeof room.stellar_tx_hash === "string" &&
      room.stellar_tx_hash.toLowerCase() === transactionHash.toLowerCase() &&
      (!action.metadataHash || room.metadata_hash === action.metadataHash)
    ) {
      return {
        type: action.type,
        groupId: action.groupId,
        actionReference: room.metadata_hash,
        groupActionEventId: null,
        expectedMemo: deriveMetadataAnchorMemo(action.groupId, room.metadata_hash),
      };
    }

    if (!action.metadataHash) return null;
    const { data: attempt, error: attemptError } = await supabase
      .from("stellar_transaction_attempts")
      .select("id, group_id, submission_type, payload_hash, stellar_tx_hash")
      .eq("group_id", action.groupId)
      .eq("submission_type", "metadata_hash")
      .eq("payload_hash", action.metadataHash)
      .eq("stellar_tx_hash", transactionHash)
      .maybeSingle();
    if (attemptError) throw attemptError;
    if (!attempt) return null;

    return {
      type: action.type,
      groupId: action.groupId,
      actionReference: action.metadataHash,
      groupActionEventId: null,
      expectedMemo: deriveMetadataAnchorMemo(action.groupId, action.metadataHash),
    };
  }

  const { data: event, error: eventError } = await supabase
    .from("group_audit_events")
    .select("event_id, group_id, metadata_hash, transaction_hash")
    .eq("event_id", action.eventId)
    .eq("group_id", action.groupId)
    .maybeSingle();
  if (eventError) throw eventError;
  if (
    !event ||
    typeof event.metadata_hash !== "string" ||
    typeof event.transaction_hash !== "string" ||
    event.transaction_hash.toLowerCase() !== transactionHash.toLowerCase()
  ) {
    return null;
  }

  const { data: attempt, error: attemptError } = await supabase
    .from("stellar_transaction_attempts")
    .select("id, group_id, submission_type, payload_hash, stellar_tx_hash")
    .eq("group_id", action.groupId)
    .eq("submission_type", "audit_event")
    .eq("audit_event_id", action.eventId)
    .eq("payload_hash", `${action.eventId}:${event.metadata_hash}`)
    .eq("stellar_tx_hash", transactionHash)
    .maybeSingle();
  if (attemptError) throw attemptError;
  if (!attempt) return null;

  return {
    type: action.type,
    groupId: action.groupId,
    actionReference: action.eventId,
    groupActionEventId: action.eventId,
    expectedMemo: deriveAuditEventMemo(
      action.groupId,
      action.eventId,
      event.metadata_hash,
    ),
  };
}

function emptyValidationDetails(): Record<string, boolean | null> {
  return {
    actionMatched: false,
    hashMatched: null,
    networkMatched: null,
    transactionSuccessful: null,
    ledgerIncluded: null,
    memoMatched: null,
    memoTypeMatched: null,
    operationMatched: null,
  };
}

export function buildVerificationResult({
  transactionHash,
  lookup,
  action,
  actionMatched,
  expectedMemo,
  now = new Date(),
}: {
  transactionHash: string;
  lookup: StellarVerificationLookup | null;
  action: ResolvedAction | null;
  actionMatched: boolean;
  expectedMemo: string | null;
  now?: Date;
}): StellarTransactionVerificationResult {
  const groupActionEventId = action?.groupActionEventId ?? null;
  const groupId = action?.groupId ?? null;
  const base = {
    transactionHash,
    groupActionEventId,
    groupId,
    ledger: null as number | null,
    memo: null as string | null,
    error: null as string | null,
    verifiedAt: now.toISOString(),
    explorerUrl: isValidTransactionHash(transactionHash)
      ? getTransactionExplorerUrl(transactionHash)
      : null,
    actionType: action?.type ?? null,
    actionReference: action?.actionReference ?? null,
    network: lookup?.status === "found" || lookup?.status === "not_found"
      ? lookup.network
      : lookup?.network ?? null,
    retryable: false,
    ledgerCloseTime: null as string | null,
    transactionSuccessful: null as boolean | null,
    sourceAccount: null as string | null,
    operationCount: null as number | null,
    validationDetails: emptyValidationDetails(),
    transaction: null as StellarTransaction | null,
  };

  if (!isValidTransactionHash(transactionHash)) {
    return {
      ...base,
      status: "invalid",
      verified: false,
      error: "Invalid Stellar transaction hash",
    };
  }

  if (!action) {
    return {
      ...base,
      status: "unverifiable",
      verified: false,
      retryable: false,
      error: "Expected application action could not be matched to this transaction",
    };
  }

  if (!actionMatched) {
    return {
      ...base,
      status: "unverifiable",
      verified: false,
      error: "Expected application action could not be matched to this transaction",
    };
  }

  if (!lookup || lookup.status === "unavailable") {
    return {
      ...base,
      status: "unverifiable",
      verified: false,
      retryable: lookup?.status === "unavailable" && lookup.retryable,
      error: lookup?.status === "unavailable"
        ? lookup.reason
        : "Stellar network verification is unavailable",
    };
  }

  if (lookup.status === "not_found") {
    return {
      ...base,
      status: "pending",
      verified: false,
      retryable: true,
      error: "Transaction is not yet available on the configured Stellar network",
    };
  }

  const transaction = lookup.transaction;
  const hashMatched = transaction.hash.toLowerCase() === transactionHash.toLowerCase();
  const ledgerCloseTime = transaction.ledgerCloseTime ?? transaction.created_at;
  const ledgerIncluded =
    Number.isInteger(transaction.ledger) &&
    transaction.ledger > 0 &&
    Boolean(ledgerCloseTime) &&
    Number.isFinite(Date.parse(ledgerCloseTime ?? ""));
  const memoType = transaction.memoType?.toLowerCase();
  const memoTypeMatched =
    memoType === undefined || memoType === "text" || memoType === "memo_text";
  const memoMatched =
    expectedMemo !== null &&
    transaction.memo === expectedMemo &&
    memoTypeMatched;
  const legacyMemoOnly =
    !memoMatched && memoMatchesGroup(action.groupId, transaction.memo);
  const operationMatched =
    transaction.networkVerified === true &&
    transaction.operationsVerified === true &&
    transaction.operation_count === transaction.operations?.length;
  const validationDetails = {
    actionMatched,
    hashMatched,
    networkMatched: transaction.networkVerified === true,
    transactionSuccessful: transaction.successful,
    ledgerIncluded,
    memoMatched,
    memoTypeMatched,
    operationMatched,
  };
  const details = {
    ...base,
    ledger: transaction.ledger || null,
    memo: transaction.memo || null,
    network: lookup.network,
    ledgerCloseTime: ledgerCloseTime ?? null,
    transactionSuccessful: transaction.successful,
    sourceAccount: transaction.source_account ?? null,
    operationCount: transaction.operation_count ?? null,
    validationDetails,
    transaction,
  };

  if (!transaction.successful) {
    return {
      ...details,
      status: "failed",
      verified: false,
      error: "Stellar transaction failed on the configured network",
    };
  }

  if (legacyMemoOnly) {
    return {
      ...details,
      status: "unverifiable",
      verified: false,
      error: "Legacy group memo does not commit to the expected application action",
    };
  }

  if (!hashMatched || !ledgerIncluded || !memoMatched || !operationMatched) {
    return {
      ...details,
      status: "failed",
      verified: false,
      error: "Transaction does not match the expected AnonChat action",
    };
  }

  return {
    ...details,
    status: "successful",
    verified: true,
    error: null,
  };
}

function verificationKey(result: StellarTransactionVerificationResult): string {
  const identity = [
    result.network ?? "unknown",
    result.transactionHash.toLowerCase(),
    result.actionType ?? "unknown",
    result.groupId ?? "",
    result.actionReference ?? "",
  ].join("|");
  return createHash("sha256").update(identity).digest("hex");
}

async function storeVerificationResult(
  supabase: SupabaseClientLike,
  result: StellarTransactionVerificationResult,
) {
  if (!supabase.rpc) {
    throw new Error("Verification storage requires the privileged database RPC client");
  }

  const { data, error } = await supabase.rpc("record_stellar_transaction_verification", {
    p_verification_key: verificationKey(result),
    p_transaction_hash: result.transactionHash,
    p_group_action_event_id: result.groupActionEventId,
    p_group_id: result.groupId,
    p_action_type: result.actionType,
    p_action_reference: result.actionReference,
    p_network: result.network,
    p_status: result.status,
    p_verified: result.verified,
    p_ledger: result.ledger,
    p_ledger_close_time: result.ledgerCloseTime,
    p_transaction_successful: result.transactionSuccessful,
    p_memo: result.memo,
    p_source_account: result.sourceAccount,
    p_operation_count: result.operationCount,
    p_validation_details: result.validationDetails,
    p_error_message: result.error,
    p_retryable: result.retryable,
    p_verified_at: result.verifiedAt,
  });
  if (error) throw error;
  if (!data) throw new Error("Verification record RPC returned no result");
}

export async function verifyStellarTransaction({
  supabase,
  transactionHash,
  expectedAction,
}: VerifyStellarTransactionInput): Promise<StellarTransactionVerificationResult> {
  const correlationId = generateCorrelationId();
  const normalizedHash = transactionHash.toLowerCase();
  const groupActionEventId =
    expectedAction?.type === "audit_event" ? expectedAction.eventId : null;
  const groupId = expectedAction?.groupId ?? null;

  logBlockchainOperation(
    "info",
    "Starting Stellar transaction verification",
    verificationLogContext({ transactionHash: normalizedHash, groupActionEventId, groupId }),
    correlationId,
  );

  let resolvedAction: ResolvedAction | null = null;
  if (supabase && expectedAction && isValidTransactionHash(normalizedHash)) {
    resolvedAction = await resolveExpectedAction(supabase, normalizedHash, expectedAction);
  }

  const action: ResolvedAction | null = resolvedAction ?? (expectedAction
    ? {
        type: expectedAction.type,
        groupId: expectedAction.groupId,
        actionReference: expectedAction.type === "audit_event"
          ? expectedAction.eventId
          : expectedAction.metadataHash ?? null,
        groupActionEventId,
        expectedMemo: null,
      }
    : null);

  const lookup = isValidTransactionHash(normalizedHash) && resolvedAction
    ? await getTransactionForVerification(normalizedHash)
    : null;
  const result = buildVerificationResult({
    transactionHash: normalizedHash,
    lookup,
    action,
    actionMatched: resolvedAction !== null,
    expectedMemo: resolvedAction?.expectedMemo ?? null,
  });

  if (supabase) {
    try {
      await storeVerificationResult(supabase, result);
      if (result.actionType) {
        const { error } = await supabase
          .from("transaction_receipts")
          .update({
            status: result.verified
              ? "confirmed"
              : result.status === "failed"
                ? "failed"
                : "pending",
            ledger_sequence: result.ledger,
            block_timestamp: result.ledgerCloseTime,
            confirmed_at: result.verified ? result.verifiedAt : null,
            error_message: result.error,
          })
          .eq("transaction_hash", normalizedHash);
        if (error) throw error;
      }
    } catch (error) {
      logBlockchainOperation(
        "error",
        "Failed to store Stellar transaction verification result",
        {
          ...verificationLogContext({
            transactionHash: normalizedHash,
            groupActionEventId,
            groupId,
          }),
          errorType: error instanceof Error ? error.name : "DatabaseError",
        },
        correlationId,
      );
      throw error;
    }
  }

  logBlockchainOperation(
    result.verified ? "info" : "warn",
    "Completed Stellar transaction verification",
    {
      ...verificationLogContext({
        transactionHash: normalizedHash,
        groupActionEventId,
        groupId,
      }),
      status: result.status,
      verified: result.verified,
      retryable: result.retryable,
      validationDetails: result.validationDetails,
      verificationError: result.error,
    },
    correlationId,
  );

  return result;
}
