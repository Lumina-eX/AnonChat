import React, { useEffect, useState } from 'react';
import { BellOff, LogOut, X, Users } from 'lucide-react';
import { InviteMembersDialog } from '@/components/invite-members-dialog';

interface GroupSettingsPanelProps {
  isOpen: boolean;
  onClose: () => void;
  roomName: string;
  groupId?: string;
  onMutedChange?: (groupId: string, muted: boolean, mutedUntil: string | null) => void;
}

export const GroupSettingsPanel: React.FC<GroupSettingsPanelProps> = ({
  isOpen,
  onClose,
  roomName,
  groupId,
  onMutedChange,
}) => {
  const [showConfirmLeave, setShowConfirmLeave] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [mutedUntil, setMutedUntil] = useState<string | null>(null);
  const [muteDuration, setMuteDuration] = useState('one_hour');
  const [isLoadingPreference, setIsLoadingPreference] = useState(false);
  const [hasLoadedPreference, setHasLoadedPreference] = useState(false);
  const [isSavingPreference, setIsSavingPreference] = useState(false);
  const [preferenceError, setPreferenceError] = useState<string | null>(null);
  const [preferenceFeedback, setPreferenceFeedback] = useState<string | null>(null);

  // Mock data for presentation purposes
  const inviteCode = "ANON-CHAT-99XF";
  const memberCount = 14;
  const description = "A private, decentralized room for secure group discussions.";

  const handleLeaveGroup = () => {
    alert("Successfully left the group!"); // Placeholder for actual leave logic
    setShowConfirmLeave(false);
    onClose();
  };

  useEffect(() => {
    if (!isOpen || !groupId) return;

    let cancelled = false;
    setIsLoadingPreference(true);
    setHasLoadedPreference(false);
    setIsMuted(false);
    setMutedUntil(null);
    setPreferenceError(null);
    setPreferenceFeedback(null);

    fetch(`/api/groups/${encodeURIComponent(groupId)}/notification-preferences`)
      .then(async (response) => {
        const data = await response.json();
        if (!response.ok) {
          throw new Error(data.error || 'Failed to load notification preferences');
        }
        return data as { muted: boolean; mutedUntil: string | null };
      })
      .then((preference) => {
        if (cancelled) return;
        setIsMuted(preference.muted);
        setMutedUntil(preference.mutedUntil);
        setHasLoadedPreference(true);
        onMutedChange?.(groupId, preference.muted, preference.mutedUntil);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setPreferenceError(
          error instanceof Error ? error.message : 'Failed to load notification preferences',
        );
      })
      .finally(() => {
        if (!cancelled) setIsLoadingPreference(false);
      });

    return () => {
      cancelled = true;
    };
  }, [groupId, isOpen, onMutedChange]);

  useEffect(() => {
    if (!isOpen || !groupId || !isMuted || !mutedUntil) return;
    const expiresIn = Date.parse(mutedUntil) - Date.now();
    if (!Number.isFinite(expiresIn)) return;
    if (expiresIn <= 0) {
      setIsMuted(false);
      setMutedUntil(null);
      onMutedChange?.(groupId, false, null);
      return;
    }

    const timer = setTimeout(() => {
      setIsMuted(false);
      setMutedUntil(null);
      onMutedChange?.(groupId, false, null);
    }, Math.min(expiresIn, 2_147_483_647));
    return () => clearTimeout(timer);
  }, [groupId, isMuted, isOpen, mutedUntil, onMutedChange]);

  const saveNotificationPreference = async (duration: string) => {
    if (!groupId) return;
    setIsSavingPreference(true);
    setPreferenceError(null);
    setPreferenceFeedback(null);

    try {
      const response = await fetch(
        `/api/groups/${encodeURIComponent(groupId)}/notification-preferences`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ duration }),
        },
      );
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || 'Failed to save notification preferences');
      }

      setIsMuted(data.muted);
      setMutedUntil(data.mutedUntil);
      setHasLoadedPreference(true);
      onMutedChange?.(groupId, data.muted, data.mutedUntil);
      setPreferenceFeedback(data.muted ? 'Group notifications muted.' : 'Group notifications unmuted.');
    } catch (error) {
      setPreferenceError(
        error instanceof Error ? error.message : 'Failed to save notification preferences',
      );
    } finally {
      setIsSavingPreference(false);
    }
  };

  if (!isOpen) return null;

  return (
    <>
      {/* Dark Overlay/Backdrop */}
      <div 
        className="fixed inset-0 bg-black/60 z-40 transition-opacity animate-fade-in"
        onClick={onClose}
      />

      {/* Drawer Panel Sliding from Right */}
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="group-settings-title"
        className="fixed top-0 right-0 h-full w-80 sm:w-96 bg-gray-900 border-l border-gray-800 text-gray-100 p-6 shadow-2xl z-50 flex flex-col justify-between transform transition-transform animate-slide-in"
      >
        
        {/* Upper Layout Section */}
        <div>
          {/* Header */}
          <div className="flex items-center justify-between pb-4 border-b border-gray-800">
            <h2 id="group-settings-title" className="text-lg font-semibold">Group Details</h2>
            <button 
              type="button"
              onClick={onClose}
              aria-label="Close group settings"
              className="p-1 hover:bg-gray-800 rounded-md transition-colors"
            >
              <X aria-hidden="true" className="size-5 text-gray-400 hover:text-gray-100" />
            </button>
          </div>

          {/* 1. Group Info Display */}
          <div className="flex flex-col items-center py-6 text-center">
            <div className="w-20 h-20 bg-purple-600 rounded-full flex items-center justify-center shadow-lg mb-3">
              <Users className="size-10 text-white" />
            </div>
            <h3 className="text-xl font-bold tracking-wide">{roomName || "Anonymous Group"}</h3>
            <span className="text-xs text-purple-400 mt-1 font-medium bg-purple-950/50 px-2.5 py-0.5 rounded-full border border-purple-900/40">
              {memberCount} members online
            </span>
            <p className="text-sm text-gray-400 mt-4 px-2 leading-relaxed">
              {description}
            </p>
          </div>

          {groupId && (
            <section
              aria-labelledby="group-notification-preferences-title"
              aria-busy={isLoadingPreference || isSavingPreference}
              className="mt-4 bg-gray-950 p-4 rounded-xl border border-gray-800/60"
            >
              <h3
                id="group-notification-preferences-title"
                className="text-xs font-semibold text-gray-300 uppercase tracking-wider flex items-center gap-2"
              >
                <BellOff aria-hidden="true" className="size-4" />
                Notifications
              </h3>
              <p className="text-xs text-gray-400 mt-2">
                {!hasLoadedPreference
                  ? 'Notification preference status is not available.'
                  : isMuted
                  ? mutedUntil
                    ? `Muted until ${new Date(mutedUntil).toLocaleString()}.`
                    : 'Muted indefinitely.'
                  : 'Notifications for this group are on.'}
              </p>

              {isLoadingPreference && (
                <p role="status" className="text-xs text-gray-400 mt-2">
                  Loading notification preferences…
                </p>
              )}
              {preferenceError && (
                <p role="alert" className="text-xs text-red-400 mt-2">
                  {preferenceError}
                </p>
              )}
              {preferenceFeedback && (
                <p role="status" className="text-xs text-green-400 mt-2">
                  {preferenceFeedback}
                </p>
              )}

              <label
                htmlFor="group-notification-mute-duration"
                className="block text-xs text-gray-400 mt-3 mb-1.5"
              >
                Mute duration
              </label>
              <select
                id="group-notification-mute-duration"
                value={muteDuration}
                onChange={(event) => setMuteDuration(event.target.value)}
                disabled={isLoadingPreference || isSavingPreference}
                className="w-full rounded-lg border border-gray-700 bg-gray-900 px-3 py-2 text-sm text-gray-100 focus:outline-none focus:ring-2 focus:ring-purple-500 disabled:opacity-60"
              >
                <option value="one_hour">1 hour</option>
                <option value="eight_hours">8 hours</option>
                <option value="one_day">24 hours</option>
                <option value="indefinite">Indefinitely</option>
              </select>
              <button
                type="button"
                onClick={() => void saveNotificationPreference(muteDuration)}
                disabled={isLoadingPreference || isSavingPreference}
                className="w-full mt-3 rounded-lg bg-purple-600 px-3 py-2 text-sm font-medium text-white hover:bg-purple-700 disabled:opacity-60"
              >
                {isSavingPreference
                  ? 'Saving…'
                  : isMuted
                    ? 'Update mute duration'
                    : 'Mute notifications'}
              </button>
              {isMuted && (
                <button
                  type="button"
                  onClick={() => void saveNotificationPreference('unmuted')}
                  disabled={isLoadingPreference || isSavingPreference}
                  className="w-full mt-2 rounded-lg border border-gray-700 px-3 py-2 text-sm font-medium text-gray-100 hover:bg-gray-800 disabled:opacity-60"
                >
                  {isSavingPreference ? 'Saving…' : 'Unmute group'}
                </button>
              )}
            </section>
          )}

          {/* 2. Invite Members Section */}
          <div className="mt-4 bg-gray-950 p-4 rounded-xl border border-gray-800/60">
            <label className="text-xs font-semibold text-gray-400 uppercase tracking-wider block mb-2">
              Invitations
            </label>
            <p className="text-xs text-gray-400 mb-3">
              Share a code so others can join this group.
            </p>
            <InviteMembersDialog
              inviteCode={inviteCode}
              groupName={roomName}
              triggerClassName="w-full justify-center bg-purple-600 border-purple-600 text-white hover:bg-purple-700 hover:text-white py-2.5 rounded-xl"
            />
          </div>
        </div>

        {/* 3. Option to Leave the Group */}
        <div className="pt-4 border-t border-gray-800">
          <button
            onClick={() => setShowConfirmLeave(true)}
            className="w-full flex items-center justify-center gap-2 bg-red-950/30 hover:bg-red-600 border border-red-900/50 hover:border-red-500 text-red-400 hover:text-white font-medium py-2.5 px-4 rounded-xl transition-all shadow-sm"
          >
            <LogOut className="size-4" />
            Leave Group
          </button>
        </div>
      </div>

      {/* Confirmation Safety Dialog Modal */}
      {showConfirmLeave && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="fixed inset-0 bg-black/70" onClick={() => setShowConfirmLeave(false)} />
          <div className="bg-gray-900 border border-gray-800 rounded-2xl max-w-sm w-full p-6 shadow-2xl z-10 text-center animate-scale-up">
            <h4 className="text-lg font-bold text-gray-100">Leave Group?</h4>
            <p className="text-sm text-gray-400 mt-2">
              Are you sure you want to leave <strong>{roomName || "this group"}</strong>? You will lose access to this encrypted chat workspace history.
            </p>
            <div className="flex gap-3 mt-5">
              <button
                onClick={() => setShowConfirmLeave(false)}
                className="flex-1 bg-gray-800 hover:bg-gray-700 text-gray-300 font-medium py-2 rounded-xl transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={handleLeaveGroup}
                className="flex-1 bg-red-600 hover:bg-red-700 text-white font-medium py-2 rounded-xl transition-colors shadow-md"
              >
                Yes, Leave
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};