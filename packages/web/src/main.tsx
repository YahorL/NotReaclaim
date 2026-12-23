import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import { QueryClientProvider } from '@tanstack/react-query';
import { App } from './app/App';
import { AppErrorBoundary } from './app/shell/PageErrorBoundary';
import { ROUTER_OPTIONS } from './app/routerOptions';
import { ApiProvider } from './api/ApiProvider';
import { AuthProvider } from './auth/AuthContext';
import { createApiClient } from './api/client';
import { apiBaseUrl } from './api/baseUrl';
import { createQueryClient } from './api/queryClient';
import { tokenStore } from './auth/tokenStore';
import './index.css';

const queryClient = createQueryClient({
  onUnauthorized: () => {
    tokenStore.clear();
    window.location.assign('/signin');
  },
});
const api = createApiClient({
  baseUrl: apiBaseUrl(),
  getToken: () => tokenStore.get()?.token ?? null,
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AppErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <ApiProvider client={api}>
          <BrowserRouter {...ROUTER_OPTIONS}>
            <AuthProvider>
              <App />
            </AuthProvider>
          </BrowserRouter>
        </ApiProvider>
      </QueryClientProvider>
    </AppErrorBoundary>
  </StrictMode>,
);
