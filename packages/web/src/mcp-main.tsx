import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import './index.css';
import { createMcpAppTransport } from './transport/mcp-app-transport.js';
import { setDashboardTransport } from './transport/registry.js';

const transport = createMcpAppTransport();
setDashboardTransport(transport);

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error('Missing #root element in mcp.html');
}

createRoot(rootElement).render(
  <StrictMode>
    <App showDevTools={import.meta.env.DEV} />
  </StrictMode>,
);
