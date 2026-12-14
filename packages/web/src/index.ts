import { getDaemonBaseUrl } from '@agy-deck/shared';

/** Returns the default API base URL for the web dashboard client. */
export function getDefaultApiBaseUrl(): string {
  return getDaemonBaseUrl();
}

export { App } from './App.js';
export {
  ApiClientError,
  archiveSession,
  decideApproval,
  fetchSessions,
} from './api/client.js';
export {
  ApprovalCard,
  type ApprovalCardProps,
} from './features/mission-control/ApprovalCard.js';
export {
  AttentionQueue,
  type AttentionQueueProps,
} from './features/mission-control/AttentionQueue.js';
export {
  ContextUsageBar,
  type ContextUsageBarProps,
} from './features/mission-control/ContextUsageBar.js';
export {
  ErrorSessionCard,
  type ErrorSessionCardProps,
} from './features/mission-control/ErrorSessionCard.js';
export { MissionControlView } from './features/mission-control/MissionControlView.js';
export {
  SessionBoard,
  type SessionBoardProps,
} from './features/mission-control/SessionBoard.js';
export {
  SessionCard,
  type SessionCardProps,
} from './features/mission-control/SessionCard.js';
export {
  type ContextUsageLevel,
  type FormattedToolInput,
  type MissionControlGroupBy,
  type SessionGroup,
  type StatusLaneId,
  clampContextUsagePct,
  formatToolInput,
  getContextUsageLevel,
  getErrorSessions,
  getPendingApprovals,
  getStatusLane,
  groupSessionsByRepo,
  groupSessionsByStatus,
  isEditableKeyboardTarget,
  resolveConflictPeerTitles,
} from './features/mission-control/mission-control-utils.js';
export {
  type ConnectionStatus,
  type DashboardActions,
  type DashboardState,
  type DashboardStore,
  type InspectorTab,
  useDashboardStore,
} from './store/useDashboardStore.js';
