import {
  type ApprovalDecideRequest,
  type ApprovalRequest,
  type InitStatePayload,
  type SessionState,
  type WsEvent,
} from '@agy-deck/shared';
import { useStore } from 'zustand';
import { createStore, type StoreApi } from 'zustand/vanilla';
import { DaemonApiError } from '../api/client.js';
import { getDashboardTransport } from '../transport/registry.js';
import { type MissionControlGroupBy } from '../features/mission-control/mission-control-utils.js';
import {
  DEFAULT_MAX_ACTIVITY_ENTRIES,
  EMPTY_SESSION_ACTIVITIES,
  type SessionActivityEntry,
  appendSessionActivity,
  createReplyActivityEntry,
} from '../lib/activity-feed.js';

/** WebSocket connection status for the daemon feed. */
export type ConnectionStatus = 'connected' | 'connecting' | 'disconnected';

/** Primary workspace views available in the left navigation rail. */
export type DashboardView =
  'mission-control' | 'review-inbox' | 'repos-worktrees';

/** Tabs available inside the right-hand session inspector drawer. */
export type InspectorTab = 'activity' | 'diff' | 'reply';

/** Live header badge counts derived from active sessions. */
export interface DashboardCounts {
  running: number;
  blocked: number;
  review: number;
}

/** Reactive state held by the dashboard Zustand store. */
export interface DashboardState {
  sessions: Record<string, SessionState>;
  approvals: Record<string, ApprovalRequest>;
  activityBySessionId: Record<string, readonly SessionActivityEntry[]>;
  replyRevisionBySessionId: Record<string, number>;
  connectionStatus: ConnectionStatus;
  hasHydrated: boolean;
  lastError: string | null;
  activeView: DashboardView;
  selectedSessionId: string | null;
  reviewSessionId: string | null;
  inspectorTab: InspectorTab;
  isNewSessionModalOpen: boolean;
  missionControlGroupBy: MissionControlGroupBy;
  showArchivedSessions: boolean;
  submittingApprovalIds: Record<string, boolean>;
  approvalErrors: Record<string, string>;
  archivingSessionIds: Record<string, boolean>;
  archiveErrors: Record<string, string>;
  handoffSessionId: string | null;
}

/** Actions mutating the dashboard Zustand store. */
export interface DashboardActions {
  applyWsEvent: (event: WsEvent) => void;
  hydrateSnapshot: (
    snapshot: InitStatePayload,
    options?: { readonly clearLastError?: boolean },
  ) => void;
  setConnectionStatus: (status: ConnectionStatus) => void;
  setLastError: (error: string | null) => void;
  setActiveView: (view: DashboardView) => void;
  selectReviewSession: (sessionId: string) => void;
  selectSession: (sessionId: string | null, tab?: InspectorTab) => void;
  setInspectorTab: (tab: InspectorTab) => void;
  closeInspector: () => void;
  recordQuickReply: (
    sessionId: string,
    message: string,
    timestamp: number,
  ) => void;
  setNewSessionModalOpen: (open: boolean) => void;
  setMissionControlGroupBy: (mode: MissionControlGroupBy) => void;
  setShowArchivedSessions: (show: boolean) => void;
  refreshSnapshot: () => Promise<void>;
  decideApproval: (id: string, payload: ApprovalDecideRequest) => Promise<void>;
  archiveSession: (id: string) => Promise<void>;
  openHandoff: (sessionId: string) => void;
  closeHandoff: () => void;
  reset: () => void;
}

/** Combined state and actions for the dashboard store. */
export type DashboardStore = DashboardState & DashboardActions;

function createInitialState(): DashboardState {
  return {
    sessions: {},
    approvals: {},
    activityBySessionId: {},
    replyRevisionBySessionId: {},
    connectionStatus: 'disconnected',
    hasHydrated: false,
    lastError: null,
    activeView: 'mission-control',
    selectedSessionId: null,
    reviewSessionId: null,
    inspectorTab: 'activity',
    isNewSessionModalOpen: false,
    missionControlGroupBy: 'status',
    showArchivedSessions: false,
    submittingApprovalIds: {},
    approvalErrors: {},
    archivingSessionIds: {},
    archiveErrors: {},
    handoffSessionId: null,
  };
}

function indexById<T extends { id: string }>(items: T[]): Record<string, T> {
  const record: Record<string, T> = {};
  for (const item of items) {
    record[item.id] = item;
  }
  return record;
}

function omitKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!Object.hasOwn(record, key)) {
    return record;
  }
  const next: Record<string, T> = {};
  for (const [entryKey, value] of Object.entries(record)) {
    if (entryKey !== key) {
      next[entryKey] = value;
    }
  }
  return next;
}

function pruneByKeys<T>(
  record: Readonly<Record<string, T>>,
  shouldKeep: (key: string) => boolean,
): Record<string, T> {
  const next: Record<string, T> = {};
  for (const [key, value] of Object.entries(record)) {
    if (shouldKeep(key)) {
      next[key] = value;
    }
  }
  return next;
}

function formatErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return fallback;
}

interface HydrateStateOptions {
  readonly clearLastError: boolean;
}

function buildHydratedState(
  state: DashboardState,
  snapshot: InitStatePayload,
  options: HydrateStateOptions,
): Partial<DashboardState> {
  const nextSessions = indexById(snapshot.sessions);
  const nextApprovals = indexById(snapshot.approvals);
  const nextActivity: Record<string, readonly SessionActivityEntry[]> = {};
  let activityChanged =
    Object.keys(state.activityBySessionId).length !== snapshot.sessions.length;

  for (const session of snapshot.sessions) {
    const prevSession = state.sessions[session.id];
    const existingLog =
      state.activityBySessionId[session.id] ?? EMPTY_SESSION_ACTIVITIES;
    const updatedLog = appendSessionActivity(existingLog, prevSession, session);
    nextActivity[session.id] = updatedLog;
    if (
      updatedLog !== existingLog ||
      !Object.hasOwn(state.activityBySessionId, session.id)
    ) {
      activityChanged = true;
    }
  }

  const selectedExists =
    state.selectedSessionId !== null &&
    Object.hasOwn(nextSessions, state.selectedSessionId);
  const handoffExists =
    state.handoffSessionId !== null &&
    Object.hasOwn(nextSessions, state.handoffSessionId);

  return {
    sessions: nextSessions,
    approvals: nextApprovals,
    activityBySessionId: activityChanged
      ? nextActivity
      : state.activityBySessionId,
    hasHydrated: true,
    ...(options.clearLastError ? { lastError: null } : {}),
    selectedSessionId: selectedExists ? state.selectedSessionId : null,
    handoffSessionId: handoffExists ? state.handoffSessionId : null,
    submittingApprovalIds: pruneByKeys(
      state.submittingApprovalIds,
      (id) => nextApprovals[id]?.status === 'pending',
    ),
    approvalErrors: pruneByKeys(
      state.approvalErrors,
      (id) => nextApprovals[id]?.status === 'pending',
    ),
    archiveErrors: pruneByKeys(
      state.archiveErrors,
      (id) =>
        nextSessions[id] !== undefined &&
        nextSessions[id].status !== 'archived',
    ),
    replyRevisionBySessionId: pruneByKeys(
      state.replyRevisionBySessionId,
      (id) => Object.hasOwn(nextSessions, id),
    ),
  };
}

/** Creates an isolated vanilla Zustand store instance for the dashboard. */
export function createDashboardStore(): StoreApi<DashboardStore> {
  let wsEventSeq = 0;
  let latestRefreshToken = 0;

  return createStore<DashboardStore>((set, get) => ({
    ...createInitialState(),

    hydrateSnapshot: (snapshot, options) => {
      latestRefreshToken += 1;
      set((state) =>
        buildHydratedState(state, snapshot, {
          clearLastError: options?.clearLastError ?? true,
        }),
      );
    },

    applyWsEvent: (event) => {
      switch (event.type) {
        case 'INIT_STATE': {
          wsEventSeq += 1;
          set((state) =>
            buildHydratedState(state, event.payload, {
              clearLastError: true,
            }),
          );
          break;
        }
        case 'SESSION_UPSERT': {
          const session = event.payload;
          set((state) => {
            const prevSession = state.sessions[session.id];
            if (
              prevSession !== undefined &&
              session.updatedAt < prevSession.updatedAt
            ) {
              return state;
            }
            wsEventSeq += 1;
            const existingLog =
              state.activityBySessionId[session.id] ?? EMPTY_SESSION_ACTIVITIES;
            const updatedLog = appendSessionActivity(
              existingLog,
              prevSession,
              session,
            );
            return {
              sessions: {
                ...state.sessions,
                [session.id]: session,
              },
              activityBySessionId:
                updatedLog === existingLog
                  ? state.activityBySessionId
                  : {
                      ...state.activityBySessionId,
                      [session.id]: updatedLog,
                    },
              archiveErrors:
                session.status === 'archived'
                  ? omitKey(state.archiveErrors, session.id)
                  : state.archiveErrors,
            };
          });
          break;
        }
        case 'APPROVAL_CREATED': {
          const approval = event.payload;
          set((state) => {
            const existing = state.approvals[approval.id];
            if (existing !== undefined && existing.status !== 'pending') {
              return state;
            }
            wsEventSeq += 1;
            return {
              approvals: {
                ...state.approvals,
                [approval.id]: approval,
              },
            };
          });
          break;
        }
        case 'APPROVAL_RESOLVED': {
          const resolved = event.payload;
          wsEventSeq += 1;
          set((state) => {
            const existing = state.approvals[resolved.id];
            const nextApproval: ApprovalRequest = existing
              ? {
                  ...existing,
                  ...resolved,
                }
              : resolved;
            return {
              approvals: {
                ...state.approvals,
                [resolved.id]: nextApproval,
              },
              submittingApprovalIds: omitKey(
                state.submittingApprovalIds,
                resolved.id,
              ),
              approvalErrors: omitKey(state.approvalErrors, resolved.id),
            };
          });
          break;
        }
      }
    },

    setConnectionStatus: (connectionStatus) => {
      set({ connectionStatus });
    },

    setLastError: (lastError) => {
      set({ lastError });
    },

    setActiveView: (activeView) => {
      set(
        activeView === 'review-inbox'
          ? { activeView }
          : { activeView, reviewSessionId: null },
      );
    },

    selectReviewSession: (reviewSessionId) => {
      set({ reviewSessionId });
    },

    selectSession: (selectedSessionId, tab) => {
      set((state) => ({
        selectedSessionId,
        inspectorTab: tab ?? state.inspectorTab,
      }));
    },

    setInspectorTab: (inspectorTab) => {
      set({ inspectorTab });
    },

    closeInspector: () => {
      set({ selectedSessionId: null });
    },

    recordQuickReply: (sessionId, message, timestamp) => {
      set((state) => {
        const existing =
          state.activityBySessionId[sessionId] ?? EMPTY_SESSION_ACTIVITIES;
        const entry = createReplyActivityEntry(sessionId, message, timestamp);
        const combined = [...existing, entry];
        const bounded =
          combined.length > DEFAULT_MAX_ACTIVITY_ENTRIES
            ? combined.slice(combined.length - DEFAULT_MAX_ACTIVITY_ENTRIES)
            : combined;

        return {
          activityBySessionId: {
            ...state.activityBySessionId,
            [sessionId]: bounded,
          },
          replyRevisionBySessionId: {
            ...state.replyRevisionBySessionId,
            [sessionId]: (state.replyRevisionBySessionId[sessionId] ?? 0) + 1,
          },
        };
      });
    },

    setNewSessionModalOpen: (isNewSessionModalOpen) => {
      set({ isNewSessionModalOpen });
    },

    setMissionControlGroupBy: (missionControlGroupBy) => {
      set({ missionControlGroupBy });
    },

    setShowArchivedSessions: (showArchivedSessions) => {
      set({ showArchivedSessions });
    },

    refreshSnapshot: async () => {
      const seqAtStart = wsEventSeq;
      latestRefreshToken += 1;
      const refreshToken = latestRefreshToken;
      const snapshot = await getDashboardTransport().getSessions();
      if (wsEventSeq !== seqAtStart || refreshToken !== latestRefreshToken) {
        return;
      }
      set((state) =>
        buildHydratedState(state, snapshot, { clearLastError: false }),
      );
    },

    decideApproval: async (id, payload) => {
      if (get().submittingApprovalIds[id]) {
        return;
      }

      set((state) => ({
        submittingApprovalIds: {
          ...state.submittingApprovalIds,
          [id]: true,
        },
        approvalErrors: omitKey(state.approvalErrors, id),
      }));

      try {
        const response = await getDashboardTransport().decideApproval(
          id,
          payload,
        );
        get().applyWsEvent({
          type: 'APPROVAL_RESOLVED',
          payload: response.approval,
        });
      } catch (error) {
        const message = formatErrorMessage(
          error,
          'Failed to submit approval decision.',
        );
        set((state) => ({
          submittingApprovalIds: omitKey(state.submittingApprovalIds, id),
          approvalErrors: {
            ...state.approvalErrors,
            [id]: message,
          },
        }));

        if (
          error instanceof DaemonApiError &&
          (error.status === 404 || error.status === 409)
        ) {
          try {
            await get().refreshSnapshot();
          } catch {
            // Preserve inline error if snapshot refresh also fails.
          }
        }
      }
    },

    archiveSession: async (id) => {
      if (get().archivingSessionIds[id]) {
        return;
      }

      set((state) => ({
        archivingSessionIds: {
          ...state.archivingSessionIds,
          [id]: true,
        },
        archiveErrors: omitKey(state.archiveErrors, id),
      }));

      try {
        const response = await getDashboardTransport().archiveSession(id);
        get().applyWsEvent({
          type: 'SESSION_UPSERT',
          payload: response.session,
        });
      } catch (error) {
        const message = formatErrorMessage(error, 'Failed to archive session.');
        set((state) => ({
          archiveErrors: {
            ...state.archiveErrors,
            [id]: message,
          },
        }));
      } finally {
        set((state) => ({
          archivingSessionIds: omitKey(state.archivingSessionIds, id),
        }));
      }
    },

    openHandoff: (handoffSessionId) => {
      set({ handoffSessionId });
    },

    closeHandoff: () => {
      set({ handoffSessionId: null });
    },

    reset: () => {
      wsEventSeq += 1;
      latestRefreshToken += 1;
      set(createInitialState());
    },
  }));
}

/** Shared singleton dashboard store used by the React application. */
export const dashboardStore = createDashboardStore();

/** React hook subscribing to the shared dashboard Zustand store. */
export function useDashboardStore(): DashboardStore;
export function useDashboardStore<T>(selector: (state: DashboardStore) => T): T;
export function useDashboardStore<T>(
  selector?: (state: DashboardStore) => T,
): DashboardStore | T {
  if (selector) {
    return useStore(dashboardStore, selector);
  }
  return useStore(dashboardStore);
}
