/**
 * Configuration for wallet sign-in challenges (see lib/auth/stellar-verify.ts).
 *
 * WALLET_CHALLENGE_TTL_SECONDS        default 300, allowed 60–900
 * WALLET_CHALLENGE_CLOCK_SKEW_SECONDS default 30,  allowed 0–120
 *
 * Values must be whole numbers. Anything else (non-numeric, decimal, negative
 * or out of range) throws an error naming the variable, so an unsafe lifetime
 * is never used silently.
 */

export interface WalletChallengeConfig {
  /** Challenge lifetime in seconds. */
  ttlSeconds: number;
  /** Tolerated clock difference in seconds, applied to both timestamps. */
  clockSkewSeconds: number;
}

export const WALLET_CHALLENGE_TTL_DEFAULT = 300;
export const WALLET_CHALLENGE_TTL_MIN = 60;
export const WALLET_CHALLENGE_TTL_MAX = 900;

export const WALLET_CHALLENGE_CLOCK_SKEW_DEFAULT = 30;
export const WALLET_CHALLENGE_CLOCK_SKEW_MIN = 0;
export const WALLET_CHALLENGE_CLOCK_SKEW_MAX = 120;

function readIntegerSetting(
  name: string,
  defaultValue: number,
  min: number,
  max: number,
): number {
  const raw = process.env[name]?.trim();
  if (raw === undefined || raw === "") return defaultValue;

  if (!/^\d+$/.test(raw)) {
    throw new Error(
      `Invalid ${name}: expected a whole number of seconds between ${min} and ${max}, got "${raw}".`,
    );
  }

  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(
      `Invalid ${name}: ${value} is outside the allowed range of ${min} to ${max} seconds.`,
    );
  }

  return value;
}

/** Reads and validates the wallet challenge settings. Throws on invalid values. */
export function getWalletChallengeConfig(): WalletChallengeConfig {
  return {
    ttlSeconds: readIntegerSetting(
      "WALLET_CHALLENGE_TTL_SECONDS",
      WALLET_CHALLENGE_TTL_DEFAULT,
      WALLET_CHALLENGE_TTL_MIN,
      WALLET_CHALLENGE_TTL_MAX,
    ),
    clockSkewSeconds: readIntegerSetting(
      "WALLET_CHALLENGE_CLOCK_SKEW_SECONDS",
      WALLET_CHALLENGE_CLOCK_SKEW_DEFAULT,
      WALLET_CHALLENGE_CLOCK_SKEW_MIN,
      WALLET_CHALLENGE_CLOCK_SKEW_MAX,
    ),
  };
}
