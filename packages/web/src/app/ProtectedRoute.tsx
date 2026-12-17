import { Navigate, Outlet } from 'react-router';
import { useAuth } from '../auth/AuthContext';

export function ProtectedRoute() {
  const { token } = useAuth();
  return token ? <Outlet /> : <Navigate to="/signin" replace />;
}
