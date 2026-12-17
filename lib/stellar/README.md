# Stellar Integration Module

Centralized Stellar blockchain integration utilities for AnonChat.

## Modules

### `network-config.ts`
**Single source of truth for all Stellar network settings**

Exports:
- Network profiles (testnet, mainnet, local)
- Network passphrases
- Horizon endpoint defaults
- Explorer base URLs
- Configuration resolution from environment variables

Usage:
```typescript
import { resolveNetworkConfig, getNetworkProfile } from '@/lib/stellar/network-config';

const config = resolveNetworkConfig();
console.log(config.environment); // "testnet" | "mainnet" | "local"
console.log(config.horizonUrl);  // Horizon endpoint
console.log(config.explorerBaseUrl); // Explorer URL
```

### `network-detection.ts`
**Client-side network detection and validation**

Exports:
- Wallet network detection
- Network passphrase conversion
- Expected network configuration

Usage:
```typescript
import { getExpectedNetwork, networkToPassphrase } from '@/lib/stellar/network-detection';

const network = getExpectedNetwork(); // "testnet" | "mainnet"
const passphrase = networkToPassphrase(network);
```

### `explorer-links.ts`
**Network-aware transaction explorer URL generation**

Exports:
- Transaction hash validation
- Explorer URL building
- React-ready result types
- Support for testnet, mainnet, and local networks

Usage:
```typescript
import { 
  buildExplorerLink,
  buildExplorerLinkForNetwork,
  isValidTransactionHash 
} from '@/lib/stellar/explorer-links';

// Auto-detect network from environment
const result = buildExplorerLink(txHash);
if (result.available) {
  console.log(result.url); // https://stellar.expert/explorer/testnet/tx/...
}

// Explicit network
const mainnetResult = buildExplorerLinkForNetwork(txHash, "mainnet");

// Validate hash
if (isValidTransactionHash(hash)) {
  // Build URL
}
```

**See [`docs/stellar-explorer-links.md`](../../docs/stellar-explorer-links.md) for complete documentation.**

## Configuration

All modules read from environment variables:

```bash
# Required: Network identifier
STELLAR_NETWORK=testnet          # or "mainnet", "local"

# Optional: Custom Horizon endpoint
STELLAR_HORIZON_URL=https://horizon-testnet.stellar.org

# Optional: Public network identifier (client-side)
NEXT_PUBLIC_STELLAR_NETWORK=testnet

# Optional: Soroban RPC endpoint
STELLAR_SOROBAN_RPC_URL=https://soroban-testnet.stellar.org

# Optional: Source secret for transaction signing
STELLAR_SOURCE_SECRET=S...

# Optional: Transaction timeout in milliseconds
STELLAR_TRANSACTION_TIMEOUT=30000
```

## Architecture

```
lib/stellar/
├── network-config.ts           # Network profiles and configuration
├── network-detection.ts        # Client-side network detection
├── explorer-links.ts           # Explorer URL generation
├── explorer-links.test.ts      # Comprehensive test suite
└── README.md                   # This file
```

## Testing

```bash
# Run explorer links tests
npm run test:unit -- lib/stellar/explorer-links.test.ts

# Run all tests
npm run test:unit
```

## Related Modules

- **`lib/blockchain/stellar-config.ts`** - Server-side configuration adapter
- **`lib/blockchain/stellar-service.ts`** - Transaction submission service
- **`lib/blockchain/stellar-history.ts`** - Transaction history queries
- **`components/stellar-explorer-link.tsx`** - React components for explorer links

## Documentation

- [Stellar Explorer Links](../../docs/stellar-explorer-links.md) - Complete feature documentation
- [Implementation Report](../../IMPLEMENTATION_REPORT.md) - Issue #324 implementation details

## Support

For issues or questions:
1. Check the documentation in `docs/`
2. Review test cases in `*.test.ts` files
3. Open an issue with the `blockchain` label
