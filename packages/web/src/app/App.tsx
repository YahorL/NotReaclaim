import { Routes, Route, Navigate } from 'react-router';
import { SignIn } from '../auth/SignIn';
import { Register } from '../auth/Register';
import { AuthCallback } from '../auth/AuthCallback';
import { ProtectedRoute } from './ProtectedRoute';
import { AppShell } from './AppShell';
import { Planner } from './pages/Planner';
import { Priorities } from './pages/Priorities';
import { Habits } from './pages/Habits';
import { Settings } from './pages/Settings';
import { Stats } from './pages/Stats';
import { Buffers } from './pages/Buffers';
import { Hours } from './pages/Hours';
import { NotFound } from './pages/NotFound';
import { useThemeSync } from '../theme/useTheme';

export function App() {
  useThemeSync();
  return (
    <Routes>
      <Route path="/signin" element={<SignIn />} />
      <Route path="/register" element={<Register />} />
      <Route path="/auth/callback" element={<AuthCallback />} />
      <Route element={<ProtectedRoute />}>
        <Route element={<AppShell />}>
          <Route path="/" element={<Planner />} />
          <Route path="/priorities" element={<Priorities />} />
          <Route path="/stats" element={<Stats />} />
          <Route path="/habits" element={<Habits />} />
          <Route path="/settings" element={<Settings />} />
          <Route path="/buffers" element={<Buffers />} />
          <Route path="/hours" element={<Hours />} />
          <Route path="/tasks" element={<Navigate to="/priorities" replace />} />
          <Route path="*" element={<NotFound />} />
        </Route>
      </Route>
    </Routes>
  );
}
