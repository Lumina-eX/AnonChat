// Type definitions for blockchain operations

export interface GroupMetadata {
  id: string;
  name: string;
  description: string | null;
  created_by: string;
  created_at: string;
  is_private: boolean;
  owner_wallet?: string | null;
}

export interface StellarTransactionResult {
  success: boolean;
  transactionHash?: string;
  feeCharged?: string;
  /** The group memo embedded in the Stellar transaction. */
  memoGroupId?: string;
  /** The audit memo embedded in the Stellar transaction. */
  auditMemo?: string;
  error?: string;
}

export type AuditEventType =
  | "group_created"
  | "member_joined"
  | "member_left"
  | "member_removed"
  | "role_assigned"
  | "role_revoked"
  | "wallet_verified"
  | "wallet_verification_failed"
  | "join_request_created"
  | "join_request_approved"
  | "join_request_rejected"
  | "join_request_cancelled";

export interface StellarTransaction {
  hash: string;
  memo: string;
  memoType?: string;
  ledger: number;
  created_at: string;
  successful: boolean;
  source_account?: string;
  operation_count?: number;
}

export type StellarTransactionVerificationStatus =
  | "successful"
  | "failed"
  | "pending"
  | "invalid"
  | "unverifiable";

export interface StellarTransactionVerificationResult {
  transactionHash: string;
  status: StellarTransactionVerificationStatus;
  verified: boolean;
  groupActionEventId: string | null;
  groupId: string | null;
  ledger: number | null;
  ledgerCloseTime: string | null;
  memo: string | null;
  network: string | null;
  error: string | null;
  verifiedAt: string;
  explorerUrl: string | null;
  /** True when the same hash + outcome was already recorded (idempotent re-run). */
  idempotent?: boolean;
  /** Details about individual operation validation results. */
  operationValidation?: OperationValidationResult | null;
}

// ── Audit verification types ──────────────────────────────────────────────────

export type AuditVerificationStatus =
  | "pending"
  | "successful"
  | "failed"
  | "unverifiable";

export interface OperationValidationResult {
  operationType: string | null;
  sourceAccount: string | null;
  destinationAccount: string | null;
  assetCode: string | null;
  amount: string | null;
  valid: boolean;
  error: string | null;
}

export interface ExpectedOperationConstraints {
  /** Expected Stellar operation type, e.g. "payment". */
  operationType?: string;
  /** Source account must match this address. */
  sourceAccount?: string;
  /** Destination account must match this address. */
  destinationAccount?: string;
  /** Asset code, e.g. "XLM" or "USDC". */
  assetCode?: string;
  /** Minimum amount required (string to avoid floating-point issues). */
  minimumAmount?: string;
}

export interface AuditVerificationInput {
  supabase?: import("@supabase/supabase-js").SupabaseClient | any;
  transactionHash: string;
  groupActionEventId?: string | null;
  groupId?: string | null;
  expectedMemo?: string | null;
  expectedOperation?: ExpectedOperationConstraints | null;
  /**
   * Maximum number of retry attempts on retryable network errors.
   * Defaults to 3.
   */
  maxRetries?: number;
  /**
   * Base delay in milliseconds for exponential back-off between retries.
   * Defaults to 500.
   */
  retryDelayMs?: number;
}

export interface AuditVerificationRecord {
  id?: string;
  transaction_hash: string;
  group_action_event_id: string | null;
  group_id: string | null;
  status: AuditVerificationStatus;
  verified: boolean;
  network: string | null;
  ledger: number | null;
  ledger_close_time: string | null;
  memo: string | null;
  operation_type: string | null;
  operation_source_account: string | null;
  operation_destination: string | null;
  operation_asset: string | null;
  operation_amount: string | null;
  operation_valid: boolean | null;
  error_message: string | null;
  retry_count: number;
  verified_at: string;
  created_at?: string;
}

export interface VerificationResponse {
  groupId: string;
  currentMetadataHash: string;
  blockchainMetadataHash: string | null;
  transactionHash: string | null;
  verified: boolean;
  explorerUrl: string | null;
  /** The memo embedded in the transaction (should equal the derived group memo). */
  memoGroupId?: string | null;
  /** Whether the on-chain memo matches the expected group memo. */
  memoVerified?: boolean;
  /** Whether the creator wallet is bound to the anchored metadata hash. */
  walletOwnershipVerified?: boolean;
  /** Owner wallet address at verification time. */
  ownerWallet?: string | null;
  /** Human-readable error when verification failed. */
  error?: string | null;
}

export interface GroupVerificationRecord {
  id?: string;
  group_id: string;
  wallet_address: string;
  tx_hash: string | null;
  verified: boolean;
  memo_verified: boolean;
  wallet_ownership_verified: boolean;
  metadata_hash: string | null;
  verification_error: string | null;
  verified_at: string | null;
  last_checked_at: string;
  created_at?: string;
}

// ── Multi-signature ownership types ──────────────────────────────────────────

export type MultisigActionType =
  | "delete_group"
  | "transfer_ownership"
  | "remove_member"
  | "regenerate_invite"
  | "update_multisig_owners";

export type MultisigProposalStatus =
  | "pending"
  | "approved"
  | "executed"
  | "rejected"
  | "expired";

export interface MultisigOwner {
  id: string;
  groupId: string;
  walletAddress: string;
  userId: string | null;
  addedBy: string | null;
  addedAt: string;
  removedAt: string | null;
}

export interface MultisigConfig {
  groupId: string;
  requiredApprovals: number;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface MultisigProposal {
  id: string;
  groupId: string;
  actionType: MultisigActionType;
  /** Arbitrary payload describing the action (e.g. { newOwnerWallet: "G..." }) */
  actionPayload: Record<string, unknown>;
  proposedBy: string;
  proposerWallet: string;
  status: MultisigProposalStatus;
  requiredApprovals: number;
  approvalCount: number;
  approvals: MultisigApproval[];
  expiresAt: string;
  executedAt: string | null;
  createdAt: string;
}

export interface MultisigApproval {
  id: string;
  proposalId: string;
  approverUserId: string;
  approverWallet: string;
  approvedAt: string;
}

export interface ProposeMultisigActionRequest {
  walletAddress: string;
  signature: string;
  actionType: MultisigActionType;
  actionPayload?: Record<string, unknown>;
}

export interface ApproveMultisigProposalRequest {
  walletAddress: string;
  signature: string;
}

export interface EnableMultisigRequest {
  walletAddress: string;
  signature: string;
  requiredApprovals: number;
}

export interface AddMultisigOwnerRequest {
  walletAddress: string;
  signature: string;
  newOwnerWallet: string;
}

export interface RemoveMultisigOwnerRequest {
  walletAddress: string;
  signature: string;
  targetWallet: string;
}

export interface MultisigOwnersResponse {
  groupId: string;
  multisigEnabled: boolean;
  requiredApprovals: number;
  ownerCount: number;
  owners: MultisigOwner[];
  config: MultisigConfig | null;
}

export interface MultisigProposalsResponse {
  groupId: string;
  proposals: MultisigProposal[];
  total: number;
  page: number;
  limit: number;
}

export interface GroupCreationResponse {
  room: {
    id: string;
    name: string;
    description: string | null;
    is_private: boolean;
    created_by: string;
    created_at: string;
    owner_wallet?: string | null;
    stellar_tx_hash: string | null;
    metadata_hash?: string | null;
    blockchain_submitted_at?: string | null;
    /** Compact group identifier embedded in the Stellar memo. */
    memo_group_id?: string | null;
  };
  success: boolean;
  blockchain: {
    submitted: boolean;
    transactionHash?: string;
    feeCharged?: string;
    explorerUrl?: string;
    /** The memo value that was embedded in the on-chain transaction. */
    memoGroupId?: string;
  };
}

// ── Transaction confirmation flow types ──────────────────────────────────────

/**
 * All possible states in the Stellar transaction confirmation flow.
 * Transitions: preparing → awaiting_wallet → submitted → confirming → confirmed
 *                                                      ↘ failed (from any state)
 */
export type TransactionConfirmationState =
  | "preparing"
  | "awaiting_wallet"
  | "submitted"
  | "confirming"
  | "confirmed"
  | "failed";

/** Human-readable labels and descriptions for each state. */
export const TRANSACTION_STATE_LABELS: Record<
  TransactionConfirmationState,
  { label: string; description: string }
> = {
  preparing: {
    label: "Preparing",
    description: "Building and validating the transaction locally…",
  },
  awaiting_wallet: {
    label: "Awaiting Approval",
    description: "Please approve and sign the transaction in your wallet.",
  },
  submitted: {
    label: "Submitted",
    description: "Transaction sent to the Stellar network.",
  },
  confirming: {
    label: "Confirming",
    description: "Awaiting confirmation from the network…",
  },
  confirmed: {
    label: "Confirmed",
    description: "Transaction successfully included in the ledger.",
  },
  failed: {
    label: "Failed",
    description: "The transaction was rejected or encountered an error.",
  },
};

/** Valid state transitions for the confirmation flow. */
export const VALID_STATE_TRANSITIONS: Record<
  TransactionConfirmationState,
  TransactionConfirmationState[]
> = {
  preparing: ["awaiting_wallet", "failed"],
  awaiting_wallet: ["submitted", "failed"],
  submitted: ["confirming", "failed"],
  confirming: ["confirmed", "failed"],
  confirmed: [],
  failed: ["preparing"], // allows retry from failed state
};

export interface TransactionConfirmationContext {
  /** Unique identifier for this flow instance */
  id: string;
  /** Current state in the machine */
  state: TransactionConfirmationState;
  /** Stellar transaction hash, available after submission */
  transactionHash?: string | null;
  /** Ledger number, available after confirmation */
  ledger?: number | null;
  /** Fee charged for the transaction in stroops */
  feeCharged?: string | null;
  /** Explorer URL for the transaction */
  explorerUrl?: string | null;
  /** Human-readable error message when state is 'failed' */
  errorMessage?: string | null;
  /** Whether the transaction can be retried */
  retryable: boolean;
  /** Number of retry attempts made */
  retryCount: number;
  /** Maximum allowed retries */
  maxRetries: number;
  /** Timestamp when the flow started */
  startedAt: string;
  /** Timestamp of the last state change */
  updatedAt: string;
  /** Optional group/room ID associated with this transaction */
  groupId?: string | null;
  /** Optional attempt ID from the database */
  attemptId?: string | null;
  /** The type of transaction being performed */
  transactionType: "metadata_hash" | "audit_event" | "generic";
  /** Optional human-readable label for the operation */
  operationLabel?: string;
}

export type TransactionConfirmationAction =
  | { type: "START_PREPARING" }
  | { type: "AWAIT_WALLET" }
  | { type: "SUBMIT"; transactionHash: string; feeCharged?: string; explorerUrl?: string }
  | { type: "START_CONFIRMING" }
  | { type: "CONFIRM"; ledger: number }
  | { type: "FAIL"; errorMessage: string; retryable?: boolean }
  | { type: "RETRY" }
  | { type: "RESET" };

// ── Transaction history types ───────────────────────────────────────────────

export type WalletTransactionStatus = "successful" | "failed" | "pending";

export type AnonChatActionType =
  | "group_creation"
  | "audit_log"
  | "metadata_anchor"
  | "payment"
  | "contract_call"
  | "general";

export interface StellarWalletTransaction {
  id: string;
  hash: string;
  ledger: number;
  createdAt: string;
  status: WalletTransactionStatus;
  successful: boolean;
  memo: string | null;
  memoType: string | null;
  isAnonChat: boolean;
  actionType: AnonChatActionType;
  actionLabel: string;
  feeChargedXlm: string;
  feeChargedStroops: string;
  sourceAccount: string;
  operationCount: number;
  explorerUrl: string;
  errorMessage?: string | null;
  pagingToken: string;
}

export interface StellarTransactionHistoryResponse {
  walletAddress: string;
  transactions: StellarWalletTransaction[];
  cursor: {
    next: string | null;
    prev: string | null;
  };
  network: "testnet" | "mainnet";
  totalReturned: number;
  isInactiveAccount?: boolean;
}

export interface TransactionHistoryOptions {
  cursor?: string;
  limit?: number;
  order?: "asc" | "desc";
  filter?: "anonchat" | "all";
}

