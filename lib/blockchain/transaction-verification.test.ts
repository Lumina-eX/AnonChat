import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  deriveMetadataAnchorMemo,
  deriveMemoGroupId,
} from "@/lib/blockchain/memo";
import type {
  StellarTransaction,
  StellarTransactionVerificationStatus,
} from "@/types/blockchain";
import type { StellarVerificationLookup } from "@/lib/blockchain/stellar-service";

const { getTransactionForVerificationMock } = vi.hoisted(() => ({
  getTransactionForVerificationMock: vi.fn(),
}));

vi.mock("@/lib/blockchain/stellar-service", () => ({
  getTransactionForVerification: getTransactionForVerificationMock,
  getTransactionExplorerUrl: vi.fn(() => null),
}));
vi.mock("@/lib/blockchain/logger", () => ({
  generateCorrelationId: vi.fn(() => "verification-test"),
  logBlockchainOperation: vi.fn(),
}));

import {
  buildVerificationResult,
  classifyTransactionStatus,
  isValidTransactionHash,
  verifyStellarTransaction,
} from "./transaction-verification";

const VALID_HASH = "a".repeat(64);
const GROUP_ID = "room_123";
const METADATA_HASH = "b".repeat(64);
const EXPECTED_MEMO = deriveMetadataAnchorMemo(GROUP_ID, METADATA_HASH);
const SOURCE_ACCOUNT = "G" + "A".repeat(55);

const resolvedAction = {
  type: "metadata_hash" as const,
  groupId: GROUP_ID,
  actionReference: METADATA_HASH,
  groupActionEventId: null,
  expectedMemo: EXPECTED_MEMO,
};

function makeTransaction(
  overrides: Partial<StellarTransaction> = {},
): StellarTransaction {
  return {
    hash: VALID_HASH,
    memo: EXPECTED_MEMO,
    memoType: "text",
    ledger: 123,
    ledgerCloseTime: "2026-12-01T10:00:00.000Z",
    created_at: "2026-12-01T10:00:00.000Z",
    successful: true,
    source_account: SOURCE_ACCOUNT,
    operation_count: 1,
    operations: [{
      type: "payment",
      from: SOURCE_ACCOUNT,
      to: SOURCE_ACCOUNT,
      assetType: "native",
      amount: "0.0000001",
    }],
    network: "testnet",
    networkPassphrase: "Test SDF Network ; September 2015",
    networkVerified: true,
    operationsVerified: true,
    ...overrides,
  };
}

function foundLookup(transaction = makeTransaction()): StellarVerificationLookup {
  return {
    status: "found",
    transaction,
    network: "testnet",
    expectedSourceAccount: SOURCE_ACCOUNT,
  };
}

function makeSupabase() {
  const rpc = vi.fn(async (functionName: string, args: Record<string, unknown>) => {
    void functionName;
    void args;
    return { data: { id: "verification-id" }, error: null };
  });
  const from = vi.fn((table: string) => {
    const query: Record<string, any> = {
      select: () => query,
      update: () => query,
      eq: () => query,
      maybeSingle: async () => ({
        data: table === "rooms"
          ? {
              id: GROUP_ID,
              metadata_hash: METADATA_HASH,
              stellar_tx_hash: VALID_HASH,
            }
          : null,
        error: null,
      }),
      then: (resolve: (value: { error: null }) => unknown) =>
        Promise.resolve({ error: null }).then(resolve),
    };
    return query;
  });
  return { from, rpc };
}

describe("Stellar transaction verification", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("accepts only well-formed 64-character transaction hashes", () => {
    expect(isValidTransactionHash(VALID_HASH)).toBe(true);
    expect(isValidTransactionHash("not-a-stellar-transaction")).toBe(false);
    expect(isValidTransactionHash("g".repeat(64))).toBe(false);
    expect(isValidTransactionHash("a".repeat(63))).toBe(false);
  });

  it("classifies confirmed transaction success and failure", () => {
    expect(classifyTransactionStatus(makeTransaction({ successful: true }))).toBe("successful");
    expect(classifyTransactionStatus(makeTransaction({ successful: false }))).toBe("failed");
    expect(classifyTransactionStatus(null)).toBe("pending");
  });

  it("verifies successful transactions only when all action checks match", () => {
    const result = buildVerificationResult({
      transactionHash: VALID_HASH,
      lookup: foundLookup(),
      action: resolvedAction,
      actionMatched: true,
      expectedMemo: EXPECTED_MEMO,
    });

    expect(result).toMatchObject({
      status: "successful",
      verified: true,
      network: "testnet",
      ledger: 123,
      ledgerCloseTime: "2026-12-01T10:00:00.000Z",
      transactionSuccessful: true,
      validationDetails: {
        actionMatched: true,
        hashMatched: true,
        networkMatched: true,
        transactionSuccessful: true,
        ledgerIncluded: true,
        memoMatched: true,
        operationMatched: true,
      },
    });
  });

  it("does not verify failed, missing, or temporarily unavailable transactions", () => {
    const failed = buildVerificationResult({
      transactionHash: VALID_HASH,
      lookup: foundLookup(makeTransaction({ successful: false })),
      action: resolvedAction,
      actionMatched: true,
      expectedMemo: EXPECTED_MEMO,
    });
    const pending = buildVerificationResult({
      transactionHash: VALID_HASH,
      lookup: { status: "not_found", network: "testnet" },
      action: resolvedAction,
      actionMatched: true,
      expectedMemo: EXPECTED_MEMO,
    });
    const retryable = buildVerificationResult({
      transactionHash: VALID_HASH,
      lookup: {
        status: "unavailable",
        network: "testnet",
        retryable: true,
        reason: "Horizon is temporarily unavailable; retry verification",
      },
      action: resolvedAction,
      actionMatched: true,
      expectedMemo: EXPECTED_MEMO,
    });

    expect(failed.status).toBe("failed");
    expect(failed.verified).toBe(false);
    expect(pending.status).toBe("pending");
    expect(pending.retryable).toBe(true);
    expect(retryable.status).toBe("unverifiable");
    expect(retryable.retryable).toBe(true);
    expect(retryable.verified).toBe(false);
  });

  it("rejects a network mismatch, wrong memo, and unexpected operation", () => {
    const networkMismatch = buildVerificationResult({
      transactionHash: VALID_HASH,
      lookup: {
        status: "unavailable",
        network: "testnet",
        retryable: false,
        reason: "Configured Horizon endpoint is on a different Stellar network",
      },
      action: resolvedAction,
      actionMatched: true,
      expectedMemo: EXPECTED_MEMO,
    });
    const wrongMemo = buildVerificationResult({
      transactionHash: VALID_HASH,
      lookup: foundLookup(makeTransaction({ memo: "not-the-action-memo" })),
      action: resolvedAction,
      actionMatched: true,
      expectedMemo: EXPECTED_MEMO,
    });
    const wrongOperation = buildVerificationResult({
      transactionHash: VALID_HASH,
      lookup: foundLookup(makeTransaction({ operationsVerified: false })),
      action: resolvedAction,
      actionMatched: true,
      expectedMemo: EXPECTED_MEMO,
    });

    expect(networkMismatch.status).toBe("unverifiable");
    expect(networkMismatch.retryable).toBe(false);
    expect(wrongMemo.status).toBe("failed");
    expect(wrongOperation.status).toBe("failed");
    expect([networkMismatch, wrongMemo, wrongOperation].every((result) => !result.verified)).toBe(true);
  });

  it("classifies legacy group-only memos as unverifiable for action-bound verification", () => {
    const result = buildVerificationResult({
      transactionHash: VALID_HASH,
      lookup: foundLookup(makeTransaction({ memo: deriveMemoGroupId(GROUP_ID) })),
      action: resolvedAction,
      actionMatched: true,
      expectedMemo: EXPECTED_MEMO,
    });

    expect(result.status).toBe("unverifiable");
    expect(result.error).toContain("Legacy group memo");
    expect(result.verified).toBe(false);
  });

  it("persists identical repeated verification attempts idempotently", async () => {
    const supabase = makeSupabase();
    getTransactionForVerificationMock.mockResolvedValue(foundLookup());

    const first = await verifyStellarTransaction({
      supabase: supabase as never,
      transactionHash: VALID_HASH.toUpperCase(),
      expectedAction: { type: "metadata_hash", groupId: GROUP_ID },
    });
    const second = await verifyStellarTransaction({
      supabase: supabase as never,
      transactionHash: VALID_HASH,
      expectedAction: { type: "metadata_hash", groupId: GROUP_ID },
    });

    expect(first.verified).toBe(true);
    expect(second.verified).toBe(true);
    expect(getTransactionForVerificationMock).toHaveBeenNthCalledWith(1, VALID_HASH);
    expect(supabase.rpc).toHaveBeenCalledTimes(2);
    expect(supabase.rpc.mock.calls[0][1].p_verification_key)
      .toBe(supabase.rpc.mock.calls[1][1].p_verification_key);
  });

  it("does not mark a hash verified without a database-matched application action", () => {
    const result = buildVerificationResult({
      transactionHash: VALID_HASH,
      lookup: foundLookup(),
      action: null,
      actionMatched: false,
      expectedMemo: null,
    });

    expect(result.status).toBe("unverifiable");
    expect(result.verified).toBe(false);
  });

  it("marks malformed hashes invalid without accepting a chain result", () => {
    const result = buildVerificationResult({
      transactionHash: "bad-hash",
      lookup: null,
      action: null,
      actionMatched: false,
      expectedMemo: null,
    });

    expect(result.status as StellarTransactionVerificationStatus).toBe("invalid");
    expect(result.verified).toBe(false);
  });
});
