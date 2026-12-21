/**
 * Stellar account sequence management.
 *
 * Centralises every sequence-related concern for transaction preparation:
 *  - fetching the latest sequence before a transaction is built,
 *  - detecting stale sequence values,
 *  - classifying sequence-conflict failures (Horizon `tx_bad_seq`),
 *  - refreshing account state when a conflict occurs,
 *  - handing out distinct sequences to concurrent submissions so parallel
 *    builders never sign two transactions with the same sequence number.
 *
 * The module is transport agnostic: Horizon access is injected through an
 * `AccountLoader`, which keeps the logic unit-testable and reusable for
 * wallet, escrow, payment, and dispute workflows.
 */

import { logBlockchainOperation } from "./logger";

export type HorizonAccountRecord = {
  account_id?: string;
  id?: string;
  sequence: string | number;
};

export type AccountLoader = (accountId: string) => Promise<HorizonAccountRecord>;

export type SequenceFailureCode =
  | "account_not_found"
  | "sequence_fetch_failed"
  | "timeout"
  | "stale_sequence"
  | "sequence_conflict";

export interface SequenceFailure {
  code: SequenceFailureCode;
  message: string;
  retryable: boolean;
  /** True when the account state must be reloaded before building again. */
  requiresSequenceRefresh: boolean;
  diagnostics: Record<string, unknown>;
}

export interface AccountSequenceSnapshot {
  accountId: string;
  sequence: string;
  sequenceNumber: number;
  fetchedAt: string;
}

export class SequenceConflictError extends Error {
  readonly code = "sequence_conflict" as const;
  readonly requiresSequenceRefresh = true;
  readonly diagnostics: Record<string, unknown>;

  constructor(message: string, diagnostics: Record<string, unknown> = {}) {
    super(message);
    this.name = "SequenceConflictError";
    this.diagnostics = diagnostics;
  }
}

export class AccountSequenceUnavailableError extends Error {
  readonly code: SequenceFailureCode;
  readonly retryable: boolean;
  readonly diagnostics: Record<string, unknown>;

  constructor(failure: SequenceFailure) {
    super(failure.message);
    this.name = "AccountSequenceUnavailableError";
    this.code = failure.code;
    this.retryable = failure.retryable;
    this.diagnostics = failure.diagnostics;
  }
}

function errorStatus(error: unknown): number | null {
  const candidate = error as { response?: { status?: number }; status?: number } | null;
  return candidate?.response?.status ?? candidate?.status ?? null;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : "Unknown error";
}

function errorName(error: unknown): string {
  return (error as { name?: string } | null)?.name || "UnknownError";
}

function isAccountMissing(error: unknown): boolean {
  const status = errorStatus(error);
  const message = errorMessage(error).toLowerCase();
  const name = errorName(error).toLowerCase();
  return (
    status === 404 ||
    name.includes("notfound") ||
    message.includes("404") ||
    message.includes("resource missing") ||
    message.includes("not found")
  );
}

function isTimedOut(error: unknown): boolean {
  const message = errorMessage(error).toLowerCase();
  const name = errorName(error).toLowerCase();
  return message.includes("timeout") || name.includes("timeout");
}

/** Parses a Horizon sequence value into a JS number, or null when unusable. */
export function parseSequenceNumber(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 0 ? value : null;
  }
  const raw = String(value).trim();
  if (!/^\d+$/.test(raw)) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

/** Normalises a Horizon account record into a sequence snapshot. */
export function buildSequenceSnapshot(
  accountId: string,
  record: HorizonAccountRecord,
  now: Date = new Date(),
): AccountSequenceSnapshot {
  const sequenceNumber = parseSequenceNumber(record.sequence);
  if (sequenceNumber === null) {
    throw new AccountSequenceUnavailableError({
      code: "sequence_fetch_failed",
      message: "Horizon returned an unusable account sequence value.",
      retryable: true,
      requiresSequenceRefresh: true,
      diagnostics: { accountId, sequence: record.sequence },
    });
  }
  return {
    accountId,
    sequence: String(sequenceNumber),
    sequenceNumber,
    fetchedAt: now.toISOString(),
  };
}

/**
 * Detects a stale sequence: the value we hold no longer matches the latest
 * sequence reported by Horizon (e.g. another transaction landed in between).
 */
export function detectStaleSequence({
  expectedSequence,
  latestSequence,
}: {
  expectedSequence: string | number;
  latestSequence: string | number;
}): { stale: boolean; expected: number | null; latest: number | null } {
  const expected = parseSequenceNumber(expectedSequence);
  const latest = parseSequenceNumber(latestSequence);
  return {
    stale: expected !== null && latest !== null && expected !== latest,
    expected,
    latest,
  };
}

/** True when the cached snapshot is still within its freshness window. */
export function isSnapshotFresh(
  snapshot: AccountSequenceSnapshot,
  now: Date = new Date(),
  ttlMs = DEFAULT_SEQUENCE_CACHE_TTL_MS,
): boolean {
  const fetchedAt = new Date(snapshot.fetchedAt).getTime();
  if (!Number.isFinite(fetchedAt)) return false;
  return now.getTime() - fetchedAt < ttlMs;
}

export const DEFAULT_SEQUENCE_CACHE_TTL_MS = 5_000;

/**
 * Classifies a sequence-related failure from Horizon or the Stellar SDK.
 *
 * `tx_bad_seq` (and Horizon's "Transaction Sequence Number Mismatch") mean the
 * network definitively rejected the transaction, so retrying is safe once the
 * account sequence has been refreshed and the transaction rebuilt.
 */
export function classifySequenceError(error: unknown): SequenceFailure | null {
  if (!error) return null;

  const message = errorMessage(error);
  const lowered = message.toLowerCase();
  const name = errorName(error);
  const candidate = error as {
    extras?: { result_codes?: { transaction?: string | string[]; operations?: string[] } };
    response?: { data?: { extras?: { result_codes?: { transaction?: string | string[] } } } };
  } | null;

  const resultCode = candidate?.extras?.result_codes?.transaction
    ?? candidate?.response?.data?.extras?.result_codes?.transaction
    ?? null;
  const resultCodeText = Array.isArray(resultCode)
    ? resultCode.join(",")
    : (resultCode ?? "");

  const combined = `${lowered} ${String(resultCodeText).toLowerCase()}`;

  const isSequenceConflict =
    combined.includes("tx_bad_seq") ||
    combined.includes("sequence number mismatch") ||
    (lowered.includes("sequence") && lowered.includes("conflict"));

  if (isSequenceConflict) {
    return {
      code: "sequence_conflict",
      message:
        "The transaction was rejected because its sequence number no longer matches the account. " +
        "Refresh the account sequence and rebuild the transaction before retrying.",
      retryable: true,
      requiresSequenceRefresh: true,
      diagnostics: {
        errorType: name,
        resultCode: resultCodeText || null,
        rawMessage: message,
      },
    };
  }

  return null;
}

/**
 * Fetches the latest account sequence directly from Horizon.
 * Never reads a cache: use this when preparing a transaction or after a
 * sequence conflict.
 */
export async function fetchLatestAccountSequence({
  accountId,
  loadAccount,
  now = new Date(),
  correlationId,
}: {
  accountId: string;
  loadAccount: AccountLoader;
  now?: Date;
  correlationId?: string;
}): Promise<AccountSequenceSnapshot> {
  try {
    const record = await loadAccount(accountId);
    const snapshot = buildSequenceSnapshot(accountId, record, now);
    logBlockchainOperation(
      "info",
      "Fetched latest Stellar account sequence",
      {
        accountId,
        sequence: snapshot.sequence,
        fetchedAt: snapshot.fetchedAt,
      },
      correlationId,
    );
    return snapshot;
  } catch (error) {
    const failure: SequenceFailure = isAccountMissing(error)
      ? {
          code: "account_not_found",
          message: "Stellar source account not found. The account may need funding.",
          retryable: false,
          requiresSequenceRefresh: false,
          diagnostics: { accountId, errorType: errorName(error) },
        }
      : isTimedOut(error)
        ? {
            code: "timeout",
            message: "Timed out while loading the Stellar account sequence.",
            retryable: true,
            requiresSequenceRefresh: true,
            diagnostics: { accountId, errorType: errorName(error) },
          }
        : {
            code: "sequence_fetch_failed",
            message: "Failed to load the Stellar account sequence.",
            retryable: true,
            requiresSequenceRefresh: true,
            diagnostics: {
              accountId,
              errorType: errorName(error),
              rawMessage: errorMessage(error),
            },
          };

    logBlockchainOperation(
      "warn",
      "Failed to load latest Stellar account sequence",
      { accountId, failureCode: failure.code, diagnostics: failure.diagnostics },
      correlationId,
    );
    throw new AccountSequenceUnavailableError(failure);
  }
}

export interface SequenceReservation {
  accountId: string;
  /** Sequence number the transaction envelope must be built with. */
  sequence: string;
  sequenceNumber: number;
  snapshot: AccountSequenceSnapshot;
  /** Called when the built transaction has been handed to the network. */
  commit: () => void;
  /** Called when the transaction was rejected before submission. */
  rollback: () => void;
}

export interface AccountSequenceCoordinatorOptions {
  loadAccount: AccountLoader;
  /** How long a fetched snapshot may be reused. Default 5 seconds. */
  cacheTtlMs?: number;
  now?: () => Date;
}

/**
 * Hands out account sequences for transaction construction.
 *
 * Concurrent submissions against the same account receive distinct sequence
 * numbers (latest, latest+1, latest+2, …) so two in-flight builders never sign
 * envelopes that consume the same sequence. Reservations are rolled back when
 * a build is abandoned, and the snapshot cache is invalidated whenever a
 * sequence conflict proves our view of the account is stale.
 */
export class AccountSequenceCoordinator {
  private readonly snapshots = new Map<string, AccountSequenceSnapshot>();
  /** Transactions currently being built against the cached snapshot. */
  private readonly inFlightBuilds = new Map<string, number>();
  private readonly loadAccount: AccountLoader;
  private readonly cacheTtlMs: number;
  private readonly now: () => Date;

  constructor(options: AccountSequenceCoordinatorOptions) {
    this.loadAccount = options.loadAccount;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_SEQUENCE_CACHE_TTL_MS;
    this.now = options.now ?? (() => new Date());
  }

  /** Drops cached account state, forcing the next read to hit Horizon. */
  invalidate(accountId: string): void {
    this.snapshots.delete(accountId);
    this.inFlightBuilds.set(accountId, 0);
  }

  /** Seeds the cache with a snapshot fetched by the caller. */
  adopt(accountId: string, snapshot: AccountSequenceSnapshot): void {
    this.snapshots.set(accountId, snapshot);
    if (!this.inFlightBuilds.has(accountId)) {
      this.inFlightBuilds.set(accountId, 0);
    }
  }

  /** Reloads the account state from Horizon, refreshing the cache. */
  async refresh(
    accountId: string,
    correlationId?: string,
  ): Promise<AccountSequenceSnapshot> {
    const snapshot = await fetchLatestAccountSequence({
      accountId,
      loadAccount: this.loadAccount,
      now: this.now(),
      correlationId,
    });
    this.snapshots.set(accountId, snapshot);
    return snapshot;
  }

  /** Returns the freshest snapshot, reloading when the cache went stale. */
  async latest(accountId: string, correlationId?: string): Promise<AccountSequenceSnapshot> {
    const cached = this.snapshots.get(accountId);
    if (cached && isSnapshotFresh(cached, this.now(), this.cacheTtlMs)) {
      return cached;
    }
    return this.refresh(accountId, correlationId);
  }

  /**
   * Reserves the next usable sequence for a transaction build.
   * The returned sequence is safe to embed in a transaction envelope even while
   * other submissions for the same account are in flight: each concurrent
   * build receives snapshot + its position among the in-flight builds.
   */
  async reserve(
    accountId: string,
    correlationId?: string,
  ): Promise<SequenceReservation> {
    const snapshot = await this.latest(accountId, correlationId);
    const inFlight = this.inFlightBuilds.get(accountId) ?? 0;
    const sequenceNumber = snapshot.sequenceNumber + inFlight;
    this.inFlightBuilds.set(accountId, inFlight + 1);

    const reservation: SequenceReservation = {
      accountId,
      sequence: String(sequenceNumber),
      sequenceNumber,
      snapshot,
      commit: () => {
        // The sequence is consumed on-chain: advance the local view so the
        // next build never signs an envelope with the same sequence.
        const current = this.snapshots.get(accountId);
        if (current && current.sequenceNumber <= sequenceNumber) {
          this.snapshots.set(accountId, {
            ...current,
            sequenceNumber: sequenceNumber + 1,
            sequence: String(sequenceNumber + 1),
          });
        }
        this.releaseInFlight(accountId);
      },
      rollback: () => {
        this.releaseInFlight(accountId);
      },
    };

    logBlockchainOperation(
      "info",
      "Reserved Stellar account sequence for transaction build",
      {
        accountId,
        sequence: reservation.sequence,
        inFlightBuilds: inFlight,
        fetchedAt: snapshot.fetchedAt,
      },
      correlationId,
    );

    return reservation;
  }

  private releaseInFlight(accountId: string): void {
    const current = this.inFlightBuilds.get(accountId) ?? 0;
    this.inFlightBuilds.set(accountId, Math.max(0, current - 1));
  }

  /**
   * Recovery helper: reloads the account and reports whether the sequence we
   * previously used had gone stale. Call after a `tx_bad_seq` rejection.
   */
  async refreshAfterConflict({
    accountId,
    previousSequence,
    correlationId,
  }: {
    accountId: string;
    previousSequence: string | number;
    correlationId?: string;
  }): Promise<{ snapshot: AccountSequenceSnapshot; stale: boolean }> {
    // A conflict proves our cached view (and any reservations based on it) are
    // stale, so drop them before reloading from Horizon.
    this.invalidate(accountId);
    const snapshot = await this.refresh(accountId, correlationId);
    const staleness = detectStaleSequence({
      expectedSequence: previousSequence,
      latestSequence: snapshot.sequence,
    });
    logBlockchainOperation(
      "warn",
      "Refreshed Stellar account sequence after sequence conflict",
      {
        accountId,
        previousSequence: String(previousSequence),
        latestSequence: snapshot.sequence,
        staleSequenceDetected: staleness.stale,
      },
      correlationId,
    );
    return { snapshot, stale: staleness.stale };
  }
}

/** Adapts a Stellar SDK Horizon server into an AccountLoader. */
export function createHorizonAccountLoader(server: {
  loadAccount: (accountId: string) => Promise<HorizonAccountRecord>;
}): AccountLoader {
  return (accountId: string) => server.loadAccount(accountId);
}
