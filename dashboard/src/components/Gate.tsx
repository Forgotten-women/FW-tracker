'use client';

import { useState } from 'react';
import { api, ApiError, setSession } from '@/lib/api';
import { Button, Input } from './primitives';

const MIN_PASSWORD = 12;

/**
 * Account sign-in for the HR dashboard.
 *
 * A first sign-in with a temporary password goes straight to choosing a new
 * one; the server refuses everything else until that is done.
 */
export function Gate({
  initialError,
  onUnlocked,
}: {
  initialError?: string;
  onUnlocked: () => void;
}) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState(initialError ?? '');
  const [busy, setBusy] = useState(false);
  const [showPassword, setShowPassword] = useState(false);

  // Set once a temporary password has been accepted.
  const [pending, setPending] = useState<{ token: string; current: string } | null>(null);
  const [next1, setNext1] = useState('');
  const [next2, setNext2] = useState('');

  const signIn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email.trim() || !password) return;
    setBusy(true);
    setError('');
    try {
      const res = await api.login(email.trim(), password);
      if (res.user.mustChangePassword) {
        setPending({ token: res.token, current: password });
        setPassword('');
        return;
      }
      setSession(res.token, res.user);
      onUnlocked();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not sign in.');
      setPassword('');
    } finally {
      setBusy(false);
    }
  };

  const changePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pending) return;
    if (next1.length < MIN_PASSWORD) {
      setError(`Choose a password of at least ${MIN_PASSWORD} characters.`);
      return;
    }
    if (next1 !== next2) {
      setError('The two passwords do not match.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      await api.changePassword(pending.token, pending.current, next1);
      // Changing the password ends every session, so sign in again with it.
      const res = await api.login(email.trim(), next1);
      setSession(res.token, res.user);
      setPending(null);
      onUnlocked();
    } catch (err) {
      setError(err instanceof ApiError || err instanceof Error ? err.message : 'Could not change the password.');
    } finally {
      setBusy(false);
    }
  };

  const labelCls = 'mb-1.5 block text-xs font-medium text-slate-300';
  return (
    <main id="main" className="grid min-h-screen place-items-center bg-slate-950 p-4 text-slate-100 sm:p-6">
      <div className="w-full max-w-[400px]">
        <div className="mb-6 flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-accent-gradient text-on-accent">
            <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z"
              />
            </svg>
          </div>
          <div className="min-w-0">
            <h1 className="text-lg font-semibold leading-tight tracking-tight text-white">Office Tracker</h1>
            <p className="text-xs text-slate-400">HR Administration &amp; Workforce Management</p>
          </div>
        </div>

        <div className="glass-panel rounded-2xl p-6 sm:p-7">
          {!pending ? (
            <form onSubmit={signIn} className="flex flex-col gap-4">
              <h2 className="text-base font-semibold text-white">Sign in</h2>
              <div>
                <label htmlFor="gate-email" className={labelCls}>
                  Email
                </label>
                <Input
                  id="gate-email"
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="you@forgottenwomen.org"
                  autoComplete="username"
                  autoFocus
                  required
                />
              </div>

              <div>
                <label htmlFor="gate-password" className={labelCls}>
                  Password
                </label>
                <div className="relative flex items-center">
                  <Input
                    id="gate-password"
                    type={showPassword ? 'text' : 'password'}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Your password"
                    autoComplete="current-password"
                    required
                    className="pr-16"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    aria-pressed={showPassword}
                    className="absolute right-1 flex h-8 min-h-0 items-center rounded-md px-2 text-xs font-medium text-slate-300 transition hover:bg-white/8 hover:text-white"
                  >
                    {showPassword ? 'Hide' : 'Show'}
                  </button>
                </div>
              </div>

              {error && <GateError message={error} />}

              <Button
                variant="accent"
                type="submit"
                disabled={busy || !email.trim() || !password}
                size="lg"
                className="mt-1 w-full"
              >
                {busy ? 'Signing in…' : 'Sign in'}
              </Button>

              <p className="border-t border-white/8 pt-4 text-xs leading-relaxed text-slate-400">
                Authorized personnel only. What you can see and change depends on the access your account has been given.
              </p>
            </form>
          ) : (
            <form onSubmit={changePassword} className="flex flex-col gap-4">
              <h2 className="text-base font-semibold text-white">Choose a new password</h2>
              <div role="note" className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 text-xs leading-relaxed text-amber-200">
                You signed in with a temporary password. Choose your own to continue — at least {MIN_PASSWORD} characters.
              </div>

              <div>
                <label htmlFor="gate-new" className={labelCls}>
                  New password
                </label>
                <Input
                  id="gate-new"
                  type="password"
                  value={next1}
                  onChange={(e) => setNext1(e.target.value)}
                  autoComplete="new-password"
                  autoFocus
                  required
                />
              </div>
              <div>
                <label htmlFor="gate-new2" className={labelCls}>
                  Repeat new password
                </label>
                <Input
                  id="gate-new2"
                  type="password"
                  value={next2}
                  onChange={(e) => setNext2(e.target.value)}
                  autoComplete="new-password"
                  required
                />
              </div>

              {error && <GateError message={error} />}

              <Button
                variant="accent"
                type="submit"
                disabled={busy || !next1 || !next2}
                size="lg"
                className="mt-1 w-full"
              >
                {busy ? 'Saving…' : 'Set password and continue'}
              </Button>
            </form>
          )}
        </div>
      </div>
    </main>
  );
}

function GateError({ message }: { message: string }) {
  return (
    <div role="alert" className="flex items-start gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2.5 text-xs leading-relaxed text-rose-300">
      <svg className="mt-px h-4 w-4 shrink-0 text-rose-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
      </svg>
      <span>{message}</span>
    </div>
  );
}
