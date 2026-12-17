import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import { QueryClientProvider } from '@tanstack/react-query';
import { App } from './app/App';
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
    <QueryClientProvider client={queryClient}>
      <ApiProvider client={api}>
        {/* useTransitions={false}: commit route changes synchronously, as on v6. v7's default wraps
            them in startTransition, which let AccountMenu's post-navigation focus land on the old
            page's heading before the new one rendered. */}
        <BrowserRouter useTransitions={false}>
          <AuthProvider>
            <App />
          </AuthProvider>
        </BrowserRouter>
      </ApiProvider>
    </QueryClientProvider>
  </StrictMode>,
);
