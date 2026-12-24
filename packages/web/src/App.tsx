import { HandoffModal } from './components/HandoffModal.js';
import { MainWorkspace } from './components/MainWorkspace.js';
import { NewSessionModal } from './components/NewSessionModal.js';
import { SidebarNav } from './components/SidebarNav.js';
import { TopBar } from './components/TopBar.js';
import { InspectorDrawer } from './components/inspector/InspectorDrawer.js';
import { useDaemonConnection } from './ws/use-daemon-connection.js';

/** Props for {@link App}. */
export interface AppProps {
  connectWs?: boolean;
  wsUrl?: string;
  showDevTools?: boolean;
}

/** Root 4-zone Mission Control dashboard layout. */
export function App({
  connectWs = true,
  wsUrl,
  showDevTools = import.meta.env.DEV,
}: AppProps) {
  useDaemonConnection({
    enabled: connectWs,
    ...(wsUrl !== undefined ? { wsUrl } : {}),
  });

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-[var(--color-background-primary,#09090b)] text-[var(--color-text-primary,#f4f4f5)]">
      <TopBar showDevTools={showDevTools} />
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <SidebarNav />
        <MainWorkspace />
      </div>
      <InspectorDrawer />
      <HandoffModal />
      <NewSessionModal />
    </div>
  );
}
