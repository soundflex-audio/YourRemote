import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { PluginPreviewHarness } from './pages/preview/PluginPreviewHarness';
import './styles.css';

const params = new URLSearchParams(window.location.search);
const isPreviewMode = params.has('preview') || params.has('preview_plugin');

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      {isPreviewMode ? <PluginPreviewHarness /> : <App />}
    </React.StrictMode>,
  );
}
