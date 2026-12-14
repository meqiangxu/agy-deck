export { App, type AppProps } from './App.js';
export {
  DaemonApiError,
  archiveSession,
  createDaemonApiClient,
  decideApproval,
  fetchSessions,
  seedMockData,
  type DaemonApiClient,
  type DaemonApiClientOptions,
} from './api/client.js';
export {
  StatusBadge,
  type StatusBadgeProps,
} from './components/common/StatusBadge.js';
export {
  CodeDiffTab,
  MAX_DIFF_PREVIEW_CHARS,
  MAX_UNTRACKED_PREVIEW_CHARS,
  type CodeDiffTabProps,
  type SessionDiffFetcher,
} from './components/inspector/CodeDiffTab.js';
export {
  InspectorDrawer,
  type InspectorDrawerProps,
} from './components/inspector/InspectorDrawer.js';
export {
  InspectorHeader,
  type InspectorHeaderProps,
} from './components/inspector/InspectorHeader.js';
export {
  LiveActivityTab,
  type LiveActivityTabProps,
} from './components/inspector/LiveActivityTab.js';
export {
  QuickReplyTab,
  type QuickReplyTabProps,
  type SessionReplySender,
} from './components/inspector/QuickReplyTab.js';
export {
  RepoGroupCard,
  type RepoGroupCardProps,
} from './components/repos/RepoGroupCard.js';
export { ReposWorktreesView } from './components/repos/ReposWorktreesView.js';
export {
  getDefaultApiBaseUrl,
  getDefaultWsUrl,
  resolveApiBaseUrl,
  resolveWsUrl,
} from './config/endpoints.js';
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
  DEFAULT_MAX_ACTIVITY_ENTRIES,
  EMPTY_SESSION_ACTIVITIES,
  type SessionActivityEntry,
  type TimelineFilter,
  type TimelineItem,
  appendSessionActivity,
  buildSessionTimeline,
  createReplyActivityEntry,
  formatToolInputSummary,
} from './lib/activity-feed.js';
export {
  type BuildRepoWorktreeOptions,
  type NonGitDirectoryGroup,
  type OverlappingFileInfo,
  type RepoGroup,
  type RepoWorktreeViewModel,
  type WorktreeGroup,
  buildRepoWorktreeModel,
  findSessionForDirtyFile,
  getSessionConflictingFiles,
  normalizePosixPath,
  normalizeSessionDirtyFileKey,
} from './lib/repo-grouping.js';
export {
  type SessionActionRequestOptions,
  SessionEndpointError,
  fetchSessionDiff,
  postSessionReply,
} from './lib/session-actions-api.js';
export {
  createDashboardStore,
  dashboardStore,
  useDashboardStore,
  type ConnectionStatus,
  type DashboardActions,
  type DashboardCounts,
  type DashboardState,
  type DashboardStore,
  type DashboardView,
  type InspectorTab,
} from './store/dashboard-store.js';
export {
  selectDashboardCounts,
  selectOrderedApprovals,
  selectOrderedSessions,
  selectPendingApprovalCount,
  selectPendingApprovals,
  selectReviewSessionCount,
  selectReviewSessions,
  selectSessionCount,
} from './store/selectors.js';
export {
  useDaemonConnection,
  type UseDaemonConnectionOptions,
} from './ws/use-daemon-connection.js';
export {
  DaemonWsClient,
  computeReconnectDelayMs,
  type DaemonWsClientOptions,
  type ReconnectDelayOptions,
  type WebSocketLike,
} from './ws/ws-client.js';
