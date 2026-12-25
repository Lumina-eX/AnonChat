import { defineConfig } from "vitest/config";
import path from "path";

export default defineConfig({
  test: {
    environment: "happy-dom",
    include: [
      "lib/blockchain/group-verification.test.ts",
      "lib/blockchain/transaction-verification.test.ts",
      "lib/blockchain/transaction-receipts.test.ts",
      "lib/utils/stellar-address.test.ts",
      "lib/stellar/explorer-links.test.ts",
      "lib/notifications/group-preferences.test.ts",
      "lib/notifications/service.test.ts",
      "lib/notifications/dispatch.test.ts",
      "app/api/groups/**/notification-preferences/route.test.ts",
      "components/GroupVerificationBadge.test.tsx",
      "components/invite-members-dialog.test.tsx",
      "components/chat-message-bubble.test.tsx",
      "components/chat-accessibility.test.tsx",
      "components/MessageItem.test.tsx",
      "src/components/MessageInput.test.tsx",
      "src/components/GroupSettingsPanel.test.tsx",
      "src/hooks/useMessages.test.ts",
      "tests/group-roles.test.ts",
      "tests/group-join-requests.test.ts",
      "tests/group-join-requests-api.test.ts",
      "tests/invitation-analytics.test.ts",
      "tests/invitation-analytics-api.test.ts",
      "tests/invitation-analytics-sql.test.ts",
      "lib/auth/session-store.test.ts",
      "lib/drafts/draft-store.test.ts",
      "tests/wallet-ownership-proof.test.ts",
      "tests/sep10-authentication.test.ts",
      "tests/group-members-pagination.test.ts",
      "tests/stellar-transaction-history.test.ts",
      "tests/wallet-balance.test.ts",
      "tests/group-message-statistics.test.ts",
      "tests/stellar-transaction-state-machine.test.ts",
      "tests/stellar-network-config-validation.test.ts",
    ],
    globals: false,
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "."),
    },
  },
});
