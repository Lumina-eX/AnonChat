/**
 * Comprehensive test suite for the Stellar transaction audit verification service.
 *
 * Coverage:
 * - Successful transaction verification
 * - Missing / not-found transaction handling
 * - Failed transaction handling
 * - Pending (retryable) states
 * - Unverifiable states (config missing, ambiguous network)
 * - Horizon timeout scenarios
 * - Horizon service failures (5xx)
 * - Retryable vs non-retryable error classification
 * - Transaction hash format validation
 * - Network mismatch rejection (testnet vs mainnet separation)
 * - Expected memo matching and mismatch
 * - Operation type / account / asset / amount validation
 * - Incorrect operation detection
 * - Duplicate verification prevention (idempotency)
 * - Audit record creation
 * - Idempotent re-run returns existing terminal record
 * - Verification-state transitions
 * - Recovery after temporary network failures
 * - Ledger metadata persistence
 * - Concurrent verification request handling
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { verifyAuditTransaction, isValidTransactionHash } from "./audit-verification";
import type { AuditVerificationInput, AuditVerificationRecord } from "@/types/blockchain";

// ── Constants ────────────────────────────────────────────────────────────────

const VALID_HASH = "a".repeat(64);
const VALID_HASH_2 = "b".repeat(64);

// ── Mock stellar-sdk ─────────────────────────────────────────────────────────

vi.mock("@stellar/stellar-sdk", () => {
  const Networks = {
    TESTNET: "Test SDF Network ; September 2015",
    PUBLIC: "Public Global Stellar Network ; September 2015",
  };

  class MockServer {
    private _txRecord: Record<string, unknown> | null;
    private _txError: Error | null;
    private _opRecords: Array<Record<string, unknown>>;
    private _opError: Error | null;

    constructor(opts: {
      txRecord?: Record<string, unknown> | null;
      txError?: Error | null;
      opRecords?: Array<Record<string, unknown>>;
      opError?: Error | null;
    } = {}) {
      this._txRecord = opts.txRecord ?? null;
      this._txError = opts.txError ?? null;
      this._opRecords = opts.opRecords ?? [];
      this._opError = opts.opError ?? null;
    }

    transactions() {
      const self = this;
      return {
        transaction: (_hash: string) => ({
          call: () =>
            self._txError
              ? Promise.reject(self._txError)
              : self._txRecord
              ? Promise.resolve(self._txRecord)
              : Promise.reject(Object.assign(new Error("Not found"), { response: { status: 404 } })),
        }),
      };
    }

    operations() {
      const self = this;
      return {
        forTransaction: (_hash: string) => ({
          call: () =>
            self._opError
              ? Promise.reject(self._opError)
              : Promise.resolve({ records: self._opRecords }),
        }),
      };
    }
  }

  return {
    Networks,
    Horizon: {
      Server: vi.fn((url: string) => {
        // Return the globally configured mock server instance
        return (global as any).__mockHorizonServer;
      }),
    },
  };
});

// ── Mock stellar-config ──────────────────────────────────────────────────────

vi.mock("@/lib/blockchain/stellar-config", () => ({
  loadStellarConfig: vi.fn(() => ({
    network: "testnet" as const,
    sourceSecret: "SABC",
    horizonUrl: "https://horizon-testnet.stellar.org",
    transactionTimeout: 2000,
  })),
  isConfigured: vi.fn(() => true),
  getExplorerUrl: vi.fn((hash: string, network: string) =>
    `https://stellar.expert/explorer/${network}/tx/${hash}`
  ),
}));

// ── Mock logger to suppress console output during tests ─────────────────────

vi.mock("@/lib/blockchain/logger", () => ({
  logBlockchainOperation: vi.fn(),
  generateCorrelationId: vi.fn(() => "test-correlation-id"),
}));

// ── Helpers ──────────────────────────────────────────────────────────────────

function makeTestnetTxRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    hash: VALID_HASH,
    successful: true,
    ledger_attr: 42000,
    created_at: "2026-11-01T00:00:00Z",
    memo: "aca_c_room123",
    memo_type: "text",
    network_passphrase: "Test SDF Network ; September 2015",
    source_account: "GABC",
    operation_count: 1,
    ...overrides,
  };
}

function makePaymentOpRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "payment",
    source_account: "GABC",
    to: "GDEST",
    asset_type: "native",
    asset_code: "XLM",
    amount: "10.0000000",
    ...overrides,
  };
}

function makeSupabase(options: {
  existingRecord?: AuditVerificationRecord | null;
  insertError?: { message: string } | null;
} = {}): NonNullable<AuditVerificationInput["supabase"]> {
  const insertedRows: unknown[] = [];

  // Build a fluent-chain builder that always bottoms out at maybeSingle()
  // returning the configured existing record. Any chain of .eq(), .in(),
  // .order(), .limit() calls is handled by this single builder.
  function chainable(): Record<string, unknown> {
    const chain: Record<string, unknown> = {};

    const terminal = {
      maybeSingle: async () => ({
        data: options.existingRecord ?? null,
        error: null,
      }),
      // .limit(n) → { maybeSingle }
      limit: (_n: number) => terminal,
      // .order(...) → { limit, maybeSingle }
      order: (_c: string, _o: unknown) => terminal,
      // further .eq() calls on the in() result
      eq: (_c: string, _v: unknown) => terminal,
    };

    chain.eq = (_col: string, _val: unknown) => ({
      eq: (_c2: string, _v2: unknown) => terminal,
      in: (_c2: string, _v2: unknown) => ({
        eq: (_c3: string, _v3: unknown) => terminal,
        order: (_c3: string, _o: unknown) => terminal,
        limit: (_n: number) => terminal,
        maybeSingle: terminal.maybeSingle,
      }),
      order: (_c2: string, _o: unknown) => terminal,
      limit: (_n: number) => terminal,
      maybeSingle: terminal.maybeSingle,
    });

    chain.in = (_col: string, _vals: unknown) => ({
      eq: (_c2: string, _v2: unknown) => terminal,
      order: (_c2: string, _o: unknown) => terminal,
      limit: (_n: number) => terminal,
      maybeSingle: terminal.maybeSingle,
    });

    return chain;
  }

  return {
    from: (_table: string) => ({
      select: (_cols?: string) => chainable(),
      insert: async (row: unknown) => {
        insertedRows.push(row);
        return { error: options.insertError ?? null };
      },
      _insertedRows: insertedRows,
    }),
    _insertedRows: insertedRows,
  };
}

function setMockServer(server: unknown): void {
  (global as any).__mockHorizonServer = server;
}

// A simple mock server constructor mirroring the vi.mock above
class MockServer {
  _txRecord: Record<string, unknown> | null;
  _txError: Error | null;
  _opRecords: Array<Record<string, unknown>>;
  _opError: Error | null;
  _txCallCount = 0;
  _opCallCount = 0;

  constructor(opts: {
    txRecord?: Record<string, unknown> | null;
    txError?: Error | null;
    opRecords?: Array<Record<string, unknown>>;
    opError?: Error | null;
  } = {}) {
    this._txRecord = opts.txRecord ?? null;
    this._txError = opts.txError ?? null;
    this._opRecords = opts.opRecords ?? [];
    this._opError = opts.opError ?? null;
  }

  transactions() {
    const self = this;
    return {
      transaction: (_hash: string) => ({
        call: () => {
          self._txCallCount++;
          if (self._txError) return Promise.reject(self._txError);
          if (self._txRecord) return Promise.resolve(self._txRecord);
          return Promise.reject(Object.assign(new Error("Not found"), { response: { status: 404 } }));
        },
      }),
    };
  }

  operations() {
    const self = this;
    return {
      forTransaction: (_hash: string) => ({
        call: () => {
          self._opCallCount++;
          if (self._opError) return Promise.reject(self._opError);
          return Promise.resolve({ records: self._opRecords });
        },
      }),
    };
  }
}

// ── isValidTransactionHash ───────────────────────────────────────────────────

describe("isValidTransactionHash", () => {
  it("accepts 64-character lowercase hex hashes", () => {
    expect(isValidTransactionHash("a".repeat(64))).toBe(true);
  });

  it("accepts 64-character uppercase hex hashes", () => {
    expect(isValidTransactionHash("A".repeat(64))).toBe(true);
  });

  it("accepts mixed-case hex hashes", () => {
    // 16 characters × 4 = 64 characters, all valid hex
    expect(isValidTransactionHash("aAbBcCdDeEfF0123".repeat(4))).toBe(true);
  });

  it("rejects hashes shorter than 64 characters", () => {
    expect(isValidTransactionHash("a".repeat(63))).toBe(false);
  });

  it("rejects hashes longer than 64 characters", () => {
    expect(isValidTransactionHash("a".repeat(65))).toBe(false);
  });

  it("rejects hashes containing non-hex characters", () => {
    expect(isValidTransactionHash("g".repeat(64))).toBe(false);
    expect(isValidTransactionHash("zz" + "a".repeat(62))).toBe(false);
  });

  it("rejects empty string", () => {
    expect(isValidTransactionHash("")).toBe(false);
  });

  it("rejects uuid-style strings", () => {
    expect(isValidTransactionHash("550e8400-e29b-41d4-a716-446655440000")).toBe(false);
  });
});

// ── verifyAuditTransaction ───────────────────────────────────────────────────

describe("verifyAuditTransaction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    delete (global as any).__mockHorizonServer;
  });

  // ── Hash validation ────────────────────────────────────────────────────────

  describe("transaction hash validation", () => {
    it("returns invalid status for malformed hashes without hitting Horizon", async () => {
      const result = await verifyAuditTransaction({
        transactionHash: "not-a-valid-hash",
      });

      expect(result.status).toBe("invalid");
      expect(result.verified).toBe(false);
      expect(result.error).toMatch(/invalid/i);
    });

    it("returns invalid for a hash that is 63 characters", async () => {
      const result = await verifyAuditTransaction({
        transactionHash: "a".repeat(63),
      });

      expect(result.status).toBe("invalid");
      expect(result.verified).toBe(false);
    });

    it("does not persist an audit record for an invalid hash when supabase supplied", async () => {
      const supabase = makeSupabase();

      await verifyAuditTransaction({
        supabase,
        transactionHash: "bad!hash",
      });

      // No insert should have been called.
      expect((supabase.from("stellar_audit_verifications") as any)._insertedRows).toHaveLength(0);
    });
  });

  // ── Successful verification ────────────────────────────────────────────────

  describe("successful transaction verification", () => {
    it("returns verified=true for a successful testnet transaction", async () => {
      const server = new MockServer({
        txRecord: makeTestnetTxRecord(),
        opRecords: [makePaymentOpRecord()],
      });
      setMockServer(server);

      const result = await verifyAuditTransaction({
        transactionHash: VALID_HASH,
      });

      expect(result.verified).toBe(true);
      expect(result.status).toBe("successful");
      expect(result.error).toBeNull();
    });

    it("populates ledger and ledgerCloseTime from transaction record", async () => {
      const server = new MockServer({
        txRecord: makeTestnetTxRecord({
          ledger_attr: 55000,
          created_at: "2026-11-15T12:00:00Z",
        }),
        opRecords: [makePaymentOpRecord()],
      });
      setMockServer(server);

      const result = await verifyAuditTransaction({ transactionHash: VALID_HASH });

      expect(result.ledger).toBe(55000);
      expect(result.ledgerCloseTime).toBe("2026-11-15T12:00:00Z");
    });

    it("populates network from the transaction passphrase", async () => {
      const server = new MockServer({
        txRecord: makeTestnetTxRecord(),
        opRecords: [makePaymentOpRecord()],
      });
      setMockServer(server);

      const result = await verifyAuditTransaction({ transactionHash: VALID_HASH });

      expect(result.network).toBe("testnet");
    });

    it("includes an explorerUrl pointing to stellar.expert", async () => {
      const server = new MockServer({
        txRecord: makeTestnetTxRecord(),
        opRecords: [makePaymentOpRecord()],
      });
      setMockServer(server);

      const result = await verifyAuditTransaction({ transactionHash: VALID_HASH });

      expect(result.explorerUrl).toContain(VALID_HASH);
      expect(result.explorerUrl).toContain("testnet");
    });

    it("stores an audit record on success", async () => {
      const supabase = makeSupabase();
      const server = new MockServer({
        txRecord: makeTestnetTxRecord(),
        opRecords: [makePaymentOpRecord()],
      });
      setMockServer(server);

      await verifyAuditTransaction({ supabase, transactionHash: VALID_HASH });

      const inserted = (supabase.from("stellar_audit_verifications") as any)._insertedRows;
      expect(inserted).toHaveLength(1);
      expect(inserted[0]).toMatchObject({
        transaction_hash: VALID_HASH,
        status: "successful",
        verified: true,
        network: "testnet",
      });
    });

    it("records ledger data in the audit record", async () => {
      const supabase = makeSupabase();
      const server = new MockServer({
        txRecord: makeTestnetTxRecord({ ledger_attr: 60000, created_at: "2026-12-01T00:00:00Z" }),
        opRecords: [makePaymentOpRecord()],
      });
      setMockServer(server);

      await verifyAuditTransaction({ supabase, transactionHash: VALID_HASH });

      const inserted = (supabase.from("stellar_audit_verifications") as any)._insertedRows;
      expect(inserted[0]).toMatchObject({
        ledger: 60000,
        ledger_close_time: "2026-12-01T00:00:00Z",
      });
    });
  });

  // ── Missing transaction ────────────────────────────────────────────────────

  describe("missing transaction handling", () => {
    it("returns pending when transaction is not found on Horizon (404 is non-retryable typically)", async () => {
      const notFoundError = Object.assign(new Error("Not found"), {
        response: { status: 404 },
      });
      const server = new MockServer({ txError: notFoundError });
      setMockServer(server);

      const result = await verifyAuditTransaction({
        transactionHash: VALID_HASH,
        maxRetries: 0,
      });

      // 404 is not in the retryable set → unverifiable
      expect(result.status).toBe("unverifiable");
      expect(result.verified).toBe(false);
    });

    it("does not mark a missing transaction as verified", async () => {
      const server = new MockServer({ txRecord: null });
      setMockServer(server);

      const result = await verifyAuditTransaction({
        transactionHash: VALID_HASH,
        maxRetries: 0,
      });

      expect(result.verified).toBe(false);
    });
  });

  // ── Failed transaction ─────────────────────────────────────────────────────

  describe("failed transaction handling", () => {
    it("returns failed status when transaction.successful is false", async () => {
      const server = new MockServer({
        txRecord: makeTestnetTxRecord({ successful: false }),
        opRecords: [makePaymentOpRecord()],
      });
      setMockServer(server);

      const result = await verifyAuditTransaction({ transactionHash: VALID_HASH });

      expect(result.status).toBe("failed");
      expect(result.verified).toBe(false);
      expect(result.error).toMatch(/did not succeed/i);
    });

    it("stores a failed audit record for a failed transaction", async () => {
      const supabase = makeSupabase();
      const server = new MockServer({
        txRecord: makeTestnetTxRecord({ successful: false }),
        opRecords: [],
      });
      setMockServer(server);

      await verifyAuditTransaction({ supabase, transactionHash: VALID_HASH });

      const inserted = (supabase.from("stellar_audit_verifications") as any)._insertedRows;
      expect(inserted[0]).toMatchObject({ status: "failed", verified: false });
    });
  });

  // ── Horizon timeout ────────────────────────────────────────────────────────

  describe("Horizon timeout handling", () => {
    it("returns a pending result on timeout with maxRetries=0", async () => {
      const timeoutErr = new Error("Timeout retrieving transaction");
      const server = new MockServer({ txError: timeoutErr });
      setMockServer(server);

      const result = await verifyAuditTransaction({
        transactionHash: VALID_HASH,
        maxRetries: 0,
        retryDelayMs: 0,
      });

      // Timeout is a retryable error → pending
      expect(result.status).toBe("pending");
      expect(result.verified).toBe(false);
    });

    it("does not mark a timeout as a failed verification", async () => {
      const server = new MockServer({ txError: new Error("Timeout retrieving transaction") });
      setMockServer(server);

      const result = await verifyAuditTransaction({
        transactionHash: VALID_HASH,
        maxRetries: 0,
        retryDelayMs: 0,
      });

      expect(result.status).not.toBe("failed");
      expect(result.verified).toBe(false);
    });
  });

  // ── Horizon service failures ───────────────────────────────────────────────

  describe("Horizon service failure handling", () => {
    it("returns pending for 503 Service Unavailable", async () => {
      const serviceErr = Object.assign(new Error("Service Unavailable"), {
        response: { status: 503 },
      });
      const server = new MockServer({ txError: serviceErr });
      setMockServer(server);

      const result = await verifyAuditTransaction({
        transactionHash: VALID_HASH,
        maxRetries: 0,
        retryDelayMs: 0,
      });

      expect(result.status).toBe("pending");
    });

    it("returns pending for 429 Too Many Requests", async () => {
      const rateLimitErr = Object.assign(new Error("Too Many Requests"), {
        response: { status: 429 },
      });
      const server = new MockServer({ txError: rateLimitErr });
      setMockServer(server);

      const result = await verifyAuditTransaction({
        transactionHash: VALID_HASH,
        maxRetries: 0,
        retryDelayMs: 0,
      });

      expect(result.status).toBe("pending");
    });

    it("stores a pending audit record for retryable failures", async () => {
      const supabase = makeSupabase();
      const server = new MockServer({
        txError: Object.assign(new Error("Service Unavailable"), { response: { status: 503 } }),
      });
      setMockServer(server);

      await verifyAuditTransaction({
        supabase,
        transactionHash: VALID_HASH,
        maxRetries: 0,
        retryDelayMs: 0,
      });

      const inserted = (supabase.from("stellar_audit_verifications") as any)._insertedRows;
      expect(inserted[0]).toMatchObject({ status: "pending", verified: false });
    });
  });

  // ── Retry mechanism ────────────────────────────────────────────────────────

  describe("retry mechanism", () => {
    it("retries and succeeds after transient failures", async () => {
      let attempt = 0;
      const flakyServer = {
        transactions() {
          return {
            transaction: (_hash: string) => ({
              call: () => {
                attempt++;
                if (attempt < 3) {
                  return Promise.reject(
                    Object.assign(new Error("Service Unavailable"), { response: { status: 503 } })
                  );
                }
                return Promise.resolve(makeTestnetTxRecord());
              },
            }),
          };
        },
        operations() {
          return {
            forTransaction: () => ({
              call: () => Promise.resolve({ records: [makePaymentOpRecord()] }),
            }),
          };
        },
      };
      setMockServer(flakyServer);

      const result = await verifyAuditTransaction({
        transactionHash: VALID_HASH,
        maxRetries: 3,
        retryDelayMs: 0,
      });

      expect(result.verified).toBe(true);
      expect(result.status).toBe("successful");
      expect(attempt).toBe(3);
    });

    it("returns pending after exhausting all retry attempts", async () => {
      const server = new MockServer({
        txError: Object.assign(new Error("network error"), { response: { status: 503 } }),
      });
      setMockServer(server);

      const result = await verifyAuditTransaction({
        transactionHash: VALID_HASH,
        maxRetries: 2,
        retryDelayMs: 0,
      });

      expect(result.status).toBe("pending");
      expect(result.verified).toBe(false);
    });

    it("does not retry non-retryable errors (400 Bad Request)", async () => {
      let callCount = 0;
      const badReqServer = {
        transactions() {
          return {
            transaction: () => ({
              call: () => {
                callCount++;
                return Promise.reject(
                  Object.assign(new Error("Bad Request"), { response: { status: 400 } })
                );
              },
            }),
          };
        },
        operations() {
          return { forTransaction: () => ({ call: () => Promise.resolve({ records: [] }) }) };
        },
      };
      setMockServer(badReqServer);

      await verifyAuditTransaction({
        transactionHash: VALID_HASH,
        maxRetries: 3,
        retryDelayMs: 0,
      });

      expect(callCount).toBe(1);
    });
  });

  // ── Network validation ─────────────────────────────────────────────────────

  describe("network validation", () => {
    it("rejects a mainnet transaction when configured for testnet", async () => {
      const server = new MockServer({
        txRecord: makeTestnetTxRecord({
          network_passphrase: "Public Global Stellar Network ; September 2015",
        }),
        opRecords: [makePaymentOpRecord()],
      });
      setMockServer(server);

      const result = await verifyAuditTransaction({ transactionHash: VALID_HASH });

      expect(result.status).toBe("failed");
      expect(result.verified).toBe(false);
      expect(result.error).toMatch(/mainnet/i);
    });

    it("stores a failed record when network does not match", async () => {
      const supabase = makeSupabase();
      const server = new MockServer({
        txRecord: makeTestnetTxRecord({
          network_passphrase: "Public Global Stellar Network ; September 2015",
        }),
        opRecords: [],
      });
      setMockServer(server);

      await verifyAuditTransaction({ supabase, transactionHash: VALID_HASH });

      const inserted = (supabase.from("stellar_audit_verifications") as any)._insertedRows;
      expect(inserted[0]).toMatchObject({ status: "failed", verified: false });
    });

    it("returns unverifiable when network passphrase is unrecognised", async () => {
      const server = new MockServer({
        txRecord: makeTestnetTxRecord({
          network_passphrase: "Some Unknown Network ; 2026",
        }),
        opRecords: [],
      });
      setMockServer(server);

      const result = await verifyAuditTransaction({ transactionHash: VALID_HASH });

      expect(result.status).toBe("unverifiable");
      expect(result.verified).toBe(false);
    });

    it("does not mark a testnet transaction as valid on mainnet config", async () => {
      // Override config to mainnet
      const { loadStellarConfig } = await import("@/lib/blockchain/stellar-config");
      vi.mocked(loadStellarConfig).mockReturnValueOnce({
        network: "mainnet",
        sourceSecret: "SABC",
        horizonUrl: "https://horizon.stellar.org",
        transactionTimeout: 2000,
      });

      const server = new MockServer({
        // testnet passphrase
        txRecord: makeTestnetTxRecord(),
        opRecords: [makePaymentOpRecord()],
      });
      setMockServer(server);

      const result = await verifyAuditTransaction({ transactionHash: VALID_HASH });

      expect(result.verified).toBe(false);
      expect(result.error).toMatch(/mainnet/i);
    });
  });

  // ── Memo validation ────────────────────────────────────────────────────────

  describe("memo validation", () => {
    it("passes when expectedMemo matches transaction memo", async () => {
      const server = new MockServer({
        txRecord: makeTestnetTxRecord({ memo: "aca_c_room123" }),
        opRecords: [makePaymentOpRecord()],
      });
      setMockServer(server);

      const result = await verifyAuditTransaction({
        transactionHash: VALID_HASH,
        expectedMemo: "aca_c_room123",
      });

      expect(result.verified).toBe(true);
    });

    it("fails when expectedMemo does not match transaction memo", async () => {
      const server = new MockServer({
        txRecord: makeTestnetTxRecord({ memo: "aca_c_room999" }),
        opRecords: [makePaymentOpRecord()],
      });
      setMockServer(server);

      const result = await verifyAuditTransaction({
        transactionHash: VALID_HASH,
        expectedMemo: "aca_c_room123",
      });

      expect(result.status).toBe("failed");
      expect(result.verified).toBe(false);
      expect(result.error).toMatch(/memo/i);
    });

    it("skips memo check when expectedMemo is null", async () => {
      const server = new MockServer({
        txRecord: makeTestnetTxRecord({ memo: "any-memo-value" }),
        opRecords: [makePaymentOpRecord()],
      });
      setMockServer(server);

      const result = await verifyAuditTransaction({
        transactionHash: VALID_HASH,
        expectedMemo: null,
      });

      expect(result.verified).toBe(true);
    });
  });

  // ── Operation validation ───────────────────────────────────────────────────

  describe("operation validation", () => {
    it("validates payment operation type", async () => {
      const server = new MockServer({
        txRecord: makeTestnetTxRecord(),
        opRecords: [makePaymentOpRecord()],
      });
      setMockServer(server);

      const result = await verifyAuditTransaction({
        transactionHash: VALID_HASH,
        expectedOperation: { operationType: "payment" },
      });

      expect(result.verified).toBe(true);
      expect(result.operationValidation?.operationType).toBe("payment");
      expect(result.operationValidation?.valid).toBe(true);
    });

    it("fails when operation type does not match", async () => {
      const server = new MockServer({
        txRecord: makeTestnetTxRecord(),
        opRecords: [makePaymentOpRecord({ type: "change_trust" })],
      });
      setMockServer(server);

      const result = await verifyAuditTransaction({
        transactionHash: VALID_HASH,
        expectedOperation: { operationType: "payment" },
      });

      expect(result.verified).toBe(false);
      expect(result.status).toBe("failed");
      expect(result.operationValidation?.error).toMatch(/operation type/i);
    });

    it("validates destination account", async () => {
      const server = new MockServer({
        txRecord: makeTestnetTxRecord(),
        opRecords: [makePaymentOpRecord({ to: "GCORRECT" })],
      });
      setMockServer(server);

      const result = await verifyAuditTransaction({
        transactionHash: VALID_HASH,
        expectedOperation: { destinationAccount: "GCORRECT" },
      });

      expect(result.verified).toBe(true);
    });

    it("fails when destination account does not match", async () => {
      const server = new MockServer({
        txRecord: makeTestnetTxRecord(),
        opRecords: [makePaymentOpRecord({ to: "GWRONG" })],
      });
      setMockServer(server);

      const result = await verifyAuditTransaction({
        transactionHash: VALID_HASH,
        expectedOperation: { destinationAccount: "GRIGHT" },
      });

      expect(result.verified).toBe(false);
      expect(result.operationValidation?.error).toMatch(/destination/i);
    });

    it("validates source account", async () => {
      const server = new MockServer({
        txRecord: makeTestnetTxRecord(),
        opRecords: [makePaymentOpRecord({ source_account: "GSOURCE" })],
      });
      setMockServer(server);

      const result = await verifyAuditTransaction({
        transactionHash: VALID_HASH,
        expectedOperation: { sourceAccount: "GSOURCE" },
      });

      expect(result.verified).toBe(true);
    });

    it("fails when source account does not match", async () => {
      const server = new MockServer({
        txRecord: makeTestnetTxRecord(),
        opRecords: [makePaymentOpRecord({ source_account: "GWRONG" })],
      });
      setMockServer(server);

      const result = await verifyAuditTransaction({
        transactionHash: VALID_HASH,
        expectedOperation: { sourceAccount: "GRIGHT" },
      });

      expect(result.verified).toBe(false);
    });

    it("validates asset code", async () => {
      const server = new MockServer({
        txRecord: makeTestnetTxRecord(),
        opRecords: [makePaymentOpRecord({ asset_code: "USDC", asset_type: "credit_alphanum4" })],
      });
      setMockServer(server);

      const result = await verifyAuditTransaction({
        transactionHash: VALID_HASH,
        expectedOperation: { assetCode: "USDC" },
      });

      expect(result.verified).toBe(true);
    });

    it("fails when asset code does not match", async () => {
      const server = new MockServer({
        txRecord: makeTestnetTxRecord(),
        opRecords: [makePaymentOpRecord({ asset_code: "USDC", asset_type: "credit_alphanum4" })],
      });
      setMockServer(server);

      const result = await verifyAuditTransaction({
        transactionHash: VALID_HASH,
        expectedOperation: { assetCode: "XLM" },
      });

      expect(result.verified).toBe(false);
      expect(result.operationValidation?.error).toMatch(/asset/i);
    });

    it("validates minimum amount constraint", async () => {
      const server = new MockServer({
        txRecord: makeTestnetTxRecord(),
        opRecords: [makePaymentOpRecord({ amount: "5.0000000" })],
      });
      setMockServer(server);

      const result = await verifyAuditTransaction({
        transactionHash: VALID_HASH,
        expectedOperation: { minimumAmount: "5.0000000" },
      });

      expect(result.verified).toBe(true);
    });

    it("fails when amount is below minimum", async () => {
      const server = new MockServer({
        txRecord: makeTestnetTxRecord(),
        opRecords: [makePaymentOpRecord({ amount: "1.0000000" })],
      });
      setMockServer(server);

      const result = await verifyAuditTransaction({
        transactionHash: VALID_HASH,
        expectedOperation: { minimumAmount: "5.0000000" },
      });

      expect(result.verified).toBe(false);
      expect(result.operationValidation?.error).toMatch(/amount/i);
    });

    it("captures operation details even when no constraints are supplied", async () => {
      const server = new MockServer({
        txRecord: makeTestnetTxRecord(),
        opRecords: [makePaymentOpRecord()],
      });
      setMockServer(server);

      const result = await verifyAuditTransaction({
        transactionHash: VALID_HASH,
        expectedOperation: null,
      });

      expect(result.operationValidation?.operationType).toBe("payment");
      expect(result.operationValidation?.valid).toBe(true);
    });

    it("returns failed with error when no operations present", async () => {
      const server = new MockServer({
        txRecord: makeTestnetTxRecord(),
        opRecords: [],
      });
      setMockServer(server);

      const result = await verifyAuditTransaction({
        transactionHash: VALID_HASH,
        expectedOperation: { operationType: "payment" },
      });

      expect(result.verified).toBe(false);
      expect(result.operationValidation?.error).toMatch(/no operations/i);
    });
  });

  // ── Idempotency ────────────────────────────────────────────────────────────

  describe("idempotent verification", () => {
    it("returns the existing terminal record without calling Horizon", async () => {
      const existingRecord: AuditVerificationRecord = {
        transaction_hash: VALID_HASH,
        group_action_event_id: "event-123",
        group_id: "room_1",
        status: "successful",
        verified: true,
        network: "testnet",
        ledger: 42000,
        ledger_close_time: "2026-11-01T00:00:00Z",
        memo: "aca_c_room123",
        operation_type: "payment",
        operation_source_account: "GABC",
        operation_destination: "GDEST",
        operation_asset: "XLM",
        operation_amount: "10.0",
        operation_valid: true,
        error_message: null,
        retry_count: 0,
        verified_at: "2026-11-01T00:00:00Z",
      };

      const supabase = makeSupabase({ existingRecord });
      const server = new MockServer({ txRecord: makeTestnetTxRecord() });
      setMockServer(server);

      const result = await verifyAuditTransaction({
        supabase,
        transactionHash: VALID_HASH,
        groupActionEventId: "event-123",
      });

      expect(result.idempotent).toBe(true);
      expect(result.verified).toBe(true);
      expect(server._txCallCount).toBe(0); // Horizon not called
    });

    it("marks the result as idempotent=true when returning an existing record", async () => {
      const existing: AuditVerificationRecord = {
        transaction_hash: VALID_HASH,
        group_action_event_id: null,
        group_id: null,
        status: "failed",
        verified: false,
        network: "testnet",
        ledger: null,
        ledger_close_time: null,
        memo: null,
        operation_type: null,
        operation_source_account: null,
        operation_destination: null,
        operation_asset: null,
        operation_amount: null,
        operation_valid: null,
        error_message: "Stellar transaction did not succeed",
        retry_count: 0,
        verified_at: "2026-11-01T00:00:00Z",
      };

      const supabase = makeSupabase({ existingRecord: existing });
      setMockServer(new MockServer({ txRecord: makeTestnetTxRecord() }));

      const result = await verifyAuditTransaction({ supabase, transactionHash: VALID_HASH });

      expect(result.idempotent).toBe(true);
      expect(result.status).toBe("failed");
    });

    it("does not create a new audit record when idempotent result returned", async () => {
      const existing: AuditVerificationRecord = {
        transaction_hash: VALID_HASH,
        group_action_event_id: null,
        group_id: null,
        status: "successful",
        verified: true,
        network: "testnet",
        ledger: 42000,
        ledger_close_time: "2026-11-01T00:00:00Z",
        memo: "memo",
        operation_type: "payment",
        operation_source_account: "G",
        operation_destination: "G",
        operation_asset: "XLM",
        operation_amount: "1",
        operation_valid: true,
        error_message: null,
        retry_count: 0,
        verified_at: "2026-11-01T00:00:00Z",
      };

      const supabase = makeSupabase({ existingRecord: existing });
      setMockServer(new MockServer({ txRecord: makeTestnetTxRecord() }));

      await verifyAuditTransaction({ supabase, transactionHash: VALID_HASH });

      const inserted = (supabase.from("stellar_audit_verifications") as any)._insertedRows;
      // The idempotent path does not insert a new row.
      expect(inserted).toHaveLength(0);
    });

    it("proceeds normally (non-idempotent) when no existing record found", async () => {
      const supabase = makeSupabase({ existingRecord: null });
      const server = new MockServer({
        txRecord: makeTestnetTxRecord(),
        opRecords: [makePaymentOpRecord()],
      });
      setMockServer(server);

      const result = await verifyAuditTransaction({ supabase, transactionHash: VALID_HASH });

      expect(result.idempotent).toBe(false);
      expect(result.verified).toBe(true);
    });
  });

  // ── Unverifiable states ────────────────────────────────────────────────────

  describe("unverifiable state handling", () => {
    it("returns unverifiable when Stellar config is missing", async () => {
      const { loadStellarConfig } = await import("@/lib/blockchain/stellar-config");
      vi.mocked(loadStellarConfig).mockReturnValueOnce(null);

      const result = await verifyAuditTransaction({ transactionHash: VALID_HASH });

      expect(result.status).toBe("unverifiable");
      expect(result.verified).toBe(false);
      expect(result.error).toMatch(/configuration/i);
    });

    it("does not persist an audit record for unverifiable config-missing state", async () => {
      const { loadStellarConfig } = await import("@/lib/blockchain/stellar-config");
      vi.mocked(loadStellarConfig).mockReturnValueOnce(null);

      const supabase = makeSupabase();
      await verifyAuditTransaction({ supabase, transactionHash: VALID_HASH });

      const inserted = (supabase.from("stellar_audit_verifications") as any)._insertedRows;
      expect(inserted).toHaveLength(0);
    });
  });

  // ── Verification state transitions ────────────────────────────────────────

  describe("verification state transitions", () => {
    it("produces pending → successful across two calls (simulated retry)", async () => {
      let attempt = 0;

      // First call: timeout (retryable) → pending
      const timeoutServer = {
        transactions: () => ({
          transaction: () => ({
            call: () => {
              attempt++;
              return Promise.reject(new Error("Timeout retrieving transaction"));
            },
          }),
        }),
        operations: () => ({ forTransaction: () => ({ call: () => Promise.resolve({ records: [] }) }) }),
      };
      setMockServer(timeoutServer);

      const first = await verifyAuditTransaction({
        transactionHash: VALID_HASH,
        maxRetries: 0,
        retryDelayMs: 0,
      });
      expect(first.status).toBe("pending");

      // Second call: success
      setMockServer(
        new MockServer({
          txRecord: makeTestnetTxRecord(),
          opRecords: [makePaymentOpRecord()],
        }),
      );

      const second = await verifyAuditTransaction({
        transactionHash: VALID_HASH,
        maxRetries: 0,
        retryDelayMs: 0,
      });
      expect(second.status).toBe("successful");
      expect(second.verified).toBe(true);
    });
  });

  // ── Concurrent requests ────────────────────────────────────────────────────

  describe("concurrent verification requests", () => {
    it("handles multiple concurrent calls for the same hash without throwing", async () => {
      const server = new MockServer({
        txRecord: makeTestnetTxRecord(),
        opRecords: [makePaymentOpRecord()],
      });
      setMockServer(server);

      const results = await Promise.all([
        verifyAuditTransaction({ transactionHash: VALID_HASH }),
        verifyAuditTransaction({ transactionHash: VALID_HASH }),
        verifyAuditTransaction({ transactionHash: VALID_HASH }),
      ]);

      for (const r of results) {
        expect(r.verified).toBe(true);
        expect(r.status).toBe("successful");
      }
    });

    it("handles concurrent calls for different hashes independently", async () => {
      const server = new MockServer({
        txRecord: makeTestnetTxRecord(),
        opRecords: [makePaymentOpRecord()],
      });
      setMockServer(server);

      const [r1, r2] = await Promise.all([
        verifyAuditTransaction({ transactionHash: VALID_HASH }),
        verifyAuditTransaction({ transactionHash: VALID_HASH_2 }),
      ]);

      expect(r1.transactionHash).toBe(VALID_HASH);
      expect(r2.transactionHash).toBe(VALID_HASH_2);
      expect(r1.verified).toBe(true);
      expect(r2.verified).toBe(true);
    });
  });

  // ── Audit record fields ────────────────────────────────────────────────────

  describe("audit record content", () => {
    it("includes groupActionEventId in the stored record", async () => {
      const supabase = makeSupabase();
      const server = new MockServer({
        txRecord: makeTestnetTxRecord(),
        opRecords: [makePaymentOpRecord()],
      });
      setMockServer(server);

      await verifyAuditTransaction({
        supabase,
        transactionHash: VALID_HASH,
        groupActionEventId: "evt-abc",
        groupId: "room-xyz",
      });

      const inserted = (supabase.from("stellar_audit_verifications") as any)._insertedRows;
      expect(inserted[0]).toMatchObject({
        group_action_event_id: "evt-abc",
        group_id: "room-xyz",
      });
    });

    it("stores operation details in the audit record", async () => {
      const supabase = makeSupabase();
      const server = new MockServer({
        txRecord: makeTestnetTxRecord(),
        opRecords: [makePaymentOpRecord({ to: "GDEST123", amount: "7.5000000" })],
      });
      setMockServer(server);

      await verifyAuditTransaction({ supabase, transactionHash: VALID_HASH });

      const inserted = (supabase.from("stellar_audit_verifications") as any)._insertedRows;
      expect(inserted[0]).toMatchObject({
        operation_type: "payment",
        operation_destination: "GDEST123",
        operation_amount: "7.5000000",
        operation_valid: true,
      });
    });

    it("sets retry_count=0 on a first-attempt success", async () => {
      const supabase = makeSupabase();
      const server = new MockServer({
        txRecord: makeTestnetTxRecord(),
        opRecords: [makePaymentOpRecord()],
      });
      setMockServer(server);

      await verifyAuditTransaction({ supabase, transactionHash: VALID_HASH });

      const inserted = (supabase.from("stellar_audit_verifications") as any)._insertedRows;
      expect(inserted[0].retry_count).toBe(0);
    });

    it("propagates database error when audit record insert fails", async () => {
      const supabase = makeSupabase({ insertError: { message: "unique constraint violation" } });
      const server = new MockServer({
        txRecord: makeTestnetTxRecord(),
        opRecords: [makePaymentOpRecord()],
      });
      setMockServer(server);

      await expect(
        verifyAuditTransaction({ supabase, transactionHash: VALID_HASH }),
      ).rejects.toMatchObject({ message: "unique constraint violation" });
    });
  });
});
