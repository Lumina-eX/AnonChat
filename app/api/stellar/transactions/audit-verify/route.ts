/**
 * POST  /api/stellar/transactions/audit-verify
 *
 * Full audit-grade transaction verification. Unlike the lighter
 * /transactions/verify endpoint, this route:
 * - Validates that the transaction belongs to the configured Stellar network.
 * - Validates operation-level details (type, accounts, asset, amount).
 * - Persists a detailed audit record in stellar_audit_verifications.
 * - Returns idempotent results for previously-verified transactions.
 * - Returns "pending" rather than "failed" for temporary Horizon outages.
 *
 * Request body:
 * {
 *   "transactionHash":      string            (required) 64-char hex
 *   "groupActionEventId":   string | null     (optional) UUID
 *   "groupId":              string | null     (optional)
 *   "expectedMemo":         string | null     (optional)
 *   "expectedOperation": {                    (optional)
 *     "operationType":       string           e.g. "payment"
 *     "sourceAccount":       string           Stellar G-address
 *     "destinationAccount":  string           Stellar G-address
 *     "assetCode":           string           e.g. "XLM"
 *     "minimumAmount":       string           e.g. "1.0000000"
 *   }
 * }
 *
 * GET  /api/stellar/transactions/audit-verify?transactionHash=<hash>
 *
 * Returns the most recent audit record for the given transaction hash.
 */

import { createClient } from "@/lib/supabase/server";
import { type NextRequest, NextResponse } from "next/server";
import { verifyAuditTransaction, isValidTransactionHash } from "@/lib/blockchain/audit-verification";
import type { ExpectedOperationConstraints } from "@/types/blockchain";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type AuditVerifyRequestBody = {
  transactionHash?: string;
  groupActionEventId?: string | null;
  groupId?: string | null;
  expectedMemo?: string | null;
  expectedOperation?: ExpectedOperationConstraints | null;
};

export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body: AuditVerifyRequestBody = await request.json().catch(() => ({}));
    const transactionHash = body.transactionHash?.trim();

    if (!transactionHash) {
      return NextResponse.json(
        { error: "transactionHash is required" },
        { status: 400 },
      );
    }

    if (!isValidTransactionHash(transactionHash)) {
      return NextResponse.json(
        { error: "Invalid Stellar transaction hash format" },
        { status: 400 },
      );
    }

    if (
      body.groupActionEventId &&
      !UUID_PATTERN.test(body.groupActionEventId)
    ) {
      return NextResponse.json(
        { error: "groupActionEventId must be a valid UUID" },
        { status: 400 },
      );
    }

    const verification = await verifyAuditTransaction({
      supabase,
      transactionHash,
      groupActionEventId: body.groupActionEventId ?? null,
      groupId: body.groupId ?? null,
      expectedMemo: body.expectedMemo ?? null,
      expectedOperation: body.expectedOperation ?? null,
    });

    if (!verification.verified) {
      return NextResponse.json(
        {
          error: verification.error ?? "Transaction audit verification failed",
          verification,
        },
        { status: 422 },
      );
    }

    return NextResponse.json({ verification }, { status: 200 });
  } catch (error) {
    console.error("[stellar/transactions/audit-verify] POST error:", error);
    return NextResponse.json(
      { error: "Failed to perform audit verification" },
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
        { error: "Invalid Stellar transaction hash format" },
        { status: 400 },
      );
    }

    const { data, error } = await supabase
      .from("stellar_audit_verifications")
      .select(
        "id, transaction_hash, group_action_event_id, group_id, status, verified, " +
        "network, ledger, ledger_close_time, memo, " +
        "operation_type, operation_source_account, operation_destination, operation_asset, operation_amount, operation_valid, " +
        "error_message, retry_count, verified_at, created_at",
      )
      .eq("transaction_hash", transactionHash)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) throw error;

    if (!data) {
      return NextResponse.json(
        { error: "No audit verification record found for this transaction hash" },
        { status: 404 },
      );
    }

    return NextResponse.json({
      verification: {
        id: data.id,
        transactionHash: data.transaction_hash,
        groupActionEventId: data.group_action_event_id,
        groupId: data.group_id,
        status: data.status,
        verified: data.verified,
        network: data.network,
        ledger: data.ledger,
        ledgerCloseTime: data.ledger_close_time,
        memo: data.memo,
        operationValidation: data.operation_type !== null ? {
          operationType: data.operation_type,
          sourceAccount: data.operation_source_account,
          destinationAccount: data.operation_destination,
          assetCode: data.operation_asset,
          amount: data.operation_amount,
          valid: data.operation_valid,
        } : null,
        error: data.error_message,
        retryCount: data.retry_count,
        verifiedAt: data.verified_at,
        createdAt: data.created_at,
      },
    });
  } catch (error) {
    console.error("[stellar/transactions/audit-verify] GET error:", error);
    return NextResponse.json(
      { error: "Failed to fetch audit verification record" },
      { status: 500 },
    );
  }
}
