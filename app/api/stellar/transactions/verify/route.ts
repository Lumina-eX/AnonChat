import { createAdminClient, createClient } from "@/lib/supabase/server";
import { type NextRequest, NextResponse } from "next/server";
import {
  isValidTransactionHash,
  verifyStellarTransaction,
} from "@/lib/blockchain/transaction-verification";
import { getTransactionExplorerUrl } from "@/lib/blockchain/stellar-service";
import type { SupabaseClientLike } from "@/lib/blockchain/stellar-service";
import type { StellarTransactionVerificationResult } from "@/types/blockchain";

type VerificationRequestBody = {
  transactionHash?: unknown;
  groupActionEventId?: unknown;
  groupId?: unknown;
};

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function publicVerification(result: StellarTransactionVerificationResult) {
  return {
    transactionHash: result.transactionHash,
    status: result.status,
    verified: result.verified,
    groupActionEventId: result.groupActionEventId,
    groupId: result.groupId,
    actionType: result.actionType,
    actionReference: result.actionReference,
    network: result.network,
    ledger: result.ledger,
    ledgerCloseTime: result.ledgerCloseTime,
    transactionSuccessful: result.transactionSuccessful,
    sourceAccount: result.sourceAccount,
    operationCount: result.operationCount,
    validationDetails: result.validationDetails,
    retryable: result.retryable,
    error: result.error,
    verifiedAt: result.verifiedAt,
    explorerUrl: result.explorerUrl,
  };
}

export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body: VerificationRequestBody | null = await request.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "A JSON request body is required" }, { status: 400 });
    }

    const transactionHash = typeof body.transactionHash === "string"
      ? body.transactionHash.trim()
      : "";
    const groupId = typeof body.groupId === "string" ? body.groupId.trim() : "";
    const groupActionEventId = typeof body.groupActionEventId === "string"
      ? body.groupActionEventId
      : null;

    if (!transactionHash) {
      return NextResponse.json(
        { error: "transactionHash is required" },
        { status: 400 },
      );
    }

    if (!isValidTransactionHash(transactionHash)) {
      return NextResponse.json(
        { error: "Invalid Stellar transaction hash" },
        { status: 400 },
      );
    }

    if (!groupId) {
      return NextResponse.json(
        { error: "groupId is required to verify an application action" },
        { status: 400 },
      );
    }

    if (groupActionEventId && !UUID_PATTERN.test(groupActionEventId)) {
      return NextResponse.json(
        { error: "groupActionEventId must be a valid UUID" },
        { status: 400 },
      );
    }

    if (groupActionEventId) {
      const { data: event, error: eventError } = await supabase
        .from("group_audit_events")
        .select("event_id, group_id, transaction_hash")
        .eq("event_id", groupActionEventId)
        .eq("group_id", groupId)
        .maybeSingle();
      if (eventError) throw eventError;
      if (
        !event ||
        typeof event.transaction_hash !== "string" ||
        event.transaction_hash.toLowerCase() !== transactionHash.toLowerCase()
      ) {
        return NextResponse.json({ error: "Transaction does not match an accessible audit event" }, { status: 404 });
      }
    } else {
      const { data: room, error: roomError } = await supabase
        .from("rooms")
        .select("id, stellar_tx_hash")
        .eq("id", groupId)
        .maybeSingle();
      if (roomError) throw roomError;
      if (
        !room ||
        typeof room.stellar_tx_hash !== "string" ||
        room.stellar_tx_hash.toLowerCase() !== transactionHash.toLowerCase()
      ) {
        return NextResponse.json({ error: "Transaction does not match an accessible group anchor" }, { status: 404 });
      }
    }

    const verification = await verifyStellarTransaction({
      supabase: createAdminClient() as unknown as SupabaseClientLike,
      transactionHash,
      expectedAction: groupActionEventId
        ? { type: "audit_event", groupId, eventId: groupActionEventId }
        : { type: "metadata_hash", groupId },
    });

    if (verification.status === "pending") {
      return NextResponse.json(
        {
          error: verification.error,
          verification: publicVerification(verification),
        },
        { status: 202 },
      );
    }

    if (verification.status === "unverifiable" && verification.retryable) {
      return NextResponse.json(
        {
          error: verification.error,
          verification: publicVerification(verification),
        },
        { status: 503 },
      );
    }

    if (!verification.verified) {
      return NextResponse.json(
        {
          error: verification.error ?? "Stellar transaction verification failed",
          verification: publicVerification(verification),
        },
        { status: 422 },
      );
    }

    return NextResponse.json({ verification: publicVerification(verification) }, { status: 200 });
  } catch (error) {
    console.error("[stellar/transactions/verify] POST error:", error);
    return NextResponse.json(
      { error: "Failed to verify Stellar transaction" },
      { status: 500 },
    );
  }
}

export async function GET(request: NextRequest) {
  try {
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { searchParams } = new URL(request.url);
    const transactionHash = searchParams.get("transactionHash")?.trim();

    if (!transactionHash) {
      return NextResponse.json(
        { error: "transactionHash query parameter is required" },
        { status: 400 },
      );
    }

    if (!isValidTransactionHash(transactionHash)) {
      return NextResponse.json(
        { error: "Invalid Stellar transaction hash" },
        { status: 400 },
      );
    }

    const { data, error } = await supabase
      .from("stellar_transaction_verifications")
      .select(
        "transaction_hash, group_action_event_id, group_id, action_type, action_reference, network, status, verified, ledger, ledger_close_time, transaction_successful, source_account, operation_count, validation_details, attempt_count, last_attempted_at, retryable, error_message, verified_at",
      )
      .eq("transaction_hash", transactionHash)
      .order("verified_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) throw error;

    if (!data) {
      return NextResponse.json(
        { error: "No verification result found for transactionHash" },
        { status: 404 },
      );
    }

    return NextResponse.json({
      verification: {
        transactionHash: data.transaction_hash,
        groupActionEventId: data.group_action_event_id,
        groupId: data.group_id,
        status: data.status,
        verified: data.verified,
        actionType: data.action_type,
        actionReference: data.action_reference,
        network: data.network,
        ledger: data.ledger,
        ledgerCloseTime: data.ledger_close_time,
        transactionSuccessful: data.transaction_successful,
        sourceAccount: data.source_account,
        operationCount: data.operation_count,
        validationDetails: data.validation_details,
        attempts: data.attempt_count,
        lastAttemptedAt: data.last_attempted_at,
        retryable: data.retryable,
        memo: data.memo,
        error: data.error_message,
        verifiedAt: data.verified_at,
        explorerUrl: getTransactionExplorerUrl(data.transaction_hash),
      },
    });
  } catch (error) {
    console.error("[stellar/transactions/verify] GET error:", error);
    return NextResponse.json(
      { error: "Failed to fetch Stellar transaction verification" },
      { status: 500 },
    );
  }
}
