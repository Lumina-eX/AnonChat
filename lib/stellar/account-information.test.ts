import { beforeEach, describe, expect, it, vi } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { getStellarAccountInformation } from "./account-information";

const { config, loadAccount, serverOptions } = vi.hoisted(() => ({
  config: {
    environment: "testnet" as "testnet" | "mainnet",
    horizonUrl: "https://horizon-testnet.stellar.org",
    transactionTimeoutMs: 5000,
  },
  loadAccount: vi.fn(),
  serverOptions: vi.fn(),
}));

vi.mock("./network-config", () => ({
  resolveNetworkConfig: () => ({ ...config }),
}));

vi.mock("@/lib/blockchain/logger", () => ({
  logBlockchainOperation: vi.fn(),
}));

vi.mock("@stellar/stellar-sdk", async () => {
  const actual = await vi.importActual<typeof import("@stellar/stellar-sdk")>(
    "@stellar/stellar-sdk",
  );
  return {
    ...actual,
    Horizon: {
      ...actual.Horizon,
      Server: class {
        constructor(_url: string, options: unknown) {
          serverOptions(options);
        }
        loadAccount(...args: unknown[]) {
          return loadAccount(...args);
        }
      },
    },
  };
});

const PUBLIC_KEY = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

const accountRecord = {
  sequence: "12345",
  balances: [
    { asset_type: "native", balance: "15.0000000" },
    {
      asset_type: "credit_alphanum4",
      asset_code: "USD",
      asset_issuer: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
      balance: "3.5000000",
    },
    { asset_type: "liquidity_pool_shares", balance: "1.0000000" },
  ],
  signers: [{ key: PUBLIC_KEY, weight: 1, type: "ed25519_public_key" }],
  thresholds: { low_threshold: 1, med_threshold: 2, high_threshold: 3 },
  subentry_count: 1,
  home_domain: "anonchat.example",
  last_modified_ledger: 200,
  flags: {
    auth_required: true,
    auth_revocable: false,
    auth_immutable: false,
    auth_clawback_enabled: false,
  },
};

describe("Stellar account information service", () => {
  beforeEach(() => {
    vi.useRealTimers();
    config.environment = "testnet";
    config.horizonUrl = "https://horizon-testnet.stellar.org";
    config.transactionTimeoutMs = 5000;
    loadAccount.mockReset();
    serverOptions.mockReset();
  });

  it("validates the key and normalizes account information from Horizon", async () => {
    loadAccount.mockResolvedValue(accountRecord);

    const result = await getStellarAccountInformation(PUBLIC_KEY);

    expect(result).toEqual({
      status: "active",
      account: {
        publicKey: PUBLIC_KEY,
        network: "testnet",
        sequence: "12345",
        balances: [
          { asset: "XLM", assetType: "native", amount: "15.0000000" },
          {
            asset: "USD",
            assetType: "credit_alphanum4",
            amount: "3.5000000",
            assetCode: "USD",
            assetIssuer: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
          },
        ],
        signers: [{ key: PUBLIC_KEY, weight: 1, type: "ed25519_public_key" }],
        thresholds: { low: 1, medium: 2, high: 3 },
        subentryCount: 1,
        homeDomain: "anonchat.example",
        lastModifiedLedger: 200,
        flags: {
          authRequired: true,
          authRevocable: false,
          authImmutable: false,
          authClawbackEnabled: false,
        },
      },
    });
    expect(serverOptions).toHaveBeenCalledWith({ timeout: 5000 });
    expect(loadAccount).toHaveBeenCalledTimes(1);
    expect(loadAccount).toHaveBeenCalledWith(PUBLIC_KEY);
    expect(result.status === "active" && "createdAt" in result.account).toBe(false);
  });

  it("rejects malformed keys before making a Horizon request", async () => {
    await expect(getStellarAccountInformation("not-a-public-key")).rejects.toMatchObject({
      code: "invalid_public_key",
      retryable: false,
    });
    expect(loadAccount).not.toHaveBeenCalled();
  });

  it("returns an inactive domain state for an unfunded account", async () => {
    const publicKey = Keypair.random().publicKey();
    loadAccount.mockRejectedValue(Object.assign(new Error("Not Found"), {
      response: { status: 404 },
    }));

    await expect(getStellarAccountInformation(publicKey)).resolves.toEqual({
      status: "inactive",
      publicKey,
      network: "testnet",
    });
  });

  it("uses separate cache entries for different networks", async () => {
    const publicKey = Keypair.random().publicKey();
    loadAccount.mockResolvedValue(accountRecord);
    await getStellarAccountInformation(publicKey);

    config.environment = "mainnet";
    config.horizonUrl = "https://horizon.stellar.org";
    const mainnetResult = await getStellarAccountInformation(publicKey);

    expect(loadAccount).toHaveBeenCalledTimes(2);
    expect(mainnetResult.status === "active" && mainnetResult.account.network).toBe("mainnet");
  });

  it("caches results until their 30-second expiration", async () => {
    vi.useFakeTimers();
    const publicKey = Keypair.random().publicKey();
    loadAccount.mockResolvedValue(accountRecord);

    await getStellarAccountInformation(publicKey);
    await getStellarAccountInformation(publicKey);
    expect(loadAccount).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(30_001);
    await getStellarAccountInformation(publicKey);
    expect(loadAccount).toHaveBeenCalledTimes(2);
  });

  it("returns actionable retryable errors for timeouts and rate limits", async () => {
    vi.useFakeTimers();
    const publicKey = Keypair.random().publicKey();
    loadAccount
      .mockResolvedValueOnce(accountRecord)
      .mockRejectedValueOnce(new Error("Request timed out"))
      .mockRejectedValueOnce(Object.assign(new Error("Too many requests"), {
        response: { status: 429 },
      }));

    await getStellarAccountInformation(publicKey);
    await vi.advanceTimersByTimeAsync(30_001);
    await expect(getStellarAccountInformation(publicKey)).rejects.toMatchObject({
      code: "timeout",
      retryable: true,
    });

    await expect(getStellarAccountInformation(publicKey)).rejects.toMatchObject({
      code: "rate_limited",
      retryable: true,
      statusCode: 429,
    });
    expect(loadAccount).toHaveBeenCalledTimes(3);
  });
});
