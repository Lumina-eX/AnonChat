import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  classifySubmissionFailure,
  evaluateRetryEligibility,
  isAmbiguousNetworkError,
  recoverSubmissionOutcome,
  shouldApplyStateChanges,
  submissionResponseProvesAcceptance,
  submitTransactionSafely,
} from "@/lib/blockchain/transaction-submission";
import type { StellarTransaction } from "@/types/blockchain";

const HASH = "a".repeat(64);

function record(overrides: Partial<StellarTransaction> = {}): StellarTransaction {
  return {
    hash: HASH,
    memo: "grp_abc",
    ledger: 12,
    created_at: new Date().toISOString(),
    successful: true,
    ...overrides,
  };
}

function ambiguousError() {
  return Object.assign(new Error("Timeout waiting for Horizon response"), {
    name: "TimeoutError",
  });
}

function rateLimitError() {
  return Object.assign(new Error("Too Many Requests"), { response: { status: 429 } });
}

function rejectedError() {
  return Object.assign(new Error("Transaction failed"), {
    response: {
      status: 400,
      data: { extras: { result_codes: { transaction: "tx_failed", operations: ["op_underfunded"] } } },
    },
  });
}

function sequenceError() {
  return Object.assign(new Error("Transaction Sequence Number Mismatch"), {
    extras: { result_codes: { transaction: "tx_bad_seq" } },
  });
}

beforeEach(() => {
  for (const level of ["error", "warn", "info"] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
});

describe("submission failure classification", () => {
  it("classifies ambiguous network failures as outcome-unknown and retry-blocked", () => {
    const failure = classifySubmissionFailure(ambiguousError());
    expect(failure).toMatchObject({
      kind: "ambiguous_network",
      retryEligibility: "retry_blocked_unknown_outcome",
      requiresOutcomeVerification: true,
    });
  });

  it("classifies gateway and socket failures as ambiguous", () => {
    expect(isAmbiguousNetworkError(Object.assign(new Error("socket hang up")))).toBe(true);
    expect(isAmbiguousNetworkError({ response: { status: 503 } })).toBe(true);
    expect(isAmbiguousNetworkError({ response: { status: 504 } })).toBe(true);
  });

  it("classifies sequence conflicts with refresh guidance", () => {
    const failure = classifySubmissionFailure(sequenceError());
    expect(failure).toMatchObject({
      kind: "sequence_conflict",
      code: "tx_bad_seq",
      retryEligibility: "retry_blocked_sequence_refresh_required",
      requiresOutcomeVerification: false,
    });
  });

  it("classifies rate-limit refusals as safely retryable", () => {
    const failure = classifySubmissionFailure(rateLimitError());
    expect(failure).toMatchObject({
      kind: "retryable_network",
      code: "429",
      retryEligibility: "retry_eligible",
      requiresOutcomeVerification: false,
    });
  });

  it("classifies Horizon rejections as non-retryable", () => {
    const failure = classifySubmissionFailure(rejectedError());
    expect(failure).toMatchObject({
      kind: "rejected",
      code: "tx_failed",
      retryEligibility: "retry_blocked_non_retryable",
      requiresOutcomeVerification: false,
    });
  });

  it("evaluates the attempt budget on top of the classified guidance", () => {
    const failure = classifySubmissionFailure(rateLimitError());
    expect(
      evaluateRetryEligibility({ failure, attemptCount: 2, maxAttempts: 3 }),
    ).toBe("retry_eligible");
    expect(
      evaluateRetryEligibility({ failure, attemptCount: 3, maxAttempts: 3 }),
    ).toBe("retry_blocked_max_attempts");
    expect(
      evaluateRetryEligibility({
        failure: classifySubmissionFailure(ambiguousError()),
        attemptCount: 1,
        maxAttempts: 3,
      }),
    ).toBe("retry_blocked_unknown_outcome");
  });
});

describe("submission response validation", () => {
  it("only accepts responses that prove the transaction landed", () => {
    expect(submissionResponseProvesAcceptance({ hash: HASH, ledger: 5 })).toBe(true);
    expect(submissionResponseProvesAcceptance({ hash: HASH })).toBe(true);
    expect(submissionResponseProvesAcceptance({ hash: HASH, successful: false })).toBe(false);
    expect(submissionResponseProvesAcceptance({ ledger: 5 })).toBe(false);
    expect(submissionResponseProvesAcceptance({ hash: "", ledger: 5 })).toBe(false);
    expect(submissionResponseProvesAcceptance({ hash: HASH, ledger: 0 })).toBe(false);
  });
});

describe("submitTransactionSafely", () => {
  it("reports confirmed only for provably accepted submissions", async () => {
    const submit = vi.fn().mockResolvedValue({ hash: HASH, ledger: 9, fee_charged: "100" });
    const result = await submitTransactionSafely({ submit, transactionHash: HASH });

    expect(result).toMatchObject({
      status: "confirmed",
      verified: true,
      transactionHash: HASH,
      ledger: 9,
      feeCharged: "100",
    });
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("never reports success when acceptance is unproven and verification is unavailable", async () => {
    const submit = vi.fn().mockResolvedValue({ successful: false });
    const result = await submitTransactionSafely({ submit, transactionHash: HASH });

    expect(result.status).toBe("unknown_outcome");
    expect(result.verified).toBe(false);
    expect(shouldApplyStateChanges(result)).toBe(false);
  });

  it("respects a caller-supplied verification veto", async () => {
    const submit = vi.fn().mockResolvedValue({ hash: HASH, ledger: 4 });
    const result = await submitTransactionSafely({
      submit,
      transactionHash: HASH,
      verifySubmission: () => false,
      getTransaction: vi.fn().mockResolvedValue(record()),
    });

    expect(result.status).toBe("confirmed");
    expect(result.verified).toBe(true);
    expect(result.recoveryUsed).toBe(true);
  });

  it("submits exactly once and recovers ambiguous outcomes on-chain", async () => {
    const submit = vi.fn().mockRejectedValue(ambiguousError());
    const getTransaction = vi.fn().mockResolvedValue(record());

    const result = await submitTransactionSafely({
      submit,
      transactionHash: HASH,
      getTransaction,
      pollAttempts: 2,
    });

    expect(submit).toHaveBeenCalledTimes(1);
    expect(getTransaction).toHaveBeenCalledWith(HASH);
    expect(result).toMatchObject({
      status: "confirmed",
      verified: true,
      recoveryUsed: true,
      transactionHash: HASH,
    });
    expect(shouldApplyStateChanges(result)).toBe(true);
  });

  it("reports unknown outcome when recovery cannot find the transaction", async () => {
    const submit = vi.fn().mockRejectedValue(ambiguousError());
    const getTransaction = vi.fn().mockResolvedValue(null);

    const result = await submitTransactionSafely({
      submit,
      transactionHash: HASH,
      getTransaction,
      pollAttempts: 2,
      pollDelayMs: 0,
    });

    expect(submit).toHaveBeenCalledTimes(1);
    expect(getTransaction).toHaveBeenCalledTimes(2);
    expect(result.status).toBe("unknown_outcome");
    expect(result.verified).toBe(false);
    expect(result.failure?.retryEligibility).toBe("retry_blocked_unknown_outcome");
    expect(shouldApplyStateChanges(result)).toBe(false);
  });

  it("treats an on-chain failed record as a definitive failure", async () => {
    const submit = vi.fn().mockRejectedValue(ambiguousError());
    const getTransaction = vi.fn().mockResolvedValue(record({ successful: false }));

    const result = await submitTransactionSafely({
      submit,
      transactionHash: HASH,
      getTransaction,
    });

    expect(result.status).toBe("failed");
    expect(result.verified).toBe(true);
    expect(result.failure?.kind).toBe("rejected");
  });

  it("returns definitive sequence-conflict guidance without resubmitting", async () => {
    const submit = vi.fn().mockRejectedValue(sequenceError());
    const result = await submitTransactionSafely({ submit, transactionHash: HASH });

    expect(submit).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("failed");
    expect(result.failure).toMatchObject({
      kind: "sequence_conflict",
      retryEligibility: "retry_blocked_sequence_refresh_required",
    });
  });

  it("marks rate-limit refusals as safely retryable without verification", async () => {
    const submit = vi.fn().mockRejectedValue(rateLimitError());
    const result = await submitTransactionSafely({ submit, transactionHash: HASH });

    expect(result.status).toBe("failed");
    expect(result.failure).toMatchObject({
      kind: "retryable_network",
      retryEligibility: "retry_eligible",
    });
  });

  it("marks Horizon rejections as non-retryable failures", async () => {
    const submit = vi.fn().mockRejectedValue(rejectedError());
    const result = await submitTransactionSafely({ submit, transactionHash: HASH });

    expect(result.status).toBe("failed");
    expect(result.failure).toMatchObject({
      kind: "rejected",
      retryEligibility: "retry_blocked_non_retryable",
    });
    expect(result.errorMessage).toContain("rejected");
  });
});

describe("recoverSubmissionOutcome", () => {
  it("polls until the transaction record appears", async () => {
    const getTransaction = vi.fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(record());

    const result = await recoverSubmissionOutcome({
      transactionHash: HASH,
      getTransaction,
      pollAttempts: 3,
      pollDelayMs: 0,
    });

    expect(getTransaction).toHaveBeenCalledTimes(2);
    expect(result.status).toBe("confirmed");
    expect(result.recoveryUsed).toBe(true);
  });

  it("reports unknown outcome when the record never appears", async () => {
    const getTransaction = vi.fn().mockResolvedValue(null);
    const result = await recoverSubmissionOutcome({
      transactionHash: HASH,
      getTransaction,
      pollAttempts: 2,
      pollDelayMs: 0,
    });

    expect(result.status).toBe("unknown_outcome");
    expect(result.verified).toBe(false);
    expect(result.failure?.requiresOutcomeVerification).toBe(true);
  });

  it("survives verification query failures", async () => {
    const getTransaction = vi.fn().mockRejectedValue(new Error("horizon down"));
    const result = await recoverSubmissionOutcome({
      transactionHash: HASH,
      getTransaction,
      pollAttempts: 1,
    });

    expect(result.status).toBe("unknown_outcome");
  });
});
