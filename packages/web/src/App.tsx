import { MissionControlView } from './features/mission-control/MissionControlView.js';

/** Root Mission Control workspace shell. */
export function App() {
  return (
    <main className="min-h-screen bg-slate-950 p-6 text-slate-100">
      <div className="mx-auto max-w-7xl">
        <MissionControlView />
      </div>
    </main>
  );
}
