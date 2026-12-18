import { useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { useAuth } from './AuthContext';
import { tokenStore } from './tokenStore';

export function AuthCallback() {
  const { hash } = useLocation();
  const navigate = useNavigate();
  const { setAuth } = useAuth();

  useEffect(() => {
    const params = new URLSearchParams(hash.replace(/^#/, ''));
    const err = params.get('error');
    if (err) {
      // A signed-in user only reaches Google to link it (Settings, the broken-connection banner):
      // their session is still good, so the refusal is shown in Settings, not on the sign-in form.
      const to = tokenStore.get() ? `/settings?googleError=${encodeURIComponent(err)}` : `/signin?error=${encodeURIComponent(err)}`;
      navigate(to, { replace: true });
      return;
    }
    const token = params.get('token');
    const userId = params.get('userId');
    if (token && userId) {
      setAuth({ token, userId });
      navigate('/', { replace: true });
    } else {
      navigate('/signin', { replace: true });
    }
  }, [hash, navigate, setAuth]);

  return <p role="status" className="p-8 text-fg-2">Signing you in…</p>;
}
