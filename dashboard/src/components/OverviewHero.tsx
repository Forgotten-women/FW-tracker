'use client';

import type { DashboardSummary } from '@/lib/types';

export type HeroFilter = 'ALL' | 'IN_OFFICE' | 'WORKSTATION' | 'ON_BREAK' | 'ON_LEAVE' | 'LATE' | 'AWAY' | 'FORMER';

interface Props {
  summary: DashboardSummary;
  total: number;
  inOffice: number;
  laptopsActive: number;
  onBreak: number;
  onLeave?: number;
  late: number;
  away: number;
  pendingCorrections: number;
  activeFilter: HeroFilter;
  onFilter: (f: HeroFilter) => void;
  onReviewCorrections?: () => void;
  correctionsOpen?: boolean;
}

function greetingFor(timezone: string): string {
  let hour = new Date().getHours();
  try {
    hour = Number(
      new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hour12: false, timeZone: timezone }).format(new Date()),
    );
  } catch {
    // Unknown zone: fall back to the browser's hour.
  }
  if (hour < 12) return 'Good morning';
  if (hour < 17) return 'Good afternoon';
  return 'Good evening';
}

const Icon = {
  office: 'M3 21h18M5 21V7l7-4 7 4v14M9 9h1m-1 4h1m4-4h1m-1 4h1M10 21v-4h4v4',
  laptop: 'M4 6a2 2 0 012-2h12a2 2 0 012 2v9H4V6zm-2 12h20',
  coffee: 'M17 8h1a4 4 0 010 8h-1M3 8h14v9a4 4 0 01-4 4H7a4 4 0 01-4-4V8zm3-6v2m4-2v2m4-2v2',
  leave: 'M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z',
  clock: 'M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z',
  away: 'M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1',
};

export function OverviewHero({
  summary,
  total,
  inOffice,
  laptopsActive,
  onBreak,
  onLeave = 0,
  late,
  away,
  pendingCorrections,
  activeFilter,
  onFilter,
  onReviewCorrections,
  correctionsOpen = false,
}: Props) {
  const pct = total > 0 ? Math.round((inOffice / total) * 100) : 0;
  const r = 70;
  const c = 2 * Math.PI * r;
  const dash = (c * Math.min(100, pct)) / 100;

  const tiles: {
    filter: HeroFilter;
    label: string;
    value: number;
    hint: string;
    icon: string;
    tone: string;
  }[] = [
    { filter: 'IN_OFFICE', label: 'In office', value: inOffice, hint: 'Presence verified', icon: Icon.office, tone: 'bg-emerald-500/15 text-emerald-300' },
    { filter: 'WORKSTATION', label: 'Laptops active', value: laptopsActive, hint: 'Typing / working', icon: Icon.laptop, tone: 'bg-sky-500/15 text-sky-300' },
    { filter: 'ON_BREAK', label: 'On break', value: onBreak, hint: 'Authorised pause', icon: Icon.coffee, tone: 'bg-amber-500/15 text-amber-300' },
    { filter: 'ON_LEAVE', label: 'On leave', value: onLeave, hint: 'Approved coverage', icon: Icon.leave, tone: 'bg-indigo-500/15 text-indigo-300' },
    { filter: 'LATE', label: 'Late / deficit', value: late, hint: 'Policy flagged', icon: Icon.clock, tone: 'bg-rose-500/15 text-rose-300' },
    { filter: 'AWAY', label: 'Away / out', value: away, hint: 'Not in office', icon: Icon.away, tone: 'bg-white/8 text-slate-300' },
    // Separate from every live figure above (and from the presence ring).
    { filter: 'FORMER', label: 'Former employees', value: summary.stats.formerEmployees ?? 0, hint: 'Employment ended', icon: Icon.away, tone: 'bg-white/8 text-slate-400' },
  ];

  return (
    <section aria-label="Today at a glance" className="glass-panel rounded-3xl p-4 sm:p-5">
      <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,300px)_minmax(0,1fr)] xl:items-center">
        {/* Greeting + presence ring */}
        <div className="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-4 xl:flex-nowrap">
          <div className="relative h-[132px] w-[132px] shrink-0">
            <svg viewBox="0 0 164 164" className="h-full w-full -rotate-90" aria-hidden="true">
              <circle cx="82" cy="82" r={r} fill="none" strokeWidth="12" className="stroke-white/8" />
              <circle
                cx="82"
                cy="82"
                r={r}
                fill="none"
                strokeWidth="12"
                strokeLinecap="round"
                strokeDasharray={`${dash} ${c}`}
                className="stroke-indigo-400 transition-[stroke-dasharray] duration-500"
              />
            </svg>
            <div className="absolute inset-0 flex flex-col items-center justify-center">
              <span className="text-[10px] font-medium uppercase tracking-wider text-slate-400">In office</span>
              <span className="font-mono text-[26px] font-semibold leading-none tracking-tight text-white tnum">
                {inOffice}
                <span className="text-base text-slate-400">/{total}</span>
              </span>
              <span className="mt-1 text-xs text-slate-400">{pct}% present</span>
            </div>
          </div>

          <div className="min-w-0 flex-1 basis-44">
            <p className="text-sm text-slate-400">{greetingFor(summary.timezone)}</p>
            <h2 className="mt-0.5 text-xl font-semibold tracking-tight text-white">Live workforce</h2>
            <p className="mt-1 text-xs text-slate-400">
              {summary.currentDate} · {summary.officeConfig.officeName}
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <span className="rounded-md border border-white/10 px-2 py-1 text-[11px] text-slate-300">
                Avg worked <span className="font-mono font-medium text-white tnum">{summary.stats.averageTimeWorkedToday}</span>
              </span>
              <span className="rounded-md border border-white/10 px-2 py-1 text-[11px] text-slate-300">
                Attended <span className="font-mono font-medium text-white tnum">{summary.stats.totalAttendeesToday}</span>
              </span>
            </div>
          </div>
        </div>

        {/* KPI tiles — each filters the workforce grid below */}
        <div className="flex min-w-0 flex-col gap-3">
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            {tiles.map((t, i) => {
              const active = activeFilter === t.filter;
              const last = i === tiles.length - 1;
              return (
                <button
                  key={t.filter}
                  type="button"
                  onClick={() => onFilter(active ? 'ALL' : t.filter)}
                  aria-pressed={active}
                  className={`group min-w-0 rounded-xl border p-3 text-left transition-colors cursor-pointer ${
                    last ? 'col-span-2' : ''
                  } ${
                    active
                      ? 'border-indigo-400/70 bg-indigo-500/12'
                      : 'border-white/10 hover:border-white/20 hover:bg-white/5'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-2xl font-semibold leading-none tracking-tight text-white tnum">{t.value}</span>
                    <span className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-md ${t.tone}`}>
                      <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
                        <path strokeLinecap="round" strokeLinejoin="round" d={t.icon} />
                      </svg>
                    </span>
                  </div>
                  <div className="mt-2.5 text-xs font-medium text-slate-100">{t.label}</div>
                  <div className="text-[11px] leading-snug text-slate-400">{t.hint}</div>
                </button>
              );
            })}
          </div>

          {pendingCorrections > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3">
              <div className="flex min-w-0 items-center gap-3">
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-amber-500/20 text-amber-300">
                  <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v4m0 4h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" />
                  </svg>
                </span>
                <div className="min-w-0">
                  <div className="text-sm font-semibold text-amber-200">
                    {pendingCorrections} correction request{pendingCorrections > 1 ? 's' : ''} awaiting review
                  </div>
                  <div className="text-xs text-amber-300/80">Manual time adjustments and missed punches from staff.</div>
                </div>
              </div>
              {onReviewCorrections && (
                <button
                  type="button"
                  onClick={onReviewCorrections}
                  aria-expanded={correctionsOpen}
                  className="min-h-9 rounded-lg border border-amber-500/40 bg-amber-500/15 px-3.5 py-1.5 text-xs font-medium text-amber-200 transition hover:bg-amber-500/25 cursor-pointer"
                >
                  {correctionsOpen ? 'Hide requests' : 'Review and decide'}
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
