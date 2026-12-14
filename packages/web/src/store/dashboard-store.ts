import {
  type ApprovalRequest,
  type SessionState,
  type WsEvent,
} from '@agy-deck/shared';
import { create } from 'zustand';
import {
  type SessionActivityEntry,
  appendSessionActivity,
  createReplyActivityEntry,
} from '../lib/activity-feed.js';

/** Available tabs inside the right-hand Session Inspector drawer. */
export type InspectorTab = 'activity' | 'diff' | 'reply';

/** Top-level navigation views in the dashboard shell. */
export type NavTab = 'mission-control' | 'review-inbox' | 'repos';

/** Zustand store state and actions for the agy-deck dashboard. */
export interface DashboardStore {
  sessions: Record<string, SessionState>;
  approvals: Record<string, ApprovalRequest>;
  selectedSessionId: string | null;
  inspectorTab: InspectorTab;
  activeNav: NavTab;
  activityBySessionId: Record<string, SessionActivityEntry[]>;
  wsConnected: boolean;
  applyWsEvent: (event: WsEvent) => void;
  setWsConnected: (connected: boolean) => void;
  setActiveNav: (nav: NavTab) => void;
  openInspector: (sessionId: string, tab?: InspectorTab) => void;
  setInspectorTab: (tab: InspectorTab) => void;
  closeInspector: () => void;
  recordQuickReply: (
    sessionId: string,
    message: string,
    timestamp: number,
  ) => void;
  reset: () => void;
}

const initialState = {
  sessions: {} as Record<string, SessionState>,
  approvals: {} as Record<string, ApprovalRequest>,
  selectedSessionId: null as string | null,
  inspectorTab: 'activity' as InspectorTab,
  activeNav: 'mission-control' as NavTab,
  activityBySessionId: {} as Record<string, SessionActivityEntry[]>,
  wsConnected: false,
};

/** Global dashboard store hook. */
export const useDashboardStore = create<DashboardStore>((set) => ({
  ...initialState,

  applyWsEvent: (event) => {
    set((state) => {
      switch (event.type) {
        case 'INIT_STATE': {
          const nextSessions: Record<string, SessionState> = {};
          const nextActivity: Record<string, SessionActivityEntry[]> = {
            ...state.activityBySessionId,
          };

          for (const session of event.payload.sessions) {
            nextSessions[session.id] = session;
            const prevSession = state.sessions[session.id];
            const existingLog = nextActivity[session.id] ?? [];
            nextActivity[session.id] = appendSessionActivity(
              existingLog,
              prevSession,
              session,
            );
          }

          const nextApprovals: Record<string, ApprovalRequest> = {};
          for (const approval of event.payload.approvals) {
            nextApprovals[approval.id] = approval;
          }

          return {
            sessions: nextSessions,
            approvals: nextApprovals,
            activityBySessionId: nextActivity,
          };
        }

        case 'SESSION_UPSERT': {
          const session = event.payload;
          const prevSession = state.sessions[session.id];
          const existingLog = state.activityBySessionId[session.id] ?? [];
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
            activityBySessionId: {
              ...state.activityBySessionId,
              [session.id]: updatedLog,
            },
          };
        }

        case 'APPROVAL_CREATED':
        case 'APPROVAL_RESOLVED': {
          const approval = event.payload;
          return {
            approvals: {
              ...state.approvals,
              [approval.id]: approval,
            },
          };
        }
      }
    });
  },

  setWsConnected: (connected) => {
    set({ wsConnected: connected });
  },

  setActiveNav: (nav) => {
    set({ activeNav: nav });
  },

  openInspector: (sessionId, tab = 'activity') => {
    set({
      selectedSessionId: sessionId,
      inspectorTab: tab,
    });
  },

  setInspectorTab: (tab) => {
    set({ inspectorTab: tab });
  },

  closeInspector: () => {
    set({ selectedSessionId: null });
  },

  recordQuickReply: (sessionId, message, timestamp) => {
    set((state) => {
      const existing = state.activityBySessionId[sessionId] ?? [];
      const entry = createReplyActivityEntry(sessionId, message, timestamp);
      const combined = [...existing, entry];
      const bounded =
        combined.length > 100
          ? combined.slice(combined.length - 100)
          : combined;

      return {
        activityBySessionId: {
          ...state.activityBySessionId,
          [sessionId]: bounded,
        },
      };
    });
  },

  reset: () => {
    set({ ...initialState });
  },
}));
