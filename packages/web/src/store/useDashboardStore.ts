import {
  type ApprovalDecideRequest,
  type ApprovalRequest,
  type SessionState,
  type WsEvent,
  getDaemonBaseUrl,
} from '@agy-deck/shared';
import { create } from 'zustand';
import {
  ApiClientError,
  archiveSession as archiveSessionRequest,
  decideApproval as decideApprovalRequest,
  fetchSessions,
} from '../api/client.js';
import { type MissionControlGroupBy } from '../features/mission-control/mission-control-utils.js';

export type ConnectionStatus =
  'connecting' | 'connected' | 'disconnected' | 'reconnecting';

export type InspectorTab = 'activity' | 'diff' | 'reply';

export interface DashboardState {
  apiBaseUrl: string;
  connectionStatus: ConnectionStatus;
  sessionsById: Record<string, SessionState>;
  approvalsById: Record<string, ApprovalRequest>;
  selectedSessionId: string | null;
  inspectorTab: InspectorTab;
  missionControlGroupBy: MissionControlGroupBy;
  showArchivedSessions: boolean;
  submittingApprovalIds: Record<string, boolean>;
  approvalErrors: Record<string, string>;
  archivingSessionIds: Record<string, boolean>;
  archiveErrors: Record<string, string>;
  handoffSessionId: string | null;
}

export interface DashboardActions {
  setApiBaseUrl: (url: string) => void;
  setConnectionStatus: (status: ConnectionStatus) => void;
  applyWsEvent: (event: WsEvent) => void;
  selectSession: (sessionId: string | null) => void;
  openInspector: (sessionId: string, tab?: InspectorTab) => void;
  setMissionControlGroupBy: (mode: MissionControlGroupBy) => void;
  setShowArchivedSessions: (show: boolean) => void;
  refreshSnapshot: () => Promise<void>;
  decideApproval: (id: string, payload: ApprovalDecideRequest) => Promise<void>;
  archiveSession: (id: string) => Promise<void>;
  openHandoff: (sessionId: string) => void;
  closeHandoff: () => void;
  reset: () => void;
}

export type DashboardStore = DashboardState & DashboardActions;

function createInitialState(): DashboardState {
  return {
    apiBaseUrl: getDaemonBaseUrl(),
    connectionStatus: 'disconnected',
    sessionsById: {},
    approvalsById: {},
    selectedSessionId: null,
    inspectorTab: 'activity',
    missionControlGroupBy: 'status',
    showArchivedSessions: false,
    submittingApprovalIds: {},
    approvalErrors: {},
    archivingSessionIds: {},
    archiveErrors: {},
    handoffSessionId: null,
  };
}

function omitKey<T>(
  record: Readonly<Record<string, T>>,
  key: string,
): Record<string, T> {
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

/** Shared Zustand store for Mission Control, Inspector, and WS state. */
export const useDashboardStore = create<DashboardStore>((set, get) => ({
  ...createInitialState(),

  setApiBaseUrl: (url) => {
    set({ apiBaseUrl: url });
  },

  setConnectionStatus: (status) => {
    set({ connectionStatus: status });
  },

  applyWsEvent: (event) => {
    switch (event.type) {
      case 'INIT_STATE': {
        const nextSessions: Record<string, SessionState> = {};
        for (const session of event.payload.sessions) {
          nextSessions[session.id] = session;
        }
        const nextApprovals: Record<string, ApprovalRequest> = {};
        for (const approval of event.payload.approvals) {
          nextApprovals[approval.id] = approval;
        }
        set((state) => ({
          sessionsById: nextSessions,
          approvalsById: nextApprovals,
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
        }));
        return;
      }
      case 'SESSION_UPSERT': {
        const session = event.payload;
        set((state) => ({
          sessionsById: {
            ...state.sessionsById,
            [session.id]: session,
          },
          archiveErrors:
            session.status === 'archived'
              ? omitKey(state.archiveErrors, session.id)
              : state.archiveErrors,
        }));
        return;
      }
      case 'APPROVAL_CREATED': {
        const approval = event.payload;
        set((state) => ({
          approvalsById: {
            ...state.approvalsById,
            [approval.id]: approval,
          },
        }));
        return;
      }
      case 'APPROVAL_RESOLVED': {
        const approval = event.payload;
        set((state) => ({
          approvalsById: {
            ...state.approvalsById,
            [approval.id]: approval,
          },
          submittingApprovalIds: omitKey(
            state.submittingApprovalIds,
            approval.id,
          ),
          approvalErrors: omitKey(state.approvalErrors, approval.id),
        }));
        return;
      }
    }
  },

  selectSession: (sessionId) => {
    set({
      selectedSessionId: sessionId,
      inspectorTab: 'activity',
    });
  },

  openInspector: (sessionId, tab = 'activity') => {
    set({
      selectedSessionId: sessionId,
      inspectorTab: tab,
    });
  },

  setMissionControlGroupBy: (mode) => {
    set({ missionControlGroupBy: mode });
  },

  setShowArchivedSessions: (show) => {
    set({ showArchivedSessions: show });
  },

  refreshSnapshot: async () => {
    const snapshot = await fetchSessions(get().apiBaseUrl);
    get().applyWsEvent({ type: 'INIT_STATE', payload: snapshot });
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
      const response = await decideApprovalRequest(
        id,
        payload,
        get().apiBaseUrl,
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
        error instanceof ApiClientError &&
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
      const response = await archiveSessionRequest(id, get().apiBaseUrl);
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

  openHandoff: (sessionId) => {
    set({ handoffSessionId: sessionId });
  },

  closeHandoff: () => {
    set({ handoffSessionId: null });
  },

  reset: () => {
    set(createInitialState());
  },
}));
