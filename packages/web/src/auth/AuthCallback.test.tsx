import { describe, it, expect, beforeEach } from 'vitest';
import { screen } from '@testing-library/react';
import { Routes, Route, useLocation } from 'react-router';
import { AuthCallback } from './AuthCallback';
import { renderWithProviders } from '../test/fakes';
import { tokenStore } from './tokenStore';

beforeEach(() => localStorage.clear());

function SettingsProbe() {
  const { search } = useLocation();
  return <div>settings{search}</div>;
}

function SigninProbe() {
  const { search } = useLocation();
  return <div>signin{search}</div>;
}

function Harness() {
  return (
    <Routes>
      <Route path="/auth/callback" element={<AuthCallback />} />
      <Route path="/" element={<div>home</div>} />
      <Route path="/signin" element={<SigninProbe />} />
      <Route path="/settings" element={<SettingsProbe />} />
    </Routes>
  );
}

describe('AuthCallback', () => {
  it('stores the token from the fragment and navigates home', async () => {
    renderWithProviders(<Harness />, { initialEntries: ['/auth/callback#token=jwt&userId=u1'] });
    expect(await screen.findByText('home')).toBeInTheDocument();
    expect(tokenStore.get()).toEqual({ token: 'jwt', userId: 'u1' });
  });

  it('redirects to signin when the fragment has no token', async () => {
    renderWithProviders(<Harness />, { initialEntries: ['/auth/callback#oops'] });
    expect(await screen.findByText('signin')).toBeInTheDocument();
    expect(tokenStore.get()).toBeNull();
  });

  it('sends a refusal to the sign-in page with its code when nobody is signed in', async () => {
    renderWithProviders(<Harness />, { initialEntries: ['/auth/callback#error=invalid_state'] });
    expect(await screen.findByText('signin?error=invalid_state')).toBeInTheDocument();
    expect(tokenStore.get()).toBeNull();
  });

  it('sends a refusal to Settings, keeping the session, when someone is signed in (a Google link that failed)', async () => {
    tokenStore.set({ token: 'live', userId: 'u1' });
    renderWithProviders(<Harness />, { initialEntries: ['/auth/callback#error=access_denied'] });
    expect(await screen.findByText('settings?googleError=access_denied')).toBeInTheDocument();
    expect(tokenStore.get()).toEqual({ token: 'live', userId: 'u1' });
  });
});
