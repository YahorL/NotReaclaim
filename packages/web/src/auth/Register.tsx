import { useState } from 'react';
import { Link } from 'react-router';
import { useApi } from '../api/ApiProvider';
import { useAuth } from './AuthContext';
import { ApiError } from '../api/client';
import { AuthCard, AuthField, AUTH_LINK } from './AuthCard';

export function Register() {
  const api = useApi();
  const { setAuth } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [googleError, setGoogleError] = useState(false);
  const [busy, setBusy] = useState(false);

  // Both ways to sign up use the code; it is usually pasted, so stray spaces go.
  const invite = inviteCode.trim() || undefined;

  const onGoogle = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null); setGoogleError(false);
    try {
      const { url } = await api.getConsentUrl(invite);
      window.location.assign(url);
    } catch {
      setGoogleError(true);
    }
  };

  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null); setGoogleError(false);
    try {
      const { token, userId } = await api.register({ email, password, inviteCode: invite });
      setAuth({ token, userId });
      window.location.assign('/');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Registration failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthCard title="Create your account">
      {/* A form of its own, so Enter in the invite field starts the main way to sign up. */}
      <form onSubmit={onGoogle} className="flex flex-col gap-4">
        <AuthField id="invite" label="Invite code (if you have one)" value={inviteCode} onChange={setInviteCode} />
        <button type="submit" className="btn-accent h-12 rounded-pill text-[15px] font-semibold">Sign up with Google</button>
        {googleError && <p role="alert" className="text-sm text-danger">Couldn&apos;t start the Google sign-up. Please try again.</p>}
      </form>
      <p className="border-t border-line pt-4 text-[13px] text-fg-2">Prefer a password? When sign-ups are open, that needs an invite made for your email address.</p>
      <form onSubmit={onSubmit} className="flex flex-col gap-3">
        <AuthField id="email" label="Email" type="email" value={email} onChange={setEmail} autoComplete="email" required />
        <AuthField id="password" label="Password" type="password" value={password} onChange={setPassword} autoComplete="new-password" minLength={10} required />
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        <button type="submit" disabled={busy} className="btn-glass mt-1 h-12 rounded-pill text-[15px] font-medium">Create account</button>
      </form>
      <p className="text-center text-sm text-fg-2">Have an account? <Link to="/signin" className={AUTH_LINK}>Sign in</Link></p>
    </AuthCard>
  );
}
