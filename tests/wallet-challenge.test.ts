import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as StellarSdk from "@stellar/stellar-sdk";
import { NextRequest } from "next/server";

vi.mock("@/lib/redis", () => ({ getRedisClient: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("@/lib/auth/session-store", () => ({ createSession: vi.fn() }));
vi.mock("@/lib/auth/password", () => ({
  deterministicPassword: vi.fn(async () => "test-password"),
}));
vi.mock("@/lib/auth/wallet-token-response", () => ({
  buildWalletAuthResponse: vi.fn(async (_wallet: string, body: unknown, status: number) =>
    Response.json(body, { status }),
  ),
}));

import { getRedisClient } from "@/lib/redis";
import { createClient } from "@/lib/supabase/server";
import { createSession } from "@/lib/auth/session-store";
import {
  clearChallengeState,
  consumeChallenge,
  consumeNonce,
  generateChallenge,
  verifyWalletSignature,
} from "@/lib/auth/stellar-verify";
import { getWalletChallengeConfig } from "@/lib/auth/wallet-challenge-config";
import { POST as walletLogin } from "@/app/api/auth/wallet-login/route";
import { POST as nonceRoute } from "@/app/api/auth/nonce/route";

const getRedisClientMock = vi.mocked(getRedisClient);
const createClientMock = vi.mocked(createClient);
const createSessionMock = vi.mocked(createSession);

const T0 = new Date("2026-12-20T12:00:00.000Z").getTime();
const CHALLENGE_REGEX = /^anonchat:v2:\d+:\d+:[0-9a-f-]{36}$/;

/**
 * In-memory stand-in for the Redis client. `eval` reproduces what the
 * consume Lua script does: return the previous value and, in the same step,
 * flip `"used":false` to `"used":true` while keeping the expiry.
 */
class FakeRedis {
  store = new Map<string, { value: string; expiresAt: number }>();
  lastEx: number | undefined;

  async set(key: string, value: string, opts?: { EX?: number }) {
    this.lastEx = opts?.EX;
    const expiresAt = opts?.EX ? Date.now() + opts.EX * 1000 : Infinity;
    this.store.set(key, { value, expiresAt });
    return "OK";
  }

  async get(key: string) {
    return this.read(key);
  }

  async eval(_script: string, opts: { keys: string[]; arguments?: string[] }) {
    const key = opts.keys[0];
    const raw = this.read(key);
    if (raw === null) return null;
    if (raw.includes('"used":false')) {
      const entry = this.store.get(key)!;
      entry.value = raw.replace('"used":false', '"used":true');
    }
    return raw;
  }

  private read(key: string): string | null {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (Date.now() >= entry.expiresAt) {
      this.store.delete(key);
      return null;
    }
    return entry.value;
  }
}

function sign(keypair: StellarSdk.Keypair, message: string): string {
  return keypair.sign(Buffer.from(message, "utf-8")).toString("hex");
}

function loginRequest(walletAddress: string, signature: string) {
  return new NextRequest("http://localhost/api/auth/wallet-login", {
    method: "POST",
    body: JSON.stringify({ walletAddress, signature }),
    headers: { "content-type": "application/json" },
  });
}

function resetEnv() {
  delete process.env.WALLET_CHALLENGE_TTL_SECONDS;
  delete process.env.WALLET_CHALLENGE_CLOCK_SKEW_SECONDS;
  delete process.env.REDIS_URL;
}

let fakeRedis: FakeRedis;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  resetEnv();
  clearChallengeState();
  vi.clearAllMocks();
  fakeRedis = new FakeRedis();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetEnv();
});

const stores = [
  { name: "in-memory store", useRedis: false },
  { name: "Redis store", useRedis: true },
] as const;

describe.each(stores)("wallet challenge ($name)", ({ useRedis }) => {
  beforeEach(() => {
    getRedisClientMock.mockResolvedValue(useRedis ? (fakeRedis as never) : null);
  });

  it("issues a challenge that consumes once and verifies with a real signature", async () => {
    const keypair = StellarSdk.Keypair.random();
    const wallet = keypair.publicKey();
    const issued = await generateChallenge(wallet);

    const result = await consumeChallenge(wallet);
    expect(result).toEqual({
      ok: true,
      challenge: issued.challenge,
      issuedAt: T0,
      expiresAt: T0 + 300_000,
    });
    expect(verifyWalletSignature(wallet, issued.challenge, sign(keypair, issued.challenge))).toBe(true);
  });

  it("uses the v2 format with server timestamps spanning the configured TTL", async () => {
    process.env.WALLET_CHALLENGE_TTL_SECONDS = "120";
    const wallet = StellarSdk.Keypair.random().publicKey();
    const issued = await generateChallenge(wallet);

    expect(issued.challenge).toMatch(CHALLENGE_REGEX);
    const [, , issuedAtMs, expiresAtMs] = issued.challenge.split(":");
    expect(Number(issuedAtMs)).toBe(T0);
    expect(Number(expiresAtMs) - Number(issuedAtMs)).toBe(120_000);
    expect(issued.issuedAt).toBe(new Date(T0).toISOString());
    expect(issued.expiresAt).toBe(new Date(T0 + 120_000).toISOString());
  });

  describe.each([
    { skewLabel: "default skew (30s)", skewEnv: undefined, skewMs: 30_000 },
    { skewLabel: "zero skew", skewEnv: "0", skewMs: 0 },
  ])("clock tolerance: $skewLabel", ({ skewEnv, skewMs }) => {
    beforeEach(() => {
      if (skewEnv !== undefined) process.env.WALLET_CHALLENGE_CLOCK_SKEW_SECONDS = skewEnv;
    });

    it("accepts a challenge exactly at expiresAt + skew", async () => {
      const wallet = StellarSdk.Keypair.random().publicKey();
      const issued = await generateChallenge(wallet);
      const expiresAt = Date.parse(issued.expiresAt);
      vi.setSystemTime(expiresAt + skewMs);

      const result = await consumeChallenge(wallet);
      expect(result.ok).toBe(true);
    });

    it("rejects a challenge one millisecond after expiresAt + skew as CHALLENGE_EXPIRED", async () => {
      const wallet = StellarSdk.Keypair.random().publicKey();
      const issued = await generateChallenge(wallet);
      const expiresAt = Date.parse(issued.expiresAt);
      vi.setSystemTime(expiresAt + skewMs + 1);

      expect(await consumeChallenge(wallet)).toEqual({ ok: false, code: "CHALLENGE_EXPIRED" });
      // An expired challenge is burned: it cannot be retried.
      expect(await consumeChallenge(wallet)).toEqual({ ok: false, code: "CHALLENGE_ALREADY_USED" });
    });

    it("accepts a challenge issued exactly skew ahead of the server clock", async () => {
      const wallet = StellarSdk.Keypair.random().publicKey();
      await generateChallenge(wallet);

      const result = await consumeChallenge(wallet, T0 - skewMs);
      expect(result.ok).toBe(true);
    });

    it("rejects a challenge issued beyond the skew as CHALLENGE_FUTURE_DATED", async () => {
      const wallet = StellarSdk.Keypair.random().publicKey();
      await generateChallenge(wallet);

      expect(await consumeChallenge(wallet, T0 - skewMs - 1)).toEqual({
        ok: false,
        code: "CHALLENGE_FUTURE_DATED",
      });
      // A future-dated challenge is burned too.
      expect(await consumeChallenge(wallet)).toEqual({ ok: false, code: "CHALLENGE_ALREADY_USED" });
    });
  });

  it("rejects a replayed challenge as CHALLENGE_ALREADY_USED", async () => {
    const wallet = StellarSdk.Keypair.random().publicKey();
    await generateChallenge(wallet);

    expect((await consumeChallenge(wallet)).ok).toBe(true);
    expect(await consumeChallenge(wallet)).toEqual({ ok: false, code: "CHALLENGE_ALREADY_USED" });
  });

  it("lets exactly one of two concurrent consumptions succeed", async () => {
    const wallet = StellarSdk.Keypair.random().publicKey();
    await generateChallenge(wallet);

    const results = await Promise.all([consumeChallenge(wallet), consumeChallenge(wallet)]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toEqual([
      { ok: false, code: "CHALLENGE_ALREADY_USED" },
    ]);
  });

  it("reports CHALLENGE_NOT_FOUND for a wallet without a challenge", async () => {
    const wallet = StellarSdk.Keypair.random().publicKey();
    expect(await consumeChallenge(wallet)).toEqual({ ok: false, code: "CHALLENGE_NOT_FOUND" });
  });

  it("does not verify a signature over another message or from another key", async () => {
    const keypair = StellarSdk.Keypair.random();
    const other = StellarSdk.Keypair.random();
    const wallet = keypair.publicKey();
    const issued = await generateChallenge(wallet);

    expect(verifyWalletSignature(wallet, issued.challenge, sign(keypair, `${issued.challenge}x`))).toBe(false);
    expect(verifyWalletSignature(wallet, issued.challenge, sign(other, issued.challenge))).toBe(false);
  });

  it("consumeNonce returns the challenge when valid and null otherwise", async () => {
    const wallet = StellarSdk.Keypair.random().publicKey();
    const issued = await generateChallenge(wallet);

    expect(await consumeNonce(wallet)).toBe(issued.challenge);
    expect(await consumeNonce(wallet)).toBeNull(); // already used

    const missing = StellarSdk.Keypair.random().publicKey();
    expect(await consumeNonce(missing)).toBeNull(); // not found

    const expiring = StellarSdk.Keypair.random().publicKey();
    await generateChallenge(expiring);
    vi.setSystemTime(T0 + 330_001);
    expect(await consumeNonce(expiring)).toBeNull(); // expired
  });

  it("replaces the previous challenge when a new one is requested", async () => {
    const wallet = StellarSdk.Keypair.random().publicKey();
    const first = await generateChallenge(wallet);
    vi.setSystemTime(T0 + 1);
    const second = await generateChallenge(wallet);

    const result = await consumeChallenge(wallet);
    expect(result.ok && result.challenge).toBe(second.challenge);
    expect(second.challenge).not.toBe(first.challenge);
  });
});

describe("wallet challenge (Redis store specifics)", () => {
  beforeEach(() => {
    getRedisClientMock.mockResolvedValue(fakeRedis as never);
  });

  it("keeps the key for TTL + skew + 60 seconds", async () => {
    await generateChallenge(StellarSdk.Keypair.random().publicKey());
    expect(fakeRedis.lastEx).toBe(300 + 30 + 60);
  });

  it("rejects a pre-v2 (v1) stored nonce as CHALLENGE_INVALID", async () => {
    const wallet = StellarSdk.Keypair.random().publicKey();
    await fakeRedis.set(`nonce:${wallet}`, `anonchat:${T0}:${crypto.randomUUID()}`, { EX: 300 });

    expect(await consumeChallenge(wallet)).toEqual({ ok: false, code: "CHALLENGE_INVALID" });
  });

  it("rejects a record whose v1-format text is stored as JSON as CHALLENGE_INVALID", async () => {
    const wallet = StellarSdk.Keypair.random().publicKey();
    const record = {
      challenge: `anonchat:${T0}:${crypto.randomUUID()}`,
      issuedAt: T0,
      expiresAt: T0 + 300_000,
      used: false,
    };
    await fakeRedis.set(`nonce:${wallet}`, JSON.stringify(record), { EX: 390 });

    expect(await consumeChallenge(wallet)).toEqual({ ok: false, code: "CHALLENGE_INVALID" });
  });

  it("rejects a record whose timestamps do not match the signed text as CHALLENGE_INVALID", async () => {
    const wallet = StellarSdk.Keypair.random().publicKey();
    const record = {
      challenge: `anonchat:v2:${T0}:${T0 + 300_000}:${crypto.randomUUID()}`,
      issuedAt: T0,
      expiresAt: T0 + 900_000, // tampered: longer than what was signed
      used: false,
    };
    await fakeRedis.set(`nonce:${wallet}`, JSON.stringify(record), { EX: 390 });

    expect(await consumeChallenge(wallet)).toEqual({ ok: false, code: "CHALLENGE_INVALID" });
  });

  it("reports CHALLENGE_ALREADY_USED after the TTL while the key is retained", async () => {
    const wallet = StellarSdk.Keypair.random().publicKey();
    await generateChallenge(wallet);
    expect((await consumeChallenge(wallet)).ok).toBe(true);

    vi.setSystemTime(T0 + 300_000 + 30_000 + 59_000);
    expect(await consumeChallenge(wallet)).toEqual({ ok: false, code: "CHALLENGE_ALREADY_USED" });
  });
});

describe("wallet challenge configuration", () => {
  it("uses the defaults when the variables are unset or empty", () => {
    expect(getWalletChallengeConfig()).toEqual({ ttlSeconds: 300, clockSkewSeconds: 30 });
    process.env.WALLET_CHALLENGE_TTL_SECONDS = "";
    process.env.WALLET_CHALLENGE_CLOCK_SKEW_SECONDS = "";
    expect(getWalletChallengeConfig()).toEqual({ ttlSeconds: 300, clockSkewSeconds: 30 });
  });

  it.each(["60", "900"])("accepts a TTL of %s seconds", (value) => {
    process.env.WALLET_CHALLENGE_TTL_SECONDS = value;
    expect(getWalletChallengeConfig().ttlSeconds).toBe(Number(value));
  });

  it.each(["0", "-5", "1.5", "abc", "59", "901"])("rejects a TTL of %s", (value) => {
    process.env.WALLET_CHALLENGE_TTL_SECONDS = value;
    expect(() => getWalletChallengeConfig()).toThrow(/WALLET_CHALLENGE_TTL_SECONDS/);
  });

  it("rejects a clock skew of 121", () => {
    process.env.WALLET_CHALLENGE_CLOCK_SKEW_SECONDS = "121";
    expect(() => getWalletChallengeConfig()).toThrow(/WALLET_CHALLENGE_CLOCK_SKEW_SECONDS/);
  });

  it("makes generateChallenge and consumeChallenge throw on an invalid value", async () => {
    getRedisClientMock.mockResolvedValue(null);
    const wallet = StellarSdk.Keypair.random().publicKey();
    process.env.WALLET_CHALLENGE_TTL_SECONDS = "abc";
    await expect(generateChallenge(wallet)).rejects.toThrow(/WALLET_CHALLENGE_TTL_SECONDS/);
    await expect(consumeChallenge(wallet)).rejects.toThrow(/WALLET_CHALLENGE_TTL_SECONDS/);
  });
});

describe("POST /api/auth/nonce", () => {
  beforeEach(() => {
    getRedisClientMock.mockResolvedValue(null);
  });

  function nonceRequest(walletAddress: string) {
    return new NextRequest("http://localhost/api/auth/nonce", {
      method: "POST",
      body: JSON.stringify({ walletAddress }),
      headers: { "content-type": "application/json" },
    });
  }

  it("returns the challenge with ISO issuedAt and expiresAt", async () => {
    const res = await nonceRoute(nonceRequest(StellarSdk.Keypair.random().publicKey()));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.nonce).toMatch(CHALLENGE_REGEX);
    expect(body.issuedAt).toBe(new Date(T0).toISOString());
    expect(body.expiresAt).toBe(new Date(T0 + 300_000).toISOString());
  });

  it("returns a generic 500 when the configuration is invalid", async () => {
    process.env.WALLET_CHALLENGE_TTL_SECONDS = "5";
    const res = await nonceRoute(nonceRequest(StellarSdk.Keypair.random().publicKey()));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Failed to generate nonce" });
  });
});

describe("POST /api/auth/wallet-login", () => {
  let keypair: StellarSdk.Keypair;
  let wallet: string;
  let supabase: { auth: { signInWithPassword: ReturnType<typeof vi.fn>; signUp: ReturnType<typeof vi.fn> } };

  beforeEach(() => {
    getRedisClientMock.mockResolvedValue(null);
    keypair = StellarSdk.Keypair.random();
    wallet = keypair.publicKey();
    supabase = {
      auth: {
        signInWithPassword: vi.fn(async () => ({
          data: { session: { access_token: "t", token_type: "bearer" }, user: { id: "u1" } },
          error: null,
        })),
        signUp: vi.fn(),
      },
    };
    createClientMock.mockResolvedValue(supabase as never);
    createSessionMock.mockResolvedValue("session-1" as never);
  });

  async function expectRejected(res: Response, code: string, error: string) {
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error, code });
    expect(createClientMock).not.toHaveBeenCalled();
    expect(createSessionMock).not.toHaveBeenCalled();
  }

  it("creates a session for a valid signed challenge, once", async () => {
    const issued = await generateChallenge(wallet);
    const signature = sign(keypair, issued.challenge);

    const res = await walletLogin(loginRequest(wallet, signature));
    expect(res.status).toBe(200);
    expect(createSessionMock).toHaveBeenCalledTimes(1);

    vi.clearAllMocks();
    await expectRejected(
      await walletLogin(loginRequest(wallet, signature)),
      "CHALLENGE_ALREADY_USED",
      "Challenge already used. Request a new nonce.",
    );
  });

  it("returns CHALLENGE_NOT_FOUND when no challenge was issued", async () => {
    await expectRejected(
      await walletLogin(loginRequest(wallet, "a".repeat(128))),
      "CHALLENGE_NOT_FOUND",
      "Nonce not found or expired. Request a new nonce.",
    );
  });

  it("returns CHALLENGE_EXPIRED for an expired challenge", async () => {
    const issued = await generateChallenge(wallet);
    vi.setSystemTime(T0 + 300_000 + 30_000 + 1);
    await expectRejected(
      await walletLogin(loginRequest(wallet, sign(keypair, issued.challenge))),
      "CHALLENGE_EXPIRED",
      "Challenge expired. Request a new nonce.",
    );
  });

  it("returns CHALLENGE_FUTURE_DATED when the server clock went back", async () => {
    const issued = await generateChallenge(wallet);
    vi.setSystemTime(T0 - 30_001);
    await expectRejected(
      await walletLogin(loginRequest(wallet, sign(keypair, issued.challenge))),
      "CHALLENGE_FUTURE_DATED",
      "Challenge is not valid yet. Check your clock and request a new nonce.",
    );
  });

  it("returns CHALLENGE_INVALID for a pre-v2 stored nonce", async () => {
    getRedisClientMock.mockResolvedValue(fakeRedis as never);
    const old = `anonchat:${T0}:${crypto.randomUUID()}`;
    await fakeRedis.set(`nonce:${wallet}`, old, { EX: 300 });
    await expectRejected(
      await walletLogin(loginRequest(wallet, sign(keypair, old))),
      "CHALLENGE_INVALID",
      "Invalid challenge. Request a new nonce.",
    );
  });

  it("returns SIGNATURE_INVALID for a signature from another key", async () => {
    const issued = await generateChallenge(wallet);
    await expectRejected(
      await walletLogin(loginRequest(wallet, sign(StellarSdk.Keypair.random(), issued.challenge))),
      "SIGNATURE_INVALID",
      "Signature verification failed. Wallet ownership not proved.",
    );
  });
});
