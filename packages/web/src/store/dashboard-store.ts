import {
  type ApprovalRequest,
  type InitStatePayload,
  type SessionState,
  type WsEvent,
} from '@agy-deck/shared';
import { useStore } from 'zustand';
import { createStore, type StoreApi } from 'zustand/vanilla';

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
  connectionStatus: ConnectionStatus;
  hasHydrated: boolean;
  lastError: string | null;
  activeView: DashboardView;
  selectedSessionId: string | null;
  inspectorTab: InspectorTab;
  isNewSessionModalOpen: boolean;
}

/** Actions mutating the dashboard Zustand store. */
export interface DashboardActions {
  applyWsEvent: (event: WsEvent) => void;
  hydrateSnapshot: (snapshot: InitStatePayload) => void;
  setConnectionStatus: (status: ConnectionStatus) => void;
  setLastError: (error: string | null) => void;
  setActiveView: (view: DashboardView) => void;
  selectSession: (sessionId: string | null, tab?: InspectorTab) => void;
  setInspectorTab: (tab: InspectorTab) => void;
  closeInspector: () => void;
  setNewSessionModalOpen: (open: boolean) => void;
  reset: () => void;
}

/** Combined state and actions for the dashboard store. */
export type DashboardStore = DashboardState & DashboardActions;

function createInitialState(): DashboardState {
  return {
    sessions: {},
    approvals: {},
    connectionStatus: 'disconnected',
    hasHydrated: false,
    lastError: null,
    activeView: 'mission-control',
    selectedSessionId: null,
    inspectorTab: 'activity',
    isNewSessionModalOpen: false,
  };
}

function indexById<T extends { id: string }>(items: T[]): Record<string, T> {
  const record: Record<string, T> = {};
  for (const item of items) {
    record[item.id] = item;
  }
  return record;
}

function buildHydratedState(
  state: DashboardState,
  snapshot: InitStatePayload,
): Partial<DashboardState> {
  const nextSessions = indexById(snapshot.sessions);
  const nextApprovals = indexById(snapshot.approvals);
  const selectedExists =
    state.selectedSessionId !== null &&
    Object.hasOwn(nextSessions, state.selectedSessionId);

  return {
    sessions: nextSessions,
    approvals: nextApprovals,
    hasHydrated: true,
    lastError: null,
    selectedSessionId: selectedExists ? state.selectedSessionId : null,
  };
}

/** Creates an isolated vanilla Zustand store instance for the dashboard. */
export function createDashboardStore(): StoreApi<DashboardStore> {
  return createStore<DashboardStore>((set) => ({
    ...createInitialState(),

    hydrateSnapshot: (snapshot) => {
      set((state) => buildHydratedState(state, snapshot));
    },

    applyWsEvent: (event) => {
      switch (event.type) {
        case 'INIT_STATE': {
          set((state) => buildHydratedState(state, event.payload));
          break;
        }
        case 'SESSION_UPSERT': {
          const session = event.payload;
          set((state) => ({
            sessions: {
              ...state.sessions,
              [session.id]: session,
            },
          }));
          break;
        }
        case 'APPROVAL_CREATED': {
          const approval = event.payload;
          set((state) => ({
            approvals: {
              ...state.approvals,
              [approval.id]: approval,
            },
          }));
          break;
        }
        case 'APPROVAL_RESOLVED': {
          const resolved = event.payload;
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
      set({ activeView });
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

    setNewSessionModalOpen: (isNewSessionModalOpen) => {
      set({ isNewSessionModalOpen });
    },

    reset: () => {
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
