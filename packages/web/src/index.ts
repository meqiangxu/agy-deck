export { App, type AppProps } from './App.js';
export {
  DaemonApiError,
  archiveSession,
  createDaemonApiClient,
  createSession,
  decideApproval,
  fetchSessionDiff,
  fetchSessions,
  isRouteUnavailableError,
  postSessionHandoff,
  postSessionReply,
  seedMockData,
  type DaemonApiClient,
  type DaemonApiClientOptions,
  type SessionActionRequestOptions,
} from './api/client.js';
export {
  HandoffModal,
  type HandoffModalProps,
  type SessionHandoffSender,
} from './components/HandoffModal.js';
export {
  NewSessionModal,
  type NewSessionModalProps,
  type SessionCreator,
  formatCliLaunchCommand,
} from './components/NewSessionModal.js';
export {
  StatusBadge,
  type StatusBadgeProps,
} from './components/common/StatusBadge.js';
export {
  type DiffViewerTone,
  MAX_INITIAL_EXPANDED_FILES,
  MAX_INITIAL_EXPANDED_LINES,
  UnifiedDiffViewer,
  type UnifiedDiffViewerProps,
  computeInitialCollapsedFiles,
  truncatePreviewText,
  truncateUnifiedDiffText,
} from './components/diff/UnifiedDiffViewer.js';
export {
  type DiffLoadState,
  type UseSessionDiffOptions,
  type UseSessionDiffResult,
  useSessionDiff,
} from './components/diff/useSessionDiff.js';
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
  type ReplySubmitState,
  type UseSessionReplyComposerOptions,
  type UseSessionReplyComposerResult,
  formatSessionReplyError,
  useSessionReplyComposer,
} from './hooks/useSessionReplyComposer.js';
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
  type MissionControlGroupBy,
  type SessionGroup,
  type StatusLaneId,
  clampContextUsagePct,
  getContextUsageLevel,
  getErrorSessions,
  getStatusLane,
  groupSessionsByRepo,
  groupSessionsByStatus,
  isEditableKeyboardTarget,
  resolveConflictPeerTitles,
} from './features/mission-control/mission-control-utils.js';
export {
  ReviewFeedbackBar,
  type ReviewFeedbackBarProps,
} from './features/review-inbox/ReviewFeedbackBar.js';
export {
  ReviewInboxView,
  type ReviewInboxViewProps,
} from './features/review-inbox/ReviewInboxView.js';
export {
  ReviewSessionList,
  type ReviewSessionListProps,
} from './features/review-inbox/ReviewSessionList.js';
export {
  DEFAULT_MAX_ACTIVITY_ENTRIES,
  EMPTY_SESSION_ACTIVITIES,
  type SessionActivityEntry,
  type TimelineFilter,
  type TimelineItem,
  appendSessionActivity,
  buildSessionTimeline,
  createReplyActivityEntry,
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
  getBaseName,
  getSessionConflictingFiles,
  getUniqueConflictCount,
  normalizePosixPath,
  normalizeSessionDirtyFileKey,
} from './lib/repo-grouping.js';
export {
  type FormattedToolInput,
  formatToolInput,
  formatToolInputSummary,
  safeFormatToolInputJson,
} from './lib/tool-input.js';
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
  DEFAULT_MAX_RECENT_DIRECTORIES,
  getPendingApprovals,
  selectDashboardCounts,
  selectOrderedApprovals,
  selectOrderedSessions,
  selectOtherSessionsDirtyFileKeys,
  selectPendingApprovalCount,
  selectPendingApprovals,
  selectRecentDirectories,
  selectReviewSessionCount,
  selectReviewSessions,
  selectSessionCount,
} from './store/selectors.js';
export {
  type HttpWsTransportOptions,
  createHttpWsTransport,
} from './transport/http-ws-transport.js';
export {
  McpAppTransport,
  type McpAppLike,
  type McpAppTransportOptions,
  type VisibilityDocumentLike,
  createMcpAppTransport,
  toFileUri,
} from './transport/mcp-app-transport.js';
export {
  getDashboardTransport,
  resetDashboardTransport,
  setDashboardTransport,
  subscribeTransportChange,
  useDashboardTransport,
} from './transport/registry.js';
export {
  type DashboardTransport,
  type DashboardTransportMode,
  type TransportHostCapabilities,
  type TransportNavigationHint,
  type TransportSubscribeHandlers,
  type TransportSubscribeOptions,
} from './transport/types.js';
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
