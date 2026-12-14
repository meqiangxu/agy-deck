import { getDaemonBaseUrl } from '@agy-deck/shared';

export const WEB_PACKAGE_NAME = '@agy-deck/web';

/** Returns the default local daemon HTTP base URL. */
export function getDefaultApiBaseUrl(): string {
  return getDaemonBaseUrl();
}

export { App, type AppProps } from './App.js';
export {
  StatusBadge,
  type StatusBadgeProps,
} from './components/common/StatusBadge.js';
export {
  CodeDiffTab,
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
  SessionCard,
  type SessionCardProps,
} from './components/mission-control/SessionCard.js';
export {
  RepoGroupCard,
  type RepoGroupCardProps,
} from './components/repos/RepoGroupCard.js';
export { ReposWorktreesView } from './components/repos/ReposWorktreesView.js';
export {
  DEFAULT_MAX_ACTIVITY_ENTRIES,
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
  type DashboardStore,
  type InspectorTab,
  type NavTab,
  useDashboardStore,
} from './store/dashboard-store.js';
