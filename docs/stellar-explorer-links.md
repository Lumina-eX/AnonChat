# Stellar Transaction Explorer Links

Network-aware utilities and components for displaying Stellar transaction explorer links in AnonChat.

## Overview

This module provides a unified, network-aware system for generating and displaying links to Stellar transaction explorers. It prevents network mismatches (testnet transactions never link to mainnet explorers) and handles edge cases gracefully.

## Features

- **Network-aware URL generation** — Automatically uses the correct explorer for testnet, mainnet, or local networks
- **Centralized configuration** — Single source of truth via `lib/stellar/network-config.ts`
- **Safe external links** — All links use `target="_blank"` and `rel="noopener noreferrer"`
- **Validation** — Rejects invalid, malformed, and pending transaction hashes
- **Accessibility** — Keyboard navigable with proper ARIA labels
- **Multiple variants** — Default link, compact badge, inline text, or programmatic hook

## Supported Networks

### Testnet
- **Explorer URL**: `https://stellar.expert/explorer/testnet`
- **Network ID**: `testnet`, `test`
- **Environment variable**: `STELLAR_NETWORK=testnet`

### Mainnet
- **Explorer URL**: `https://stellar.expert/explorer/public`
- **Network ID**: `mainnet`, `public`, `production`, `prod`
- **Environment variable**: `STELLAR_NETWORK=mainnet`

### Local Development
- **Explorer URL**: `https://stellar.expert/explorer/testnet` (falls back to testnet)
- **Network ID**: `local`, `development`, `dev`
- **Environment variable**: `STELLAR_NETWORK=local`

## Usage

### React Components

#### Basic Link

```tsx
import { StellarExplorerLink } from "@/components/stellar-explorer-link";

// Auto-detect network from environment
<StellarExplorerLink txHash={transactionHash} />

// Explicit network
<StellarExplorerLink txHash={transactionHash} network="testnet" />

// Custom text and styling
<StellarExplorerLink
  txHash={transactionHash}
  network="mainnet"
  variant="compact"
  className="text-sm"
>
  View Transaction Details
</StellarExplorerLink>
```

#### Compact Badge (Icon Only)

```tsx
import { StellarExplorerBadge } from "@/components/stellar-explorer-link";

<div className="flex items-center gap-2">
  <span className="font-mono text-xs">{shortHash}</span>
  <StellarExplorerBadge txHash={transactionHash} />
</div>
```

#### React Hook

```tsx
import { useStellarExplorerLink } from "@/components/stellar-explorer-link";

function TransactionStatus({ hash }: { hash: string }) {
  const explorer = useStellarExplorerLink(hash);
  
  if (!explorer.available) {
    return <span className="text-muted-foreground">Pending</span>;
  }
  
  return (
    <a href={explorer.url!} target="_blank" rel="noopener noreferrer">
      View on {explorer.environment}
    </a>
  );
}
```

### Utility Functions

#### Build Explorer Link (Auto-configured)

```ts
import { buildExplorerLink } from "@/lib/stellar/explorer-links";

const result = buildExplorerLink(txHash);

if (result.available) {
  console.log(result.url);        // "https://stellar.expert/explorer/testnet/tx/abc..."
  console.log(result.environment); // "testnet"
} else {
  console.log(result.reason);     // "Invalid or malformed transaction hash"
}
```

#### Build Explorer Link (Explicit Network)

```ts
import { buildExplorerLinkForNetwork } from "@/lib/stellar/explorer-links";

const result = buildExplorerLinkForNetwork(txHash, "mainnet");

if (result.available) {
  console.log(result.url); // "https://stellar.expert/explorer/public/tx/abc..."
}
```

#### Build Explorer Link (Typed Environment)

```ts
import { buildExplorerLinkForEnvironment } from "@/lib/stellar/explorer-links";

const result = buildExplorerLinkForEnvironment(txHash, "testnet");
```

#### Validation Helpers

```ts
import {
  isValidTransactionHash,
  isPendingTransactionHash,
} from "@/lib/stellar/explorer-links";

// Validate hash format (64 hex characters)
if (isValidTransactionHash(hash)) {
  // Build URL
}

// Check for pending state
if (isPendingTransactionHash(hash)) {
  // Show "pending" UI
}
```

#### Legacy String API

```ts
import { getExplorerUrl } from "@/lib/stellar/explorer-links";

// Returns string | null (for backward compatibility)
const url = getExplorerUrl(txHash, "testnet");
```

## Configuration

### Environment Variables

The explorer link system uses the centralized Stellar network configuration:

```bash
# Required: Network identifier
STELLAR_NETWORK=testnet          # or "mainnet", "local"

# Optional: Custom Horizon endpoint
STELLAR_HORIZON_URL=https://horizon-testnet.stellar.org

# Optional: Public network identifier (client-side)
NEXT_PUBLIC_STELLAR_NETWORK=testnet
```

### Custom Explorer Base URLs

To override the default explorer URLs, modify `lib/stellar/network-config.ts`:

```ts
export const EXPLORER_BASE_URLS: Record<StellarEnvironment, string> = {
  local: "https://stellar.expert/explorer/testnet",
  testnet: "https://stellar.expert/explorer/testnet",
  mainnet: "https://stellar.expert/explorer/public",
};
```

## Validation Rules

### Valid Transaction Hash
- Exactly 64 hexadecimal characters
- Case insensitive
- Whitespace is trimmed

### Invalid/Rejected Hashes
- Malformed format (not 64 hex chars)
- Pending placeholders: `"pending"`, `"unknown"`, `"n/a"`, `"null"`, `"undefined"`, `"0x0"`
- All-zero hash: `"0".repeat(64)`
- Empty strings or whitespace-only
- `null` or `undefined`

## Network Mismatch Prevention

The system prevents network mismatches through:

1. **Centralized configuration** — All network settings come from `lib/stellar/network-config.ts`
2. **Environment-based URLs** — Explorer base URLs are tied to the environment
3. **Explicit network parameter** — Components accept `network` prop to override
4. **Type safety** — `StellarEnvironment` type ensures only valid networks

### Example: Testnet transaction will never link to mainnet

```ts
// Even if environment is misconfigured, explicit network prevents mismatch
buildExplorerLinkForNetwork(testnetTxHash, "testnet")
// ✓ https://stellar.expert/explorer/testnet/tx/...

buildExplorerLinkForNetwork(testnetTxHash, "mainnet")
// ✓ https://stellar.expert/explorer/public/tx/...
// (would be wrong, but developer must explicitly pass "mainnet")
```

## Accessibility

All explorer links follow accessibility best practices:

- **Keyboard navigation** — Links are fully keyboard accessible via Tab
- **ARIA labels** — Links include descriptive `aria-label` attributes
- **External link indication** — Links clearly indicate they open in a new tab
- **Visible text** — Link text is understandable without relying solely on icons
- **Focus states** — Links have visible focus indicators for keyboard navigation

```tsx
// Accessible by default
<StellarExplorerLink
  txHash={hash}
  ariaLabel="View transaction ABC123 on Stellar explorer (opens in new tab)"
/>

// Rendered output includes:
// - aria-label="View transaction ABC123..."
// - target="_blank"
// - rel="noopener noreferrer"
// - Keyboard-navigable focus states
```

## Testing

Run the comprehensive test suite:

```bash
npm run test:unit -- lib/stellar/explorer-links.test.ts
```

### Test Coverage

- ✓ Valid transaction hash validation
- ✓ Invalid and malformed hashes
- ✓ Pending and placeholder values
- ✓ Testnet URL generation
- ✓ Mainnet URL generation
- ✓ Local network URL generation
- ✓ Network mismatch prevention
- ✓ Auto-configured network detection
- ✓ Missing configuration handling
- ✓ Whitespace trimming
- ✓ Case-insensitive network names
- ✓ All-zero hash rejection
- ✓ Legacy API compatibility

## Integration Points

### Components Updated

The following components now use the centralized explorer link system:

1. **`StellarTransactionConfirmationDialog`** — Shows explorer link after transaction submission
2. **`StellarTransactionHistoryDialog`** — Displays explorer links for each transaction in history
3. **`BlockchainStatusBadge`** — Shows explorer badge for anchored groups
4. **`GroupAuditDialog`** — Displays explorer links for audit events

### Backend APIs

The following backend modules use the centralized configuration:

1. **`lib/blockchain/stellar-config.ts`** — Exports `getExplorerUrl()` helper
2. **`lib/stellar/network-config.ts`** — Single source of truth for all network settings

## Migration Guide

### From Hardcoded URLs

**Before:**
```tsx
<a
  href={`https://stellar.expert/explorer/testnet/tx/${txHash}`}
  target="_blank"
  rel="noopener noreferrer"
>
  View Transaction
</a>
```

**After:**
```tsx
import { StellarExplorerLink } from "@/components/stellar-explorer-link";

<StellarExplorerLink txHash={txHash}>
  View Transaction
</StellarExplorerLink>
```

### From Backend URL Generation

**Before:**
```ts
const explorerUrl = `https://stellar.expert/explorer/${network}/tx/${txHash}`;
```

**After:**
```ts
import { getExplorerUrl } from "@/lib/blockchain/stellar-config";

const explorerUrl = getExplorerUrl(txHash, network);
```

## Architecture

```
lib/stellar/network-config.ts
├── Canonical network definitions (Testnet, Mainnet, Local)
├── Explorer base URLs
├── Network passphrases
└── Horizon endpoint defaults

lib/stellar/explorer-links.ts
├── Transaction hash validation
├── URL building logic
├── Network-aware helpers
└── TypeScript types

components/stellar-explorer-link.tsx
├── <StellarExplorerLink /> — Full link component
├── <StellarExplorerBadge /> — Icon-only badge
└── useStellarExplorerLink() — React hook

lib/blockchain/stellar-config.ts
└── getExplorerUrl() — Server-side helper
```

## Limitations

1. **Local network transactions** — Point to testnet explorer by default (transaction may not exist)
2. **Custom networks** — Unsupported networks return `available: false` unless explicitly configured
3. **Offline availability** — Requires network config to be present in environment variables
4. **Explorer availability** — Does not verify that the explorer service is online

## Future Enhancements

- Support for alternative explorers (StellarChain, Stellarbeat, etc.)
- Explorer health checking before rendering links
- Custom network configuration via UI settings
- Transaction preview tooltips on hover
- Deep links to specific transaction operations or effects

## Related Documentation

- [Stellar Network Configuration](./stellar-network-config.md)
- [Transaction Verification](./transaction-verification.md)
- [Blockchain Integration](./blockchain-integration.md)
- [Accessibility Guidelines](./accessibility.md)

## Support

For issues or questions about explorer links:

1. Check this documentation
2. Review test cases in `lib/stellar/explorer-links.test.ts`
3. Inspect `lib/stellar/network-config.ts` for configuration
4. Open an issue with the `blockchain` label
