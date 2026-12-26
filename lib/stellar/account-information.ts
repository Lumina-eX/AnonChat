import { Horizon } from "@stellar/stellar-sdk";
import { isValidStellarAddress } from "@/lib/utils/stellar-address";
import { logBlockchainOperation } from "@/lib/blockchain/logger";
import {
  resolveNetworkConfig,
  type StellarEnvironment,
} from "./network-config";

const ACCOUNT_INFO_CACHE_TTL_MS = 30_000;
const ACCOUNT_INFO_CACHE_MAX_ENTRIES = 500;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export interface StellarAccountBalance {
  asset: string;
  assetType: string;
  amount: string;
  assetCode?: string;
  assetIssuer?: string;
}

export interface StellarAccountSigner {
  key: string;
  weight: number;
  type?: string;
}

export interface StellarAccountInformation {
  publicKey: string;
  network: StellarEnvironment;
  sequence: string;
  balances: StellarAccountBalance[];
  signers: StellarAccountSigner[];
  thresholds: {
    low: number;
    medium: number;
    high: number;
  };
  subentryCount: number;
  homeDomain: string | null;
  lastModifiedLedger: number | null;
  flags: {
    authRequired: boolean;
    authRevocable: boolean;
    authImmutable: boolean;
    authClawbackEnabled: boolean;
  };
}

export type StellarAccountInformationResult =
  | { status: "active"; account: StellarAccountInformation }
  | { status: "inactive"; publicKey: string; network: StellarEnvironment };

export type StellarAccountInformationErrorCode =
  | "invalid_public_key"
  | "configuration_unavailable"
  | "timeout"
  | "rate_limited"
  | "horizon_unavailable"
  | "horizon_error";

export class StellarAccountInformationError extends Error {
  readonly retryable: boolean;
  readonly statusCode?: number;

  constructor(
    readonly code: StellarAccountInformationErrorCode,
    message: string,
    options: { retryable?: boolean; statusCode?: number } = {},
  ) {
    super(message);
    this.name = "StellarAccountInformationError";
    this.retryable = options.retryable ?? false;
    this.statusCode = options.statusCode;
  }
}

interface CachedAccountInformation {
  result: StellarAccountInformationResult;
  expiresAt: number;
}

interface HorizonAccountRecord {
  sequence: string;
  balances: Array<{
    asset_type: string;
    balance: string;
    asset_code?: string;
    asset_issuer?: string;
  }>;
  signers: Array<{ key: string; weight: number; type?: string }>;
  thresholds: {
    low_threshold: number;
    med_threshold: number;
    high_threshold: number;
  };
  subentry_count: number;
  home_domain?: string;
  last_modified_ledger?: number;
  flags?: {
    auth_required?: boolean;
    auth_revocable?: boolean;
    auth_immutable?: boolean;
    auth_clawback_enabled?: boolean;
  };
}

const accountInformationCache = new Map<string, CachedAccountInformation>();

function readStatusCode(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const candidate = error as {
    status?: unknown;
    response?: { status?: unknown; statusCode?: unknown };
  };
  const status =
    candidate.response?.status ??
    candidate.response?.statusCode ??
    candidate.status;
  return typeof status === "number" ? status : undefined;
}

function errorText(error: unknown): string {
  if (typeof error !== "object" || error === null) return "";
  const candidate = error as { name?: unknown; message?: unknown };
  return `${typeof candidate.name === "string" ? candidate.name : ""} ${
    typeof candidate.message === "string" ? candidate.message : ""
  }`.toLowerCase();
}

function isNotFound(error: unknown, statusCode?: number): boolean {
  return (
    statusCode === 404 ||
    errorText(error).includes("notfound") ||
    errorText(error).includes("resource missing")
  );
}

function getCacheKey(
  network: StellarEnvironment,
  horizonUrl: string,
  publicKey: string,
): string {
  return `${network}:${horizonUrl}:${publicKey}`;
}

function getCachedResult(key: string): StellarAccountInformationResult | null {
  const cached = accountInformationCache.get(key);
  if (!cached) return null;
  if (cached.expiresAt <= Date.now()) {
    accountInformationCache.delete(key);
    return null;
  }

  accountInformationCache.delete(key);
  accountInformationCache.set(key, cached);
  return cached.result;
}

function cacheResult(key: string, result: StellarAccountInformationResult): void {
  for (const [cachedKey, cached] of accountInformationCache) {
    if (cached.expiresAt <= Date.now()) accountInformationCache.delete(cachedKey);
  }

  if (accountInformationCache.has(key)) accountInformationCache.delete(key);
  while (accountInformationCache.size >= ACCOUNT_INFO_CACHE_MAX_ENTRIES) {
    const oldestKey = accountInformationCache.keys().next().value;
    if (oldestKey === undefined) break;
    accountInformationCache.delete(oldestKey);
  }

  accountInformationCache.set(key, {
    result,
    expiresAt: Date.now() + ACCOUNT_INFO_CACHE_TTL_MS,
  });
}

function normalizeAccount(
  publicKey: string,
  network: StellarEnvironment,
  account: HorizonAccountRecord,
): StellarAccountInformation {
  return {
    publicKey,
    network,
    sequence: account.sequence,
    balances: account.balances
      .filter((balance) => balance.asset_type !== "liquidity_pool_shares")
      .map((balance) => ({
        asset: balance.asset_type === "native" ? "XLM" : balance.asset_code || balance.asset_type,
        assetType: balance.asset_type,
        amount: balance.balance,
        ...(balance.asset_code ? { assetCode: balance.asset_code } : {}),
        ...(balance.asset_issuer ? { assetIssuer: balance.asset_issuer } : {}),
      })),
    signers: account.signers.map((signer) => ({
      key: signer.key,
      weight: signer.weight,
      ...(signer.type ? { type: signer.type } : {}),
    })),
    thresholds: {
      low: account.thresholds.low_threshold,
      medium: account.thresholds.med_threshold,
      high: account.thresholds.high_threshold,
    },
    subentryCount: account.subentry_count,
    homeDomain: account.home_domain || null,
    lastModifiedLedger: account.last_modified_ledger ?? null,
    flags: {
      authRequired: account.flags?.auth_required ?? false,
      authRevocable: account.flags?.auth_revocable ?? false,
      authImmutable: account.flags?.auth_immutable ?? false,
      authClawbackEnabled: account.flags?.auth_clawback_enabled ?? false,
    },
  };
}

function mapHorizonError(error: unknown, statusCode?: number): StellarAccountInformationError {
  const text = errorText(error);
  if (
    text.includes("timeout") ||
    text.includes("timed out") ||
    text.includes("timeouterror")
  ) {
    return new StellarAccountInformationError(
      "timeout",
      "The Horizon account request timed out. Please retry.",
      { retryable: true, statusCode },
    );
  }
  if (statusCode === 429 || text.includes("rate limit")) {
    return new StellarAccountInformationError(
      "rate_limited",
      "Horizon is rate limiting account requests. Please retry shortly.",
      { retryable: true, statusCode },
    );
  }
  if (
    statusCode === 408 ||
    (statusCode !== undefined && statusCode >= 500) ||
    text.includes("network") ||
    text.includes("fetch failed") ||
    text.includes("econn") ||
    text.includes("enotfound") ||
    text.includes("socket")
  ) {
    return new StellarAccountInformationError(
      "horizon_unavailable",
      "Horizon is temporarily unavailable. Please retry.",
      { retryable: true, statusCode },
    );
  }
  return new StellarAccountInformationError(
    "horizon_error",
    "Horizon could not retrieve this account.",
    { statusCode },
  );
}

/**
 * Retrieves normalized information for a valid Stellar public key.
 * Active and unfunded accounts are returned as domain states; Horizon failures
 * throw StellarAccountInformationError. Successful states are cached for 30s
 * in a process-local LRU cache capped at 500 network/endpoint/key entries.
 */
export async function getStellarAccountInformation(
  publicKey: string,
): Promise<StellarAccountInformationResult> {
  if (!isValidStellarAddress(publicKey)) {
    throw new StellarAccountInformationError(
      "invalid_public_key",
      "A valid Stellar public key is required.",
    );
  }

  const config = resolveNetworkConfig();
  if (!config) {
    throw new StellarAccountInformationError(
      "configuration_unavailable",
      "Stellar network configuration is unavailable.",
    );
  }

  const cacheKey = getCacheKey(config.environment, config.horizonUrl, publicKey);
  const cached = getCachedResult(cacheKey);
  if (cached) return cached;

  try {
    const server = new Horizon.Server(config.horizonUrl, {
      timeout:
        config.transactionTimeoutMs > 0
          ? config.transactionTimeoutMs
          : DEFAULT_REQUEST_TIMEOUT_MS,
    });
    const record = await server.loadAccount(publicKey);
    const result: StellarAccountInformationResult = {
      status: "active",
      account: normalizeAccount(publicKey, config.environment, record),
    };
    cacheResult(cacheKey, result);
    return result;
  } catch (error) {
    const statusCode = readStatusCode(error);
    if (isNotFound(error, statusCode)) {
      const result: StellarAccountInformationResult = {
        status: "inactive",
        publicKey,
        network: config.environment,
      };
      cacheResult(cacheKey, result);
      return result;
    }

    const mappedError = mapHorizonError(error, statusCode);
    logBlockchainOperation("warn", "Stellar account information request failed", {
      network: config.environment,
      errorCode: mappedError.code,
      retryable: mappedError.retryable,
      statusCode: mappedError.statusCode,
    });
    throw mappedError;
  }
}
