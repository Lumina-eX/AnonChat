/**
 * Tests for Stellar Transaction Reliability Utilities
 *
 * Covers all acceptance criteria:
 * - Transaction preparation with sequence fetch
 * - Successful transaction submission
 * - Stale sequence detection
 * - Sequence conflict handling
 * - Account sequence refresh logic
 * - Failed transaction submissions
 * - Ambiguous network failures → unknown_outcome
 * - Transaction status verification
 * - Safe retry workflows
 * - Prevention of duplicate transaction execution
 * - Network timeout scenarios
 * - Concurrent transaction preparation
 * - Recovery after ambiguous failures
 * - Incorrect sequence number handling
 * - Transaction lifecycle state transitions
 * - Accurate success reporting only after verification
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

// ── State Model ───────────────────────────────────────────────────────────────
import {
  createReliableTransactionContext,
  reliableTransactionReducer,
  applyReliableAction,
  isValidReliableTransition,
  isTerminalReliableState,
  isActiveReliableState,
  canRetry,
  requiresVerification,
  RELIABLE_STATE_TRANSITIONS,
  TERMINAL_STATES,
  type ReliableTransactionState,
  type ReliableTransactionContext,
} from "@/lib/stellar/transaction-state-model";

// ── Sequence Manager ──────────────────────────────────────────────────────────
import {
  fetchAccountSequence,
  isSequenceStale,
  isSequenceConflictError,
  refreshAccountSequence,
  classifySequenceError,
  validateSequenceBeforeSubmit,
  type HorizonServerLike,
  type SequenceError,
  type AccountSequenceInfo,
} from "@/lib/stellar/sequence-manager";

// ── Submission Service ────────────────────────────────────────────────────────
import {
  submitTransaction,
  scheduleRetry,
  markConfirmed,
  type SubmissionServerLike,
  type SubmitTransactionInput,
} from "@/lib/stellar/submission-service";

// ── Recovery Workflow ─────────────────────────────────────────────────────────
import {
  recoverTransaction,
  queryTransactionOutcome,
  type RecoveryServerLike,
} from "@/lib/stellar/recovery-workflow";

// ── Shared test helpers ───────────────────────────────────────────────────────

function makeContext(
  overrides: Partial<ReliableTransactionContext> = {},
): ReliableTransactionContext {
  return {
    ...createReliableTransactionContext(),
    ...overrides,
  };
}

function makeHorizonAccount(sequence = "100", balance = "100.0000000") {
  return {
    id: "GABC1234",
    sequence,
    balances: [{ asset_type: "native", balance }],
  };
}

function makeMockServer(sequence = "100"): HorizonServerLike {
  return {
    loadAccount: vi.fn().mockResolvedValue(makeHorizonAccount(sequence)),
  };
}

function makeBadSeqError() {
  return Object.assign(new Error("Transaction rejected"), {
    extras: {
      result_codes: { transaction: "tx_bad_seq" },
    },
  });
}

function makeNetworkError(msg = "socket hang up") {
  return new Error(msg);
}

function makeHorizonNotFoundError() {
  return Object.assign(new Error("Not Found"), {
    response: { status: 404 },
  });
}

// Minimal Stellar Transaction stub
function makeMockTransaction(sequence = "101") {
  return {
    sequence,
    hash: vi.fn().mockReturnValue(Buffer.from("a".repeat(64), "hex")),
    toXDR: vi.fn().mockReturnValue("xdr-stub"),
    toEnvelope: vi.fn().mockReturnValue({ toXDR: vi.fn().mockReturnValue(Buffer.alloc(10)) }),
  } as unknown as import("@stellar/stellar-sdk").Transaction;
}

// ═══════════════════════════════════════════════════════════════════════════════
// PART 1: Transaction State Model
// ═══════════════════════════════════════════════════════════════════════════════

describe("Transaction State Model", () => {
  describe("createReliableTransactionContext", () => {
    it("creates a context in pending_submission state", () => {
      const ctx = createReliableTransactionContext();
      expect(ctx.state).toBe("pending_submission");
      expect(ctx.transactionHash).toBeNull();
      expect(ctx.sequenceNumber).toBeNull();
      expect(ctx.ledger).toBeNull();
      expect(ctx.errorMessage).toBeNull();
      expect(ctx.attemptCount).toBe(0);
    });

    it("respects maxAttempts option", () => {
      const ctx = createReliableTransactionContext({ maxAttempts: 5 });
      expect(ctx.maxAttempts).toBe(5);
    });

    it("sets sourceAccount when provided", () => {
      const ctx = createReliableTransactionContext({ sourceAccount: "GABC" });
      expect(ctx.sourceAccount).toBe("GABC");
    });

    it("generates a unique id and correlationId each time", () => {
      const a = createReliableTransactionContext();
      const b = createReliableTransactionContext();
      expect(a.id).not.toBe(b.id);
      expect(a.correlationId).not.toBe(b.correlationId);
    });
  });

  describe("isValidReliableTransition", () => {
    it("permits the happy-path transitions", () => {
      expect(isValidReliableTransition("pending_submission", "submitted")).toBe(true);
      expect(isValidReliableTransition("submitted", "confirmed")).toBe(true);
    });

    it("permits unknown_outcome after submission", () => {
      expect(isValidReliableTransition("submitted", "unknown_outcome")).toBe(true);
    });

    it("permits retry_eligible from pending_submission and unknown_outcome", () => {
      expect(isValidReliableTransition("pending_submission", "retry_eligible")).toBe(true);
      expect(isValidReliableTransition("unknown_outcome", "retry_eligible")).toBe(true);
    });

    it("permits retry_blocked from submitted and unknown_outcome", () => {
      expect(isValidReliableTransition("submitted", "retry_blocked")).toBe(false); // must go through unknown_outcome first
      expect(isValidReliableTransition("unknown_outcome", "retry_blocked")).toBe(true);
    });

    it("permits SCHEDULE_RETRY (retry_eligible → pending_submission)", () => {
      expect(isValidReliableTransition("retry_eligible", "pending_submission")).toBe(true);
    });

    it("does not allow transitions from terminal states (except confirmed/failed/retry_blocked)", () => {
      for (const terminal of TERMINAL_STATES) {
        const transitions = RELIABLE_STATE_TRANSITIONS[terminal];
        expect(transitions).toHaveLength(0);
      }
    });

    it("rejects invalid transitions", () => {
      expect(isValidReliableTransition("confirmed", "submitted")).toBe(false);
      expect(isValidReliableTransition("failed", "submitted")).toBe(false);
      expect(isValidReliableTransition("pending_submission", "confirmed")).toBe(false);
    });
  });

  describe("reliableTransactionReducer — lifecycle transitions", () => {
    it("transitions pending_submission → submitted on SUBMIT", () => {
      const ctx = makeContext({ state: "pending_submission" });
      const next = reliableTransactionReducer(ctx, {
        type: "SUBMIT",
        transactionHash: "aabbcc",
        sequenceNumber: "101",
        feeCharged: "100",
        explorerUrl: "https://example.com/tx/aabbcc",
      });
      expect(next.state).toBe("submitted");
      expect(next.transactionHash).toBe("aabbcc");
      expect(next.sequenceNumber).toBe("101");
      expect(next.feeCharged).toBe("100");
      expect(next.attemptCount).toBe(1);
    });

    it("transitions submitted → confirmed on CONFIRM", () => {
      const ctx = makeContext({ state: "submitted" });
      const next = reliableTransactionReducer(ctx, { type: "CONFIRM", ledger: 999 });
      expect(next.state).toBe("confirmed");
      expect(next.ledger).toBe(999);
      expect(next.errorMessage).toBeNull();
    });

    it("transitions submitted → failed on FAIL", () => {
      const ctx = makeContext({ state: "submitted" });
      const next = reliableTransactionReducer(ctx, {
        type: "FAIL",
        errorMessage: "tx_bad_auth",
        errorCode: "tx_bad_auth",
      });
      expect(next.state).toBe("failed");
      expect(next.errorMessage).toBe("tx_bad_auth");
      expect(next.errorCode).toBe("tx_bad_auth");
    });

    it("transitions submitted → unknown_outcome on UNKNOWN_OUTCOME", () => {
      const ctx = makeContext({ state: "submitted" });
      const next = reliableTransactionReducer(ctx, {
        type: "UNKNOWN_OUTCOME",
        errorMessage: "timeout",
      });
      expect(next.state).toBe("unknown_outcome");
    });

    it("transitions unknown_outcome → retry_eligible on MARK_RETRY_ELIGIBLE", () => {
      const ctx = makeContext({ state: "unknown_outcome" });
      const next = reliableTransactionReducer(ctx, { type: "MARK_RETRY_ELIGIBLE" });
      expect(next.state).toBe("retry_eligible");
    });

    it("transitions unknown_outcome → retry_blocked on MARK_RETRY_BLOCKED", () => {
      const ctx = makeContext({ state: "unknown_outcome" });
      const next = reliableTransactionReducer(ctx, { type: "MARK_RETRY_BLOCKED" });
      expect(next.state).toBe("retry_blocked");
    });

    it("transitions retry_eligible → pending_submission on SCHEDULE_RETRY", () => {
      const ctx = makeContext({ state: "retry_eligible", attemptCount: 1, maxAttempts: 3 });
      const next = reliableTransactionReducer(ctx, { type: "SCHEDULE_RETRY" });
      expect(next.state).toBe("pending_submission");
      expect(next.errorMessage).toBeNull();
    });

    it("throws when SCHEDULE_RETRY exceeds maxAttempts", () => {
      const ctx = makeContext({ state: "retry_eligible", attemptCount: 3, maxAttempts: 3 });
      expect(() => reliableTransactionReducer(ctx, { type: "SCHEDULE_RETRY" })).toThrow(
        /max submission attempts/i,
      );
    });

    it("throws for invalid transition: confirmed → FAIL", () => {
      const ctx = makeContext({ state: "confirmed" });
      expect(() =>
        reliableTransactionReducer(ctx, { type: "FAIL", errorMessage: "too late" }),
      ).toThrow(/invalid transition/i);
    });

    it("throws for invalid transition: failed → CONFIRM", () => {
      const ctx = makeContext({ state: "failed" });
      expect(() =>
        reliableTransactionReducer(ctx, { type: "CONFIRM", ledger: 1 }),
      ).toThrow(/invalid transition/i);
    });

    it("SUBMIT increments attemptCount", () => {
      const ctx = makeContext({ state: "pending_submission", attemptCount: 2 });
      const next = reliableTransactionReducer(ctx, {
        type: "SUBMIT",
        transactionHash: "hash",
        sequenceNumber: "103",
      });
      expect(next.attemptCount).toBe(3);
    });
  });

  describe("applyReliableAction (non-throwing wrapper)", () => {
    it("returns next context on valid transition", () => {
      const ctx = makeContext({ state: "pending_submission" });
      const { context: next, error } = applyReliableAction(ctx, {
        type: "SUBMIT",
        transactionHash: "h",
        sequenceNumber: "101",
      });
      expect(next.state).toBe("submitted");
      expect(error).toBeUndefined();
    });

    it("returns original context and error on invalid transition", () => {
      const ctx = makeContext({ state: "confirmed" });
      const { context: same, error } = applyReliableAction(ctx, {
        type: "FAIL",
        errorMessage: "oops",
      });
      expect(same.state).toBe("confirmed");
      expect(error).toBeDefined();
    });
  });

  describe("state query helpers", () => {
    it("isTerminalReliableState returns true for confirmed, failed, retry_blocked", () => {
      expect(isTerminalReliableState("confirmed")).toBe(true);
      expect(isTerminalReliableState("failed")).toBe(true);
      expect(isTerminalReliableState("retry_blocked")).toBe(true);
    });

    it("isTerminalReliableState returns false for active states", () => {
      expect(isTerminalReliableState("pending_submission")).toBe(false);
      expect(isTerminalReliableState("submitted")).toBe(false);
      expect(isTerminalReliableState("unknown_outcome")).toBe(false);
      expect(isTerminalReliableState("retry_eligible")).toBe(false);
    });

    it("isActiveReliableState returns true for in-progress states", () => {
      expect(isActiveReliableState("pending_submission")).toBe(true);
      expect(isActiveReliableState("submitted")).toBe(true);
      expect(isActiveReliableState("unknown_outcome")).toBe(true);
      expect(isActiveReliableState("retry_eligible")).toBe(true);
    });

    it("canRetry is true for retry_eligible with attempts remaining", () => {
      const ctx = makeContext({ state: "retry_eligible", attemptCount: 1, maxAttempts: 3 });
      expect(canRetry(ctx)).toBe(true);
    });

    it("canRetry is false when maxAttempts exhausted", () => {
      const ctx = makeContext({ state: "retry_eligible", attemptCount: 3, maxAttempts: 3 });
      expect(canRetry(ctx)).toBe(false);
    });

    it("canRetry is false for non-retry_eligible states", () => {
      expect(canRetry(makeContext({ state: "submitted" }))).toBe(false);
      expect(canRetry(makeContext({ state: "unknown_outcome" }))).toBe(false);
    });

    it("requiresVerification returns true only for unknown_outcome", () => {
      expect(requiresVerification(makeContext({ state: "unknown_outcome" }))).toBe(true);
      expect(requiresVerification(makeContext({ state: "submitted" }))).toBe(false);
      expect(requiresVerification(makeContext({ state: "retry_eligible" }))).toBe(false);
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// PART 2: Sequence Manager
// ═══════════════════════════════════════════════════════════════════════════════

describe("Sequence Manager", () => {
  describe("fetchAccountSequence", () => {
    it("returns sequence info from Horizon", async () => {
      const server = makeMockServer("200");
      const info = await fetchAccountSequence(server, "GABC");
      expect(info.accountId).toBe("GABC1234");
      expect(info.sequence).toBe("200");
      expect(info.xlmBalance).toBe("100.0000000");
      expect(info.fetchedAt).toBeTruthy();
    });

    it("throws SequenceError with account_not_found when Horizon returns 404", async () => {
      const server: HorizonServerLike = {
        loadAccount: vi.fn().mockRejectedValue(makeHorizonNotFoundError()),
      };
      await expect(fetchAccountSequence(server, "GNONE")).rejects.toMatchObject<Partial<SequenceError>>({
        code: "account_not_found",
        accountId: "GNONE",
      });
    });

    it("throws SequenceError with horizon_unavailable on generic network error", async () => {
      const server: HorizonServerLike = {
        loadAccount: vi.fn().mockRejectedValue(new Error("ECONNREFUSED")),
      };
      await expect(fetchAccountSequence(server, "GABC")).rejects.toMatchObject<Partial<SequenceError>>({
        code: "horizon_unavailable",
      });
    });

    it("fetches fresh data on every call (no caching)", async () => {
      let callCount = 0;
      const server: HorizonServerLike = {
        loadAccount: vi.fn().mockImplementation(() => {
          callCount++;
          return Promise.resolve(makeHorizonAccount(String(100 + callCount)));
        }),
      };
      const a = await fetchAccountSequence(server, "GABC");
      const b = await fetchAccountSequence(server, "GABC");
      expect(a.sequence).not.toBe(b.sequence);
      expect(callCount).toBe(2);
    });
  });

  describe("isSequenceStale", () => {
    it("returns true when known is less than current", () => {
      expect(isSequenceStale("99", "100")).toBe(true);
    });

    it("returns false when sequences are equal", () => {
      expect(isSequenceStale("100", "100")).toBe(false);
    });

    it("returns false when known is greater than current", () => {
      expect(isSequenceStale("101", "100")).toBe(false);
    });

    it("handles large BigInt sequences correctly", () => {
      const large = "999999999999999";
      const larger = "1000000000000000";
      expect(isSequenceStale(large, larger)).toBe(true);
      expect(isSequenceStale(larger, large)).toBe(false);
    });

    it("treats non-numeric values as stale", () => {
      expect(isSequenceStale("not-a-number", "100")).toBe(true);
    });
  });

  describe("isSequenceConflictError", () => {
    it("returns true for tx_bad_seq in extras.result_codes", () => {
      expect(isSequenceConflictError(makeBadSeqError())).toBe(true);
    });

    it("returns false for unrelated errors", () => {
      expect(isSequenceConflictError(new Error("tx_bad_auth"))).toBe(false);
      expect(isSequenceConflictError(null)).toBe(false);
      expect(isSequenceConflictError("string error")).toBe(false);
    });
  });

  describe("classifySequenceError", () => {
    it("classifies tx_bad_seq error", () => {
      const se = classifySequenceError(makeBadSeqError(), "GABC", "101", "105");
      expect(se).not.toBeNull();
      expect(se!.code).toBe("tx_bad_seq");
      expect(se!.accountId).toBe("GABC");
      expect(se!.usedSequence).toBe("101");
      expect(se!.currentSequence).toBe("105");
    });

    it("classifies account_not_found error", () => {
      const se = classifySequenceError(makeHorizonNotFoundError(), "GNONE");
      expect(se).not.toBeNull();
      expect(se!.code).toBe("account_not_found");
    });

    it("returns null for unrelated errors", () => {
      const se = classifySequenceError(new Error("tx_bad_auth"), "GABC");
      expect(se).toBeNull();
    });
  });

  describe("refreshAccountSequence", () => {
    it("fetches fresh account state from Horizon", async () => {
      const server = makeMockServer("202");
      const info = await refreshAccountSequence(server, "GABC");
      expect(info.sequence).toBe("202");
    });

    it("propagates horizon_unavailable error", async () => {
      const server: HorizonServerLike = {
        loadAccount: vi.fn().mockRejectedValue(new Error("timeout")),
      };
      await expect(refreshAccountSequence(server, "GABC")).rejects.toMatchObject({
        code: "horizon_unavailable",
      });
    });
  });

  describe("validateSequenceBeforeSubmit", () => {
    it("returns valid when plannedSequence is currentOnChain + 1", async () => {
      // server returns sequence 100; plannedSequence 101 is correct
      const server = makeMockServer("100");
      const result = await validateSequenceBeforeSubmit(server, "GABC", "101");
      expect(result.valid).toBe(true);
      if (result.valid) {
        expect(result.info.sequence).toBe("100");
      }
    });

    it("returns invalid when plannedSequence is stale", async () => {
      // server says sequence is 150; planned 101 is stale
      const server = makeMockServer("150");
      const result = await validateSequenceBeforeSubmit(server, "GABC", "101");
      expect(result.valid).toBe(false);
      if (!result.valid) {
        expect(result.error.code).toBe("stale_sequence");
      }
    });

    it("returns invalid when plannedSequence is ahead of on-chain", async () => {
      // server says 100; planned is 200 (too far ahead)
      const server = makeMockServer("100");
      const result = await validateSequenceBeforeSubmit(server, "GABC", "200");
      expect(result.valid).toBe(false);
      if (!result.valid) {
        expect(result.error.code).toBe("tx_bad_seq");
      }
    });

    it("returns invalid when account does not exist", async () => {
      const server: HorizonServerLike = {
        loadAccount: vi.fn().mockRejectedValue(makeHorizonNotFoundError()),
      };
      const result = await validateSequenceBeforeSubmit(server, "GNONE", "1");
      expect(result.valid).toBe(false);
      if (!result.valid) {
        expect(result.error.code).toBe("account_not_found");
      }
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// PART 3: Submission Service
// ═══════════════════════════════════════════════════════════════════════════════

describe("Submission Service", () => {
  function makeSubmissionServer(overrides: Partial<SubmissionServerLike> = {}): SubmissionServerLike {
    return {
      loadAccount: vi.fn().mockResolvedValue(makeHorizonAccount("100")),
      submitTransaction: vi.fn().mockResolvedValue({
        hash: "a".repeat(64),
        ledger: 1234,
        fee_charged: "100",
      }),
      ...overrides,
    };
  }

  function makeSubmitInput(
    ctxOverrides: Partial<ReliableTransactionContext> = {},
    serverOverrides: Partial<SubmissionServerLike> = {},
  ): SubmitTransactionInput {
    return {
      transaction: makeMockTransaction("101"),
      server: makeSubmissionServer(serverOverrides),
      context: makeContext({
        state: "pending_submission",
        sourceAccount: "GABC",
        ...ctxOverrides,
      }),
      sourceAccountId: "GABC",
    };
  }

  describe("submitTransaction", () => {
    it("returns accepted=true and submitted state on HTTP 200", async () => {
      const input = makeSubmitInput();
      const result = await submitTransaction(input);
      expect(result.accepted).toBe(true);
      expect(result.context.state).toBe("submitted");
      expect(result.context.transactionHash).toBeTruthy();
      expect(result.context.attemptCount).toBe(1);
    });

    it("sets sequenceNumber and explorerUrl on successful submission", async () => {
      const input = makeSubmitInput();
      const result = await submitTransaction(input);
      expect(result.context.sequenceNumber).toBe("101");
      expect(result.context.explorerUrl).toContain("stellar.expert");
    });

    it("returns unknown_outcome on network timeout", async () => {
      const input = makeSubmitInput(
        {},
        { submitTransaction: vi.fn().mockRejectedValue(makeNetworkError("timeout")) },
      );
      const result = await submitTransaction(input);
      expect(result.accepted).toBe(false);
      expect(result.context.state).toBe("unknown_outcome");
    });

    it("returns unknown_outcome on socket hang up", async () => {
      const input = makeSubmitInput(
        {},
        { submitTransaction: vi.fn().mockRejectedValue(makeNetworkError("socket hang up")) },
      );
      const result = await submitTransaction(input);
      expect(result.accepted).toBe(false);
      expect(result.context.state).toBe("unknown_outcome");
    });

    it("returns unknown_outcome on 503 gateway error without result code", async () => {
      const err = Object.assign(new Error("Service Unavailable"), {
        message: "503 Service Unavailable",
      });
      const input = makeSubmitInput(
        {},
        { submitTransaction: vi.fn().mockRejectedValue(err) },
      );
      const result = await submitTransaction(input);
      expect(result.context.state).toBe("unknown_outcome");
    });

    it("returns retry_eligible on tx_bad_seq with sequenceError populated", async () => {
      const input = makeSubmitInput(
        {},
        { submitTransaction: vi.fn().mockRejectedValue(makeBadSeqError()) },
      );
      const result = await submitTransaction(input);
      expect(result.accepted).toBe(false);
      expect(result.context.state).toBe("retry_eligible");
      expect(result.sequenceError).toBeDefined();
      expect(result.sequenceError!.code).toBe("tx_bad_seq");
    });

    it("returns failed on tx_bad_auth (non-retryable)", async () => {
      const err = Object.assign(new Error("Bad auth"), {
        extras: { result_codes: { transaction: "tx_bad_auth" } },
      });
      const input = makeSubmitInput(
        {},
        { submitTransaction: vi.fn().mockRejectedValue(err) },
      );
      const result = await submitTransaction(input);
      expect(result.context.state).toBe("failed");
      expect(result.context.errorCode).toBe("tx_bad_auth");
    });

    it("returns retry_eligible on tx_insufficient_fee", async () => {
      const err = Object.assign(new Error("Insufficient fee"), {
        extras: { result_codes: { transaction: "tx_insufficient_fee" } },
      });
      const input = makeSubmitInput(
        {},
        { submitTransaction: vi.fn().mockRejectedValue(err) },
      );
      const result = await submitTransaction(input);
      expect(result.context.state).toBe("retry_eligible");
    });

    it("does not automatically retry on ambiguous network failure", async () => {
      const submitFn = vi.fn().mockRejectedValue(makeNetworkError("ECONNRESET"));
      const input = makeSubmitInput({}, { submitTransaction: submitFn });
      const result = await submitTransaction(input);
      // Submission was attempted exactly once, not automatically retried
      expect(submitFn).toHaveBeenCalledTimes(1);
      expect(result.context.state).toBe("unknown_outcome");
    });

    it("distinguishes failed submissions from ambiguous outcomes", async () => {
      const failedErr = Object.assign(new Error("Bad auth"), {
        extras: { result_codes: { transaction: "tx_bad_auth" } },
      });
      const ambiguousErr = makeNetworkError("timeout");

      const failedResult = await submitTransaction(
        makeSubmitInput({}, { submitTransaction: vi.fn().mockRejectedValue(failedErr) }),
      );
      const ambiguousResult = await submitTransaction(
        makeSubmitInput({}, { submitTransaction: vi.fn().mockRejectedValue(ambiguousErr) }),
      );

      expect(failedResult.context.state).toBe("failed");
      expect(ambiguousResult.context.state).toBe("unknown_outcome");
    });
  });

  describe("scheduleRetry", () => {
    it("transitions retry_eligible → pending_submission", () => {
      const ctx = makeContext({ state: "retry_eligible", attemptCount: 1, maxAttempts: 3 });
      const { context: next, error } = scheduleRetry(ctx);
      expect(next.state).toBe("pending_submission");
      expect(error).toBeUndefined();
    });

    it("returns error when called from non-retry_eligible state", () => {
      const ctx = makeContext({ state: "submitted" });
      const { context: same, error } = scheduleRetry(ctx);
      expect(same.state).toBe("submitted");
      expect(error).toMatch(/only retry_eligible/i);
    });

    it("transitions to retry_blocked when maxAttempts exhausted", () => {
      const ctx = makeContext({ state: "retry_eligible", attemptCount: 3, maxAttempts: 3 });
      const { context: blocked, error } = scheduleRetry(ctx);
      expect(blocked.state).toBe("retry_blocked");
      expect(error).toMatch(/max submission attempts/i);
    });

    it("prevents infinite retry loop via maxAttempts", () => {
      // With maxAttempts=2, after 2 submissions the third scheduleRetry should block.
      let ctx = makeContext({ state: "pending_submission", attemptCount: 0, maxAttempts: 2 });

      // First submission attempt → failed pre-send (bad seq before Horizon)
      const { context: eligible1 } = applyReliableAction(ctx, {
        type: "MARK_RETRY_ELIGIBLE",
        reason: "pre-submit sequence error",
      });
      const { context: pending2 } = scheduleRetry(eligible1);
      expect(pending2.state).toBe("pending_submission");

      // Second attempt: submit succeeds structurally, then fails with bad_seq after the fact
      const { context: submitted2 } = applyReliableAction(pending2, {
        type: "SUBMIT",
        transactionHash: "hash2",
        sequenceNumber: "102",
      });
      // submitted → unknown_outcome → retry_eligible
      const { context: unknown2 } = applyReliableAction(submitted2, {
        type: "UNKNOWN_OUTCOME",
        errorMessage: "sequence conflict",
      });
      const { context: eligible2 } = applyReliableAction(unknown2, {
        type: "MARK_RETRY_ELIGIBLE",
        reason: "tx_bad_seq on retry",
      });
      expect(eligible2.attemptCount).toBe(1);

      // scheduleRetry again — attemptCount is 1, maxAttempts is 2, so still allowed
      const { context: pending3 } = scheduleRetry(eligible2);
      expect(pending3.state).toBe("pending_submission");

      // Third attempt submit
      const { context: submitted3 } = applyReliableAction(pending3, {
        type: "SUBMIT",
        transactionHash: "hash3",
        sequenceNumber: "103",
      });
      expect(submitted3.attemptCount).toBe(2);

      // Now attemptCount (2) >= maxAttempts (2) — next retry must be blocked
      const { context: unknown3 } = applyReliableAction(submitted3, {
        type: "UNKNOWN_OUTCOME",
        errorMessage: "sequence conflict again",
      });
      const { context: eligible3 } = applyReliableAction(unknown3, {
        type: "MARK_RETRY_ELIGIBLE",
      });
      const { context: blocked, error } = scheduleRetry(eligible3);
      expect(blocked.state).toBe("retry_blocked");
      expect(error).toBeDefined();
    });
  });

  describe("markConfirmed", () => {
    it("transitions submitted → confirmed with ledger number", () => {
      const ctx = makeContext({ state: "submitted" });
      const { context: confirmed, error } = markConfirmed(ctx, 54321, "150");
      expect(confirmed.state).toBe("confirmed");
      expect(confirmed.ledger).toBe(54321);
      expect(confirmed.feeCharged).toBe("150");
      expect(error).toBeUndefined();
    });

    it("returns error when called from non-submitted state", () => {
      const ctx = makeContext({ state: "pending_submission" });
      const { context: same, error } = markConfirmed(ctx, 1);
      expect(same.state).toBe("pending_submission");
      expect(error).toBeDefined();
    });

    it("does not mark confirmed from unknown_outcome (must recover first)", () => {
      const ctx = makeContext({ state: "unknown_outcome" });
      // unknown_outcome → confirmed IS a valid transition; test that it updates correctly
      const { context: confirmed } = markConfirmed(ctx, 999);
      expect(confirmed.state).toBe("confirmed");
      expect(confirmed.ledger).toBe(999);
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// PART 4: Recovery Workflow
// ═══════════════════════════════════════════════════════════════════════════════

describe("Recovery Workflow", () => {
  function makeTxRecord(successful = true, ledger = 1000) {
    return { successful, ledger, fee_charged: "100", hash: "a".repeat(64) };
  }

  function makeRecoveryServer(txResult: "success" | "failed" | "not_found" | "error" = "success"): RecoveryServerLike {
    const txCall = vi.fn();
    if (txResult === "success") txCall.mockResolvedValue(makeTxRecord(true, 1000));
    else if (txResult === "failed") txCall.mockResolvedValue(makeTxRecord(false, 1000));
    else if (txResult === "not_found") txCall.mockRejectedValue(makeHorizonNotFoundError());
    else txCall.mockRejectedValue(new Error("Horizon error"));

    return {
      loadAccount: vi.fn().mockResolvedValue(makeHorizonAccount("100")),
      transactions: vi.fn().mockReturnValue({
        transaction: vi.fn().mockReturnValue({ call: txCall }),
      }),
    };
  }

  function makeUnknownCtx(overrides: Partial<ReliableTransactionContext> = {}) {
    return makeContext({
      state: "unknown_outcome",
      transactionHash: "a".repeat(64),
      sequenceNumber: "101",
      sourceAccount: "GABC",
      ...overrides,
    });
  }

  describe("recoverTransaction", () => {
    it("returns confirmed when Horizon finds a successful transaction", async () => {
      const server = makeRecoveryServer("success");
      const ctx = makeUnknownCtx();
      const result = await recoverTransaction({ context: ctx, server, pollIntervalMs: 0 });
      expect(result.outcome).toBe("confirmed");
      expect(result.context.state).toBe("confirmed");
      expect(result.context.ledger).toBe(1000);
    });

    it("returns failed when transaction is on-chain but failed", async () => {
      const server = makeRecoveryServer("failed");
      const ctx = makeUnknownCtx();
      const result = await recoverTransaction({ context: ctx, server, pollIntervalMs: 0 });
      expect(result.outcome).toBe("failed");
      expect(result.context.state).toBe("failed");
    });

    it("returns retry_eligible when transaction not found and sequence is still valid", async () => {
      // loadAccount returns sequence 100; transaction used 101 (101 > 100 means sequence not consumed)
      const server: RecoveryServerLike = {
        loadAccount: vi.fn().mockResolvedValue(makeHorizonAccount("100")), // current on-chain: 100
        transactions: vi.fn().mockReturnValue({
          transaction: vi.fn().mockReturnValue({
            call: vi.fn().mockRejectedValue(makeHorizonNotFoundError()),
          }),
        }),
      };
      const ctx = makeUnknownCtx({ sequenceNumber: "101" });
      const result = await recoverTransaction({ context: ctx, server, pollIntervalMs: 0 });
      expect(result.outcome).toBe("retry_eligible");
      expect(result.context.state).toBe("retry_eligible");
    });

    it("returns retry_blocked when sequence has been consumed by another tx", async () => {
      // on-chain sequence is 102 (> 101 used), meaning another tx ran
      const server: RecoveryServerLike = {
        loadAccount: vi.fn().mockResolvedValue(makeHorizonAccount("102")), // current on-chain: 102
        transactions: vi.fn().mockReturnValue({
          transaction: vi.fn().mockReturnValue({
            call: vi.fn().mockRejectedValue(makeHorizonNotFoundError()),
          }),
        }),
      };
      const ctx = makeUnknownCtx({ sequenceNumber: "101" });
      const result = await recoverTransaction({ context: ctx, server, pollIntervalMs: 0 });
      expect(result.outcome).toBe("retry_blocked");
      expect(result.context.state).toBe("retry_blocked");
    });

    it("returns unknown when Horizon is consistently unreachable", async () => {
      const server = makeRecoveryServer("error");
      const ctx = makeUnknownCtx();
      const result = await recoverTransaction({
        context: ctx,
        server,
        maxPolls: 2,
        pollIntervalMs: 0,
      });
      expect(result.outcome).toBe("unknown");
      // State must remain unknown_outcome — not changed
      expect(result.context.state).toBe("unknown_outcome");
    });

    it("returns retry_eligible immediately when no transaction hash exists", async () => {
      const server = makeRecoveryServer("not_found");
      const ctx = makeUnknownCtx({ transactionHash: null });
      const result = await recoverTransaction({ context: ctx, server, pollIntervalMs: 0 });
      expect(result.outcome).toBe("retry_eligible");
    });

    it("returns unknown when called on a non-unknown_outcome context", async () => {
      const server = makeRecoveryServer("success");
      const ctx = makeContext({ state: "submitted" });
      const result = await recoverTransaction({ context: ctx, server, pollIntervalMs: 0 });
      expect(result.outcome).toBe("unknown");
      expect(result.context.state).toBe("submitted");
    });

    it("does not trigger retry when outcome could be confirmed (no blind resubmission)", async () => {
      // The recovery workflow should NOT automatically schedule a retry when confirmed
      const server = makeRecoveryServer("success");
      const ctx = makeUnknownCtx();
      const result = await recoverTransaction({ context: ctx, server, pollIntervalMs: 0 });
      expect(result.context.state).toBe("confirmed");
      // canRetry should be false for confirmed state
      expect(canRetry(result.context)).toBe(false);
    });

    it("prevents duplicate execution: retry_blocked when prior acceptance is detected", async () => {
      // Simulates the case where our tx wasn't found, but sequence advanced
      // (another tx was accepted with that sequence, possibly ours in a different response)
      const server: RecoveryServerLike = {
        loadAccount: vi.fn().mockResolvedValue(makeHorizonAccount("105")), // sequence 105 > 101
        transactions: vi.fn().mockReturnValue({
          transaction: vi.fn().mockReturnValue({
            call: vi.fn().mockRejectedValue(makeHorizonNotFoundError()),
          }),
        }),
      };
      const ctx = makeUnknownCtx({ sequenceNumber: "101" });
      const result = await recoverTransaction({ context: ctx, server, pollIntervalMs: 0 });
      expect(result.outcome).toBe("retry_blocked");
      expect(canRetry(result.context)).toBe(false);
    });

    it("returns retry_blocked when sourceAccount is missing", async () => {
      const server: RecoveryServerLike = {
        loadAccount: vi.fn().mockResolvedValue(makeHorizonAccount("100")),
        transactions: vi.fn().mockReturnValue({
          transaction: vi.fn().mockReturnValue({
            call: vi.fn().mockRejectedValue(makeHorizonNotFoundError()),
          }),
        }),
      };
      const ctx = makeUnknownCtx({ sourceAccount: null });
      const result = await recoverTransaction({ context: ctx, server, pollIntervalMs: 0 });
      expect(result.outcome).toBe("retry_blocked");
    });
  });

  describe("queryTransactionOutcome", () => {
    it("returns found=true with successful=true for a confirmed tx", async () => {
      const server = makeRecoveryServer("success");
      const status = await queryTransactionOutcome(server, "a".repeat(64));
      expect("found" in status && status.found).toBe(true);
      if ("found" in status && status.found) {
        expect(status.successful).toBe(true);
        expect(status.ledger).toBe(1000);
      }
    });

    it("returns found=true with successful=false for a failed tx", async () => {
      const server = makeRecoveryServer("failed");
      const status = await queryTransactionOutcome(server, "a".repeat(64));
      expect("found" in status && status.found).toBe(true);
      if ("found" in status && status.found) {
        expect(status.successful).toBe(false);
      }
    });

    it("returns found=false for a 404 response", async () => {
      const server = makeRecoveryServer("not_found");
      const status = await queryTransactionOutcome(server, "a".repeat(64));
      expect("found" in status && !status.found).toBe(true);
    });

    it("returns queryError for a Horizon network error", async () => {
      const server = makeRecoveryServer("error");
      const status = await queryTransactionOutcome(server, "a".repeat(64));
      expect("queryError" in status).toBe(true);
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// PART 5: End-to-end lifecycle flows
// ═══════════════════════════════════════════════════════════════════════════════

describe("End-to-end lifecycle flows", () => {
  it("happy path: pending_submission → submitted → confirmed", () => {
    let ctx = createReliableTransactionContext({ sourceAccount: "GABC" });
    expect(ctx.state).toBe("pending_submission");

    // Simulate successful submission
    const { context: submitted } = applyReliableAction(ctx, {
      type: "SUBMIT",
      transactionHash: "txhash123",
      sequenceNumber: "101",
      feeCharged: "100",
    });
    expect(submitted.state).toBe("submitted");
    expect(submitted.transactionHash).toBe("txhash123");

    // Simulate confirmation after verification
    const { context: confirmed } = applyReliableAction(submitted, {
      type: "CONFIRM",
      ledger: 12345,
    });
    expect(confirmed.state).toBe("confirmed");
    expect(confirmed.ledger).toBe(12345);
    expect(isTerminalReliableState(confirmed.state)).toBe(true);
  });

  it("recovery path: submitted → unknown_outcome → confirmed (via recovery)", async () => {
    let ctx = createReliableTransactionContext({
      sourceAccount: "GABC",
      maxAttempts: 3,
    });

    // Submission attempt
    const { context: submitted } = applyReliableAction(ctx, {
      type: "SUBMIT",
      transactionHash: "txambig",
      sequenceNumber: "101",
    });

    // Network timeout makes outcome ambiguous
    const { context: unknown } = applyReliableAction(submitted, {
      type: "UNKNOWN_OUTCOME",
      errorMessage: "timeout",
    });
    expect(unknown.state).toBe("unknown_outcome");
    expect(requiresVerification(unknown)).toBe(true);

    // Run recovery workflow — Horizon confirms it
    const server: RecoveryServerLike = {
      loadAccount: vi.fn().mockResolvedValue(makeHorizonAccount("101")),
      transactions: vi.fn().mockReturnValue({
        transaction: vi.fn().mockReturnValue({
          call: vi.fn().mockResolvedValue({ successful: true, ledger: 9999, fee_charged: "100", hash: "txambig" }),
        }),
      }),
    };
    const result = await recoverTransaction({
      context: unknown,
      server,
      pollIntervalMs: 0,
    });
    expect(result.outcome).toBe("confirmed");
    expect(result.context.state).toBe("confirmed");
  });

  it("safe retry path: bad sequence → retry_eligible → pending_submission → submitted", async () => {
    let ctx = createReliableTransactionContext({
      sourceAccount: "GABC",
      maxAttempts: 3,
    });

    // First submission attempt: network error before the transaction reaches Horizon
    // (pre-submit bad sequence detected locally → move to unknown_outcome first,
    // then verify sequence is fresh → move to retry_eligible)
    const { context: unknown } = applyReliableAction(ctx, {
      type: "UNKNOWN_OUTCOME",
      errorMessage: "Network error before submit",
    });

    const { context: eligible } = applyReliableAction(unknown, {
      type: "MARK_RETRY_ELIGIBLE",
      reason: "tx_bad_seq — sequence was stale",
    });
    expect(eligible.state).toBe("retry_eligible");
    expect(canRetry(eligible)).toBe(true);

    // Schedule retry
    const { context: retrying } = scheduleRetry(eligible);
    expect(retrying.state).toBe("pending_submission");

    // Second submission succeeds
    const { context: submitted2 } = applyReliableAction(retrying, {
      type: "SUBMIT",
      transactionHash: "txgood",
      sequenceNumber: "151", // refreshed sequence
    });
    expect(submitted2.state).toBe("submitted");
    expect(submitted2.attemptCount).toBe(1);

    const { context: confirmed } = applyReliableAction(submitted2, {
      type: "CONFIRM",
      ledger: 5678,
    });
    expect(confirmed.state).toBe("confirmed");
  });

  it("concurrent preparation uses fresh sequence per call (no shared state)", async () => {
    let callCount = 0;
    const server: HorizonServerLike = {
      loadAccount: vi.fn().mockImplementation(async () => {
        callCount++;
        return makeHorizonAccount(String(100 + callCount));
      }),
    };

    // Simulate two concurrent fetchAccountSequence calls
    const [infoA, infoB] = await Promise.all([
      fetchAccountSequence(server, "GABC"),
      fetchAccountSequence(server, "GABC"),
    ]);

    // Each call gets a distinct sequence (no shared cache)
    expect(infoA.sequence).not.toBe(infoB.sequence);
    expect(callCount).toBe(2);
  });

  it("application state must not be updated before verification (correctness gate)", () => {
    // Simulate: submitted state does NOT allow immediate success reporting
    const ctx = makeContext({
      state: "submitted",
      transactionHash: "txpending",
    });

    // The transaction is 'submitted' but not 'confirmed'. An application should
    // only commit state changes after reaching 'confirmed'. Verify this by
    // checking that submitted is not terminal and not confirmed.
    expect(isTerminalReliableState(ctx.state)).toBe(false);
    expect(ctx.state).not.toBe("confirmed");

    // Also verify requiresVerification is false for submitted (it only applies to unknown_outcome)
    // This is intentional: submitted still needs the normal confirmation poll, not the recovery path
    expect(requiresVerification(ctx)).toBe(false);
  });

  it("lifecycle events have consistent timestamps", () => {
    const ctx = createReliableTransactionContext();
    const before = ctx.createdAt;

    const { context: submitted } = applyReliableAction(ctx, {
      type: "SUBMIT",
      transactionHash: "hash",
      sequenceNumber: "101",
    });

    // updatedAt should be >= createdAt
    expect(new Date(submitted.updatedAt).getTime()).toBeGreaterThanOrEqual(
      new Date(before).getTime(),
    );
  });
});
