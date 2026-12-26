import { type SupabaseClient } from "@supabase/supabase-js";
import {
  memoMatchesGroup,
  memoMatchesMetadataAnchor,
  validateActionMemo,
  validateMemoGroupId,
} from "./memo";

export interface GroupMemoMapping {
  groupId: string;
  memoGroupId: string;
  txHash: string;
}

export interface GroupMemoValidationResult {
  valid: boolean;
  reason?: string;
}

export async function persistGroupTransactionMemo(
  supabase: SupabaseClient,
  mapping: GroupMemoMapping,
): Promise<{ error: Error | null }> {
  const validation = await validateStoredGroupMemo(
    supabase,
    mapping.groupId,
    mapping.memoGroupId,
    mapping.txHash,
  );

  if (!validation.valid) {
    return { error: new Error(validation.reason ?? "Invalid group memo") };
  }

  const { error } = await supabase.from("group_tx_memos").insert({
    group_id: mapping.groupId,
    memo_group_id: mapping.memoGroupId,
    tx_hash: mapping.txHash,
  });

  return { error: error ? new Error(error.message) : null };
}

export async function validateStoredGroupMemo(
  supabase: SupabaseClient,
  groupId: string,
  memoGroupId: string,
  transactionHash?: string,
): Promise<GroupMemoValidationResult> {
  const legacyMemoValidation = validateMemoGroupId(memoGroupId);
  if (!legacyMemoValidation.valid && !validateActionMemo(memoGroupId)) {
    return { valid: false, reason: "memo format is not supported" };
  }

  const { data: room, error } = await supabase
    .from("rooms")
    .select("id, metadata_hash, stellar_tx_hash")
    .eq("id", groupId)
    .maybeSingle();

  if (error) {
    return { valid: false, reason: "failed to validate group record" };
  }

  if (!room) {
    return { valid: false, reason: "group does not exist" };
  }

  if (legacyMemoValidation.valid) {
    if (!memoMatchesGroup(groupId, memoGroupId)) {
      return { valid: false, reason: "memo does not match group ID" };
    }
    return { valid: true };
  }

  if (
    typeof room.metadata_hash !== "string" ||
    typeof room.stellar_tx_hash !== "string" ||
    (transactionHash && room.stellar_tx_hash.toLowerCase() !== transactionHash.toLowerCase()) ||
    !memoMatchesMetadataAnchor(groupId, room.metadata_hash, memoGroupId)
  ) {
    return { valid: false, reason: "memo does not match the stored metadata anchor" };
  }

  return { valid: true };
}
