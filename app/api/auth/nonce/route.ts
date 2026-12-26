import { type NextRequest, NextResponse } from "next/server";
import { generateChallenge } from "@/lib/auth/stellar-verify";
import { validateWalletAddressWithMessage } from "@/lib/auth/validation";

/**
 * POST /api/auth/nonce
 * Body: { walletAddress: string }
 *
 * Returns { nonce, issuedAt, expiresAt }. `nonce` is the one-time challenge
 * the client must sign as-is with their Stellar wallet; its timestamps are
 * part of the signed string. Lifetime: WALLET_CHALLENGE_TTL_SECONDS.
 * 
 * Requirements: 2.1, 2.2, 2.3, 5.1, 5.3, 5.4, 7.5
 */
export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { walletAddress } = body ?? {};

    // Validate wallet address using validation utility
    const validationError = validateWalletAddressWithMessage(walletAddress);
    if (validationError) {
      console.warn(`[wallet-auth] /api/auth/nonce validation failed: ${validationError}`);
      return NextResponse.json(
        { error: validationError },
        { status: 400 },
      );
    }

    const { challenge, issuedAt, expiresAt } = await generateChallenge(walletAddress);

    console.log(`[wallet-auth] /api/auth/nonce generated nonce for wallet: ${walletAddress.substring(0, 8)}...`);

    return NextResponse.json(
      { nonce: challenge, issuedAt, expiresAt },
      { status: 200 },
    );
  } catch (err) {
    console.error("[wallet-auth] /api/auth/nonce error:", err);
    return NextResponse.json(
      { error: "Failed to generate nonce" },
      { status: 500 },
    );
  }
}
