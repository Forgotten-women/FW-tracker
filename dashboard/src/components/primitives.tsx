'use client';

import React from 'react';
import type { PresenceStatus } from '@/lib/types';

export const STATUS_META: Record<
  PresenceStatus,
  { label: string; tone: 'ok' | 'warn' | 'muted' | 'dim' | 'accent' | 'danger' }
> = {
  IN_OFFICE: { label: 'In Office', tone: 'ok' },
  GRACE_PERIOD: { label: 'Grace Period', tone: 'warn' },
  AWAY: { label: 'Away', tone: 'muted' },
  NOT_CHECKED_IN: { label: 'Not Arrived', tone: 'dim' },
  ON_LEAVE: { label: 'On Leave', tone: 'accent' },
  CLOSED: { label: 'Closed', tone: 'dim' },
};

const TONE_STYLES: Record<string, string> = {
  ok: 'bg-emerald-500/12 text-emerald-300 border border-emerald-500/25',
  warn: 'bg-amber-500/12 text-amber-300 border border-amber-500/25',
  danger: 'bg-rose-500/12 text-rose-300 border border-rose-500/25',
  accent: 'bg-indigo-500/14 text-indigo-300 border border-indigo-500/25',
  info: 'bg-sky-500/12 text-sky-300 border border-sky-500/25',
  muted: 'bg-white/6 text-slate-300 border border-white/10',
  dim: 'bg-transparent text-slate-400 border border-white/10',
};

const TONE_DOTS: Record<string, string> = {
  ok: 'bg-emerald-400',
  warn: 'bg-amber-400',
  danger: 'bg-rose-400',
  accent: 'bg-indigo-400',
  info: 'bg-sky-400',
  muted: 'bg-slate-400',
  dim: 'bg-slate-500',
};

export function Badge({
  tone = 'muted',
  dot = false,
  size = 'md',
  className = '',
  children,
}: {
  tone?: string;
  dot?: boolean;
  size?: 'sm' | 'md' | 'lg';
  className?: string;
  children: React.ReactNode;
}) {
  const sizeClasses = {
    sm: 'px-1.5 py-1 text-[11px]',
    md: 'px-2 py-1.5 text-xs',
    lg: 'px-2.5 py-2 text-xs',
  }[size];

  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-md font-medium whitespace-nowrap leading-none ${
        TONE_STYLES[tone] ?? TONE_STYLES.muted
      } ${sizeClasses} ${className}`}
    >
      {dot && (
        <span
          className={`h-1.5 w-1.5 rounded-full ${
            TONE_DOTS[tone] ?? TONE_DOTS.muted
          }`}
        />
      )}
      {children}
    </span>
  );
}

export function Panel({
  title,
  subtitle,
  icon,
  note,
  actions,
  className = '',
  children,
}: {
  title: React.ReactNode;
  subtitle?: string;
  icon?: React.ReactNode;
  note?: string;
  actions?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <section
      className={`glass-panel rounded-3xl p-4 sm:p-5 min-w-0 ${className}`}
    >
      <header className="mb-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-3 border-b border-white/8 pb-4">
        <div className="flex min-w-0 items-center gap-3">
          {icon && (
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-indigo-500/14 text-indigo-300">
              {icon}
            </div>
          )}
          <div className="min-w-0">
            <h2 className="flex items-center gap-2 text-[15px] font-semibold tracking-tight text-white">
              {title}
            </h2>
            {subtitle && (
              <p className="mt-0.5 text-xs text-slate-400">{subtitle}</p>
            )}
          </div>
        </div>

        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {note && (
            <span className="text-xs text-slate-300 bg-white/5 px-2 py-1 rounded-md border border-white/8">
              {note}
            </span>
          )}
          {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
        </div>
      </header>
      {children}
    </section>
  );
}

export function Button({
  variant = 'secondary',
  size = 'md',
  icon,
  className = '',
  children,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger' | 'accent' | 'success';
  size?: 'sm' | 'md' | 'lg';
  icon?: React.ReactNode;
}) {
  const base =
    'relative inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap font-medium transition-colors duration-150 active:translate-y-px disabled:opacity-45 disabled:cursor-not-allowed disabled:pointer-events-none cursor-pointer';

  const sizeClasses = {
    sm: 'min-h-8 rounded-md px-2.5 py-1.5 text-xs',
    md: 'min-h-9 rounded-lg px-3.5 py-2 text-[13px]',
    lg: 'min-h-11 rounded-lg px-5 py-2.5 text-sm',
  }[size];

  const variants = {
    primary:
      'bg-accent-gradient text-on-accent font-semibold border border-transparent hover:brightness-110',
    accent:
      'bg-accent-gradient text-on-accent font-semibold border border-transparent hover:brightness-110',
    success:
      'bg-emerald-700 hover:bg-emerald-600 text-on-accent border border-transparent',
    secondary:
      'bg-white/5 hover:bg-white/10 text-slate-200 border border-white/14 hover:text-white',
    ghost:
      'bg-transparent hover:bg-white/6 text-slate-300 hover:text-white border border-transparent',
    danger:
      'bg-rose-500/10 hover:bg-rose-500/18 text-rose-300 border border-rose-500/30',
  }[variant];

  return (
    <button className={`${base} ${sizeClasses} ${variants} ${className}`} {...props}>
      {icon && <span className="shrink-0">{icon}</span>}
      {children}
    </button>
  );
}

export function Input({
  icon,
  className = '',
  ...props
}: React.InputHTMLAttributes<HTMLInputElement> & { icon?: React.ReactNode }) {
  return (
    <div className="relative flex items-center min-w-0 w-full">
      {icon && (
        <span className="absolute left-3 text-slate-400 pointer-events-none">
          {icon}
        </span>
      )}
      <input
        {...props}
        className={`min-h-10 w-full rounded-lg border border-white/16 bg-slate-950/60 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 hover:border-white/24 focus:border-indigo-400 focus:outline-none focus:ring-2 focus:ring-indigo-400/40 transition-colors ${
          icon ? 'pl-9' : ''
        } ${className}`}
      />
    </div>
  );
}

export function Empty({
  title = 'No records found',
  description,
  icon,
  action,
  children,
}: {
  title?: string;
  description?: string;
  icon?: React.ReactNode;
  action?: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-white/12 py-10 px-4 text-center">
      <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-white/5 border border-white/10 text-slate-400 mb-3">
        {icon ?? (
          <svg className="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M20 13V6a2 2 0 00-2-2H6a2 2 0 00-2 2v7m16 0v5a2 2 0 01-2 2H6a2 2 0 01-2-2v-5m16 0h-2.586a1 1 0 00-.707.293l-2.414 2.414a1 1 0 01-.707.293h-3.172a1 1 0 01-.707-.293l-2.414-2.414A1 1 0 006.586 13H4" />
          </svg>
        )}
      </div>
      <h3 className="text-sm font-semibold text-slate-200">{title}</h3>
      {description && (
        <p className="mt-1 max-w-sm text-xs text-slate-400">{description}</p>
      )}
      {children}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}
