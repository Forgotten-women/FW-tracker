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

  return (
    <div className="relative grid min-h-screen place-items-center overflow-hidden bg-transparent p-6 text-slate-100 selection:bg-indigo-500 selection:text-white">
      {/* Ambient background glows */}
      <div className="pointer-events-none absolute -top-40 left-1/2 h-96 w-96 -translate-x-1/2 rounded-full bg-indigo-600/20 blur-[120px]" />
      <div className="pointer-events-none absolute -bottom-40 left-1/3 h-96 w-96 -translate-x-1/2 rounded-full bg-emerald-600/10 blur-[120px]" />

      <div className="relative w-full max-w-md">
        {/* Glow halo */}
        <div className="absolute -inset-1 rounded-3xl bg-gradient-to-r from-indigo-500/30 via-emerald-500/20 to-indigo-500/30 opacity-70 blur-xl transition-all duration-1000 group-hover:opacity-100" />

        <div className="relative rounded-3xl border border-white/10 bg-slate-900/85 p-8 shadow-2xl backdrop-blur-2xl sm:p-10">
          {/* Header Brand */}
          <div className="flex flex-col items-center text-center">
            <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-indigo-500 to-indigo-700 text-on-accent shadow-xl shadow-indigo-500/30 border border-indigo-400/30">
              <svg className="h-7 w-7" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z"
                />
              </svg>
            </div>
            <h1 className="text-2xl font-extrabold tracking-tight text-white">
              Office Tracker
            </h1>
            <p className="mt-1 text-xs font-medium text-slate-400">
              HR Administration & Workforce Management
            </p>
          </div>

          {/* Form */}
          {!pending ? (
            <form onSubmit={signIn} className="mt-8 flex flex-col gap-4">
              <div>
                <label htmlFor="gate-email" className="mb-1.5 block text-xs font-semibold uppercase tracking-wider text-slate-400">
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
                <label htmlFor="gate-password" className="mb-1.5 block text-xs font-semibold uppercase tracking-wider text-slate-400">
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
                    className="absolute right-3 text-[11px] font-semibold uppercase tracking-wider text-slate-400 transition hover:text-slate-200"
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
                className="mt-2 w-full"
              >
                {busy ? 'Signing in…' : 'Sign in'}
              </Button>

              <div className="mt-2 rounded-xl border border-white/5 bg-slate-950/50 p-3.5 text-center text-[11px] leading-relaxed text-slate-400">
                Authorized personnel only. What you can see and change depends on the access your account has been given.
              </div>
            </form>
          ) : (
            <form onSubmit={changePassword} className="mt-8 flex flex-col gap-4">
              <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-3 text-xs leading-relaxed text-amber-200">
                You signed in with a temporary password. Choose your own to continue — at least {MIN_PASSWORD} characters.
              </div>

              <div>
                <label htmlFor="gate-new" className="mb-1.5 block text-xs font-semibold uppercase tracking-wider text-slate-400">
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
                <label htmlFor="gate-new2" className="mb-1.5 block text-xs font-semibold uppercase tracking-wider text-slate-400">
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
                className="mt-2 w-full"
              >
                {busy ? 'Saving…' : 'Set password and continue'}
              </Button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}

function GateError({ message }: { message: string }) {
  return (
    <div role="alert" className="flex items-center gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-300">
      <svg className="h-4 w-4 shrink-0 text-rose-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
      </svg>
      <span>{message}</span>
    </div>
  );
}
