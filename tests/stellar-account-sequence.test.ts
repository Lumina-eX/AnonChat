import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  AccountSequenceCoordinator,
  AccountSequenceUnavailableError,
  buildSequenceSnapshot,
  classifySequenceError,
  createHorizonAccountLoader,
  detectStaleSequence,
  fetchLatestAccountSequence,
  isSnapshotFresh,
  parseSequenceNumber,
} from "@/lib/blockchain/account-sequence";

const ACCOUNT = "GAAAAAAAASAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

function notFoundError() {
  return Object.assign(new Error("Resource Missing"), {
    response: { status: 404 },
  });
}

function timeoutError() {
  return Object.assign(new Error("Timeout loading account"), { name: "TimeoutError" });
}

function badSeqError() {
  return Object.assign(
    new Error("Transaction Sequence Number Mismatch"),
    { extras: { result_codes: { transaction: "tx_bad_seq" } } },
  );
}

beforeEach(() => {
  for (const level of ["error", "warn", "info"] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
});

describe("Stellar account sequence parsing", () => {
  it("parses numeric and string sequences", () => {
    expect(parseSequenceNumber("1000")).toBe(1000);
    expect(parseSequenceNumber(42)).toBe(42);
    expect(parseSequenceNumber("0")).toBe(0);
  });

  it("rejects unusable sequence values", () => {
    expect(parseSequenceNumber("not-a-number")).toBeNull();
    expect(parseSequenceNumber("12.5")).toBeNull();
    expect(parseSequenceNumber(null)).toBeNull();
    expect(parseSequenceNumber(undefined)).toBeNull();
    expect(parseSequenceNumber("-1")).toBeNull();
  });

  it("normalises Horizon account records into snapshots", () => {
    const snapshot = buildSequenceSnapshot(ACCOUNT, { sequence: "7" });
    expect(snapshot).toMatchObject({
      accountId: ACCOUNT,
      sequence: "7",
      sequenceNumber: 7,
    });
    expect(typeof snapshot.fetchedAt).toBe("string");
  });

  it("throws a typed failure when the sequence value is unusable", () => {
    try {
      buildSequenceSnapshot(ACCOUNT, { sequence: "garbage" });
      throw new Error("expected buildSequenceSnapshot to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(AccountSequenceUnavailableError);
      expect((error as AccountSequenceUnavailableError).code).toBe("sequence_fetch_failed");
      expect((error as AccountSequenceUnavailableError).retryable).toBe(true);
    }
  });
});

describe("Stale sequence detection", () => {
  it("flags a sequence that no longer matches Horizon", () => {
    expect(
      detectStaleSequence({ expectedSequence: "10", latestSequence: "11" }),
    ).toMatchObject({ stale: true, expected: 10, latest: 11 });
  });

  it("treats matching sequences as fresh", () => {
    expect(
      detectStaleSequence({ expectedSequence: 10, latestSequence: "10" }).stale,
    ).toBe(false);
  });

  it("isSnapshotFresh honours the TTL window", () => {
    const snapshot = buildSequenceSnapshot(ACCOUNT, { sequence: "1" }, new Date("2026-01-01T00:00:00Z"));
    expect(isSnapshotFresh(snapshot, new Date("2026-01-01T00:00:04Z"))).toBe(true);
    expect(isSnapshotFresh(snapshot, new Date("2026-01-01T00:00:06Z"))).toBe(false);
  });
});

describe("classifySequenceError", () => {
  it("recognises tx_bad_seq result codes as sequence conflicts", () => {
    const failure = classifySequenceError(badSeqError());
    expect(failure).not.toBeNull();
    expect(failure).toMatchObject({
      code: "sequence_conflict",
      retryable: true,
      requiresSequenceRefresh: true,
    });
    expect(failure?.message).toContain("sequence number");
  });

  it("recognises Horizon sequence mismatch wording", () => {
    const failure = classifySequenceError(
      Object.assign(new Error("The transaction sequence number mismatch occurred"), {}),
    );
    expect(failure?.code).toBe("sequence_conflict");
  });

  it("ignores unrelated errors", () => {
    expect(classifySequenceError(notFoundError())).toBeNull();
    expect(classifySequenceError(timeoutError())).toBeNull();
    expect(classifySequenceError(null)).toBeNull();
  });
});

describe("fetchLatestAccountSequence", () => {
  it("returns the latest sequence snapshot from Horizon", async () => {
    const loadAccount = vi.fn().mockResolvedValue({ sequence: "128" });
    const snapshot = await fetchLatestAccountSequence({ accountId: ACCOUNT, loadAccount });
    expect(loadAccount).toHaveBeenCalledWith(ACCOUNT);
    expect(snapshot.sequenceNumber).toBe(128);
  });

  it("maps a missing account to a non-retryable typed failure", async () => {
    const loadAccount = vi.fn().mockRejectedValue(notFoundError());
    await expect(
      fetchLatestAccountSequence({ accountId: ACCOUNT, loadAccount }),
    ).rejects.toMatchObject({ code: "account_not_found", retryable: false });
    expect(loadAccount).toHaveBeenCalledTimes(1);
  });

  it("maps load timeouts to a retryable typed failure", async () => {
    const loadAccount = vi.fn().mockRejectedValue(timeoutError());
    await expect(
      fetchLatestAccountSequence({ accountId: ACCOUNT, loadAccount }),
    ).rejects.toMatchObject({ code: "timeout", retryable: true });
  });
});

describe("AccountSequenceCoordinator", () => {
  function coordinatorWith(sequence: string, now: () => Date = () => new Date()) {
    const loadAccount = vi.fn().mockResolvedValue({ sequence });
    return {
      loadAccount,
      coordinator: new AccountSequenceCoordinator({ loadAccount, now, cacheTtlMs: 60_000 }),
    };
  }

  it("hands distinct sequences to concurrent builds", async () => {
    const { coordinator } = coordinatorWith("100");
    const first = await coordinator.reserve(ACCOUNT);
    const second = await coordinator.reserve(ACCOUNT);

    expect(first.sequence).toBe("100");
    expect(second.sequence).toBe("101");
  });

  it("advances the local view when a build is committed", async () => {
    const { coordinator } = coordinatorWith("200");
    const first = await coordinator.reserve(ACCOUNT);
    first.commit();

    const second = await coordinator.reserve(ACCOUNT);
    expect(second.sequence).toBe("201");
  });

  it("releases a reservation on rollback", async () => {
    const { coordinator } = coordinatorWith("300");
    const first = await coordinator.reserve(ACCOUNT);
    first.rollback();

    const second = await coordinator.reserve(ACCOUNT);
    expect(second.sequence).toBe("300");
  });

  it("invalidation forces a fresh Horizon read", async () => {
    const { coordinator, loadAccount } = coordinatorWith("400");
    await coordinator.reserve(ACCOUNT);
    expect(loadAccount).toHaveBeenCalledTimes(1);

    coordinator.invalidate(ACCOUNT);
    await coordinator.reserve(ACCOUNT);
    expect(loadAccount).toHaveBeenCalledTimes(2);
  });

  it("reports stale sequences when refreshing after a conflict", async () => {
    const loadAccount = vi.fn()
      .mockResolvedValueOnce({ sequence: "500" })
      .mockResolvedValueOnce({ sequence: "503" });
    const coordinator = new AccountSequenceCoordinator({ loadAccount, cacheTtlMs: 60_000 });

    const reservation = await coordinator.reserve(ACCOUNT);
    expect(reservation.sequence).toBe("500");

    const { snapshot, stale } = await coordinator.refreshAfterConflict({
      accountId: ACCOUNT,
      previousSequence: reservation.sequence,
    });
    expect(stale).toBe(true);
    expect(snapshot.sequence).toBe("503");

    const retried = await coordinator.reserve(ACCOUNT);
    expect(retried.sequence).toBe("503");
  });

  it("adapts a Horizon server into an account loader", async () => {
    const server = { loadAccount: vi.fn().mockResolvedValue({ sequence: "9" }) };
    const loader = createHorizonAccountLoader(server as never);
    await expect(loader(ACCOUNT)).resolves.toMatchObject({ sequence: "9" });
    expect(server.loadAccount).toHaveBeenCalledWith(ACCOUNT);
  });
});
