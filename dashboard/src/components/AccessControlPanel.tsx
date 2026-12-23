'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';

import { api } from '@/lib/api';
import type { AccessAccount, AccessProfile, AccessTab, TabLevel } from '@/lib/types';
import { Badge, Button, Empty, Input, Panel } from './primitives';

const PROFILE_LABEL: Record<AccessProfile, string> = {
  super_admin: 'Super admin',
  full_access: 'Full access',
  restricted: 'Restricted',
};

const PROFILE_HELP: Record<AccessProfile, string> = {
  super_admin: 'Every tab, and can manage accounts and access.',
  full_access: 'Every tab, view and edit. Cannot manage accounts.',
  restricted: 'Only the tabs switched on below.',
};

const LEVELS: { id: TabLevel; label: string }[] = [
  { id: 'none', label: 'Hidden' },
  { id: 'view', label: 'View only' },
  { id: 'edit', label: 'View & edit' },
];

type Draft = { profile: AccessProfile; tabs: Record<string, TabLevel> };

const emptyTabs = (tabs: AccessTab[]): Record<string, TabLevel> =>
  Object.fromEntries(tabs.map((t) => [t.id, 'none' as TabLevel]));

function toPayload(d: Draft) {
  return {
    profile: d.profile,
    tabs:
      d.profile === 'restricted'
        ? Object.entries(d.tabs)
            .filter(([, level]) => level !== 'none')
            .map(([tab, level]) => ({ tab, level: level as 'view' | 'edit' }))
        : [],
  };
}

function formatWhen(ms: number | null) {
  if (!ms) return 'Never signed in';
  return new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/** A new or reset password, shown once. */
function SecretNotice({ who, password, onClose }: { who: string; password: string; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <div role="status" className="rounded-2xl border border-amber-500/40 bg-amber-500/10 p-4">
      <p className="text-sm font-semibold text-amber-100">Temporary password for {who}</p>
      <p className="mt-0.5 text-xs text-amber-200/80">
        Shown once, so copy it now. They are asked to choose their own the first time they sign in.
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <code className="select-all rounded-lg bg-slate-950/70 px-3 py-2 font-mono text-sm tracking-wide text-white">
          {password}
        </code>
        <Button
          size="sm"
          variant="secondary"
          onClick={() => {
            navigator.clipboard?.writeText(password).then(() => setCopied(true)).catch(() => {});
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </Button>
        <Button size="sm" variant="ghost" onClick={onClose}>
          Done
        </Button>
      </div>
    </div>
  );
}

function AccessMatrix({
  tabs,
  draft,
  onChange,
}: {
  tabs: AccessTab[];
  draft: Draft;
  onChange: (d: Draft) => void;
}) {
  const locked = draft.profile !== 'restricted';
  return (
    <div className="flex flex-col gap-3">
      <div className="grid gap-2 sm:grid-cols-3">
        {(Object.keys(PROFILE_LABEL) as AccessProfile[]).map((p) => {
          const on = draft.profile === p;
          return (
            <button
              key={p}
              type="button"
              onClick={() => onChange({ ...draft, profile: p })}
              aria-pressed={on}
              className={`rounded-xl border px-3.5 py-2.5 text-left transition ${
                on
                  ? 'border-indigo-400/60 bg-indigo-500/15 text-white'
                  : 'border-white/10 bg-white/[0.03] text-slate-300 hover:border-white/20'
              }`}
            >
              <span className="block text-sm font-bold">{PROFILE_LABEL[p]}</span>
              <span className="mt-0.5 block text-[11px] leading-snug text-slate-400">{PROFILE_HELP[p]}</span>
            </button>
          );
        })}
      </div>

      <div className={`rounded-xl border border-white/10 ${locked ? 'opacity-50' : ''}`}>
        {tabs.map((t, i) => {
          const level = locked ? 'edit' : draft.tabs[t.id] ?? 'none';
          return (
            <div
              key={t.id}
              className={`flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 ${
                i > 0 ? 'border-t border-white/5' : ''
              }`}
            >
              <span className="text-sm text-slate-200">{t.label}</span>
              <div role="radiogroup" aria-label={`${t.label} access`} className="inline-flex rounded-lg bg-slate-950/60 p-0.5">
                {LEVELS.map((l) => (
                  <button
                    key={l.id}
                    type="button"
                    role="radio"
                    aria-checked={level === l.id}
                    disabled={locked}
                    onClick={() => onChange({ ...draft, tabs: { ...draft.tabs, [t.id]: l.id } })}
                    className={`rounded-md px-2.5 py-1 text-xs font-semibold transition disabled:cursor-not-allowed ${
                      level === l.id
                        ? l.id === 'none'
                          ? 'bg-white/10 text-slate-200'
                          : l.id === 'view'
                            ? 'bg-sky-500/25 text-sky-100'
                            : 'bg-emerald-500/25 text-emerald-100'
                        : 'text-slate-500 hover:text-slate-300'
                    }`}
                  >
                    {l.label}
                  </button>
                ))}
              </div>
            </div>
          );
        })}
      </div>
      {locked && <p className="text-[11px] text-slate-500">This profile always has every tab. Choose Restricted to pick tabs.</p>}
    </div>
  );
}

export function AccessControlPanel({ currentUserId }: { currentUserId: string }) {
  const [tabs, setTabs] = useState<AccessTab[]>([]);
  const [users, setUsers] = useState<AccessAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [secret, setSecret] = useState<{ who: string; password: string } | null>(null);

  const [openId, setOpenId] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);

  const [creating, setCreating] = useState(false);
  const [newEmail, setNewEmail] = useState('');
  const [newName, setNewName] = useState('');
  const [newDraft, setNewDraft] = useState<Draft>({ profile: 'restricted', tabs: {} });

  const load = useCallback(async () => {
    try {
      const [t, u] = await Promise.all([api.accessTabs(), api.accessUsers()]);
      setTabs(t.tabs);
      setUsers(u.users);
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load accounts.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const act = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try {
      await fn();
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That did not work.');
    } finally {
      setBusy(false);
    }
  };

  const open = (u: AccessAccount) => {
    setOpenId(u.id);
    setDraft({ profile: u.profile, tabs: { ...emptyTabs(tabs), ...u.tabs } });
  };

  const sorted = useMemo(() => [...users].sort((a, b) => a.displayName.localeCompare(b.displayName)), [users]);

  return (
    <Panel
      title="Access control"
      subtitle="Who can sign in, and which tabs each person can see or change"
      actions={
        <Button variant="accent" size="sm" onClick={() => { setCreating((c) => !c); setNewDraft({ profile: 'restricted', tabs: emptyTabs(tabs) }); }}>
          {creating ? 'Cancel' : 'Add account'}
        </Button>
      }
    >
      <div className="flex flex-col gap-4">
        {error && (
          <div role="alert" className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-300">
            {error}
          </div>
        )}
        {secret && <SecretNotice who={secret.who} password={secret.password} onClose={() => setSecret(null)} />}

        {creating && (
          <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label htmlFor="ac-name" className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-slate-400">Name</label>
                <Input id="ac-name" value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="Full name" />
              </div>
              <div>
                <label htmlFor="ac-email" className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-slate-400">Sign-in email</label>
                <Input id="ac-email" type="email" value={newEmail} onChange={(e) => setNewEmail(e.target.value)} placeholder="name@forgottenwomen.org" />
              </div>
            </div>
            <div className="mt-4">
              <AccessMatrix tabs={tabs} draft={newDraft} onChange={setNewDraft} />
            </div>
            <div className="mt-4 flex justify-end">
              <Button
                variant="accent"
                disabled={busy || !newName.trim() || !newEmail.includes('@')}
                onClick={() =>
                  act(async () => {
                    const res = await api.accessCreate({
                      email: newEmail.trim(),
                      displayName: newName.trim(),
                      ...toPayload(newDraft),
                    });
                    setSecret({ who: res.account.displayName, password: res.account.tempPassword });
                    setCreating(false);
                    setNewEmail('');
                    setNewName('');
                  })
                }
              >
                Create account
              </Button>
            </div>
          </div>
        )}

        {loading ? (
          <p className="py-8 text-center text-sm text-slate-400">Loading accounts…</p>
        ) : sorted.length === 0 ? (
          <Empty title="No accounts yet" description="Add the first account to get started." />
        ) : (
          <ul className="flex flex-col gap-3">
            {sorted.map((u) => {
              const isOpen = openId === u.id && draft;
              const isSelf = u.id === currentUserId;
              const tabCount = tabs.filter((t) => u.tabs[t.id] && u.tabs[t.id] !== 'none').length;
              return (
                <li key={u.id} className="rounded-2xl border border-white/10 bg-white/[0.03]">
                  <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                    <div className="min-w-0">
                      <p className="flex flex-wrap items-center gap-2 text-sm font-bold text-white">
                        {u.displayName}
                        {isSelf && <Badge tone="info">You</Badge>}
                        {!u.active && <Badge tone="danger">Switched off</Badge>}
                        {u.active && u.mustChangePassword && <Badge tone="warn">Temporary password</Badge>}
                        {u.locked && <Badge tone="danger">Locked</Badge>}
                      </p>
                      <p className="truncate text-xs text-slate-400">{u.email}</p>
                      <p className="mt-0.5 text-[11px] text-slate-500">
                        {PROFILE_LABEL[u.profile]}
                        {u.profile === 'restricted' ? ` · ${tabCount} of ${tabs.length} tabs` : ''} · {formatWhen(u.lastLoginAt)}
                      </p>
                    </div>
                    <Button size="sm" variant="secondary" onClick={() => (isOpen ? setOpenId(null) : open(u))}>
                      {isOpen ? 'Close' : 'Edit access'}
                    </Button>
                  </div>

                  {isOpen && draft && (
                    <div className="border-t border-white/10 px-4 py-4">
                      <AccessMatrix tabs={tabs} draft={draft} onChange={setDraft} />
                      <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap gap-2">
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={busy}
                            onClick={() =>
                              act(async () => {
                                const res = await api.accessResetPassword(u.id);
                                setSecret({ who: u.displayName, password: res.tempPassword });
                              })
                            }
                          >
                            Reset password
                          </Button>
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={busy || isSelf}
                            onClick={() => act(async () => { await api.accessRevokeSessions(u.id); })}
                          >
                            Sign out everywhere
                          </Button>
                          <Button
                            size="sm"
                            variant={u.active ? 'danger' : 'success'}
                            disabled={busy || (isSelf && u.active)}
                            onClick={() => act(async () => { await api.accessSetActive(u.id, !u.active); })}
                          >
                            {u.active ? 'Switch off account' : 'Switch account on'}
                          </Button>
                        </div>
                        <Button
                          variant="accent"
                          size="sm"
                          disabled={busy || (draft.profile === 'restricted' && Object.values(draft.tabs).every((l) => l === 'none'))}
                          onClick={() =>
                            act(async () => {
                              await api.accessSetAccess(u.id, toPayload(draft));
                              setOpenId(null);
                            })
                          }
                        >
                          Save access
                        </Button>
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </Panel>
  );
}
