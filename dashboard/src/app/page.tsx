'use client';

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import { Gate } from '@/components/Gate';
import {
  ActivityFeed,
  CodeModal,
  Header,
  TeamPanel,
  WarningBar,
} from '@/components/panels';
import { HrAlertsPanel } from '@/components/HrAlerts';
import { LeaveManagementPanel } from '@/components/LeaveManagementPanel';
import DocumentVaultPanel from '@/components/DocumentVaultPanel';
import { WarningBoard } from '@/components/WarningBoard';
import { NotificationDrawer } from '@/components/NotificationDrawer';
import { PayrollPanel } from '@/components/PayrollPanel';
import { OtaPanel } from '@/components/OtaPanel';
import { ComplaintsManagementPanel } from '@/components/ComplaintsManagementPanel';
import { EmployeeDetailDrawer, type DrawerOpenOptions } from '@/components/EmployeeDetailDrawer';
import { UnifiedWorkforcePanel } from '@/components/UnifiedWorkforcePanel';
import { WorkstationsPanel } from '@/components/WorkstationsPanel';
import { EmailSettingsPanel } from '@/components/EmailSettingsPanel';
import { AccessControlPanel } from '@/components/AccessControlPanel';

import { useDashboard } from '@/hooks/useDashboard';
import { api, clearKey, getSessionSnapshot, notifyKeyChanged, subscribeToKey } from '@/lib/api';
import { notifyDesktop } from '@/lib/desktopNotify';
import { notificationRoute, type FocusTarget, type NotificationRoute } from '@/lib/notificationRoutes';
import type { AdminEmployee, AttendanceCorrection, EmployeeDay, EnrollmentCode, NotificationItem, SessionUser, TabLevel } from '@/lib/types';

type DashboardTab = 'overview' | 'workstations' | 'leave' | 'disciplinary' | 'documents' | 'complaints' | 'workforce' | 'payroll' | 'ota' | 'settings' | 'access';

export default function DashboardPage() {
  const [activeTab, setActiveTab] = useState<DashboardTab>('overview');
  const [gateError, setGateError] = useState<string>('');
  const [pairing, setPairing] = useState<(EnrollmentCode & { name: string }) | null>(null);
  const [selectedEmployee, setSelectedEmployee] = useState<EmployeeDay | null>(null);
  const [drawerOpen, setDrawerOpen] = useState<DrawerOpenOptions | null>(null);
  const [corrections, setCorrections] = useState<AttendanceCorrection[]>([]);
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [unreadNotificationsCount, setUnreadNotificationsCount] = useState<number>(0);
  const [notificationDrawerOpen, setNotificationDrawerOpen] = useState<boolean>(false);
  const [toastNotification, setToastNotification] = useState<NotificationItem | null>(null);
  const [pendingComplaintsCount, setPendingComplaintsCount] = useState<number>(0);
  // A section to open on arrival from a notification; the nonce re-triggers
  // it when the same section is asked for twice.
  const [focus, setFocus] = useState<{ target: FocusTarget; nonce: number } | null>(null);

  // Signed-in account. The raw stored session is the store snapshot (a stable
  // string); the user is parsed from it.
  const sessionRaw = useSyncExternalStore(subscribeToKey, getSessionSnapshot, () => '');
  const sessionUser = useMemo<SessionUser | null>(() => {
    if (!sessionRaw) return null;
    try {
      return (JSON.parse(sessionRaw) as { user: SessionUser }).user ?? null;
    } catch {
      return null;
    }
  }, [sessionRaw]);
  const levelOf = useCallback(
    (tab: string): TabLevel => (tab === 'access' ? (sessionUser?.canManageAccess ? 'edit' : 'none') : sessionUser?.tabAccess?.[tab] ?? 'none'),
    [sessionUser],
  );
  const canSee = useCallback((tab: string) => levelOf(tab) !== 'none', [levelOf]);

  const navigateTo = useCallback((route: NotificationRoute) => {
    if (!canSee(route.tab)) return; // a notification about a tab this account cannot open
    setActiveTab(route.tab);
    setFocus(route.focus ? { target: route.focus, nonce: Date.now() } : null);
  }, [canSee]);

  // Opening a notification from the toast or the desktop marks it read and goes to its page.
  const openNotification = useCallback((n: NotificationItem) => {
    if (!n.read) api.markNotificationRead(n.id).catch(() => {});
    navigateTo(notificationRoute(n));
  }, [navigateTo]);

  // The session lives in sessionStorage; signed in means a session is stored.
  const unlocked = Boolean(sessionUser);

  const lock = useCallback((message: string) => {
    clearKey();
    setGateError(message);
    setActiveTab('overview');
    notifyKeyChanged();
  }, []);

  const signOut = useCallback(async () => {
    await api.logout();
    lock('');
  }, [lock]);

  // Land on the first tab this account can open, and never sit on one it cannot.
  const TAB_ORDER: DashboardTab[] = ['overview', 'workstations', 'leave', 'disciplinary', 'documents', 'complaints', 'workforce', 'payroll', 'ota', 'settings', 'access'];
  useEffect(() => {
    if (!sessionUser) return;
    if (!canSee(activeTab)) {
      const first = TAB_ORDER.find((t) => canSee(t));
      if (first) setActiveTab(first);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionUser, activeTab, canSee]);

  // Newest notification time already known: the first load only sets it, so
  // opening the dashboard doesn't replay old notifications on the desktop.
  const notifiedUpTo = useRef<number | null>(null);

  const loadNotifications = useCallback(async () => {
    try {
      const res = await api.notifications();
      const list = res.notifications || [];
      setNotifications(list);
      setUnreadNotificationsCount(res.unreadCount || 0);
      const newest = list.reduce((m, n) => Math.max(m, Number(n.createdAt) || 0), 0);
      if (notifiedUpTo.current !== null) {
        for (const n of list) {
          if (!n.read && Number(n.createdAt) > notifiedUpTo.current) {
            notifyDesktop(n, () => openNotification(n));
          }
        }
      }
      notifiedUpTo.current = Math.max(notifiedUpTo.current ?? 0, newest);
    } catch (_) {}
  }, [openNotification]);

  const canComplaints = canSee('complaints');
  const loadComplaintsCount = useCallback(async () => {
    if (!canComplaints) return;
    try {
      const res = await api.fetchComplaints({ status: 'SUBMITTED' });
      setPendingComplaintsCount(res.count || 0);
    } catch (_) {}
  }, [canComplaints]);

  const handleIncomingNotification = useCallback((n: NotificationItem) => {
    notifyDesktop(n, () => openNotification(n));
    setToastNotification(n);
    setNotifications((prev) => [n, ...prev.filter((item) => item.id !== n.id)]);
    setUnreadNotificationsCount((c) => c + 1);

    // Auto dismiss toast popup after 7 seconds
    setTimeout(() => {
      setToastNotification((curr) => (curr?.id === n.id ? null : curr));
    }, 7000);
  }, [openNotification]);

  const canOverview = canSee('overview');
  const { summary, employees, connection, error, refresh } = useDashboard(
    unlocked,
    lock,
    handleIncomingNotification,
    canOverview,
  );

  const loadCorrections = useCallback(async () => {
    if (!canOverview) return;
    try {
      const res = await api.attendanceCorrections('ALL');
      setCorrections(res.corrections || []);
    } catch {
      // Handled silently
    }
  }, [canOverview]);

  useEffect(() => {
    if (!unlocked) return;

    loadCorrections();
    loadNotifications();
    loadComplaintsCount();

    const handleSse = () => {
      loadCorrections();
      loadNotifications();
      loadComplaintsCount();
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('office-tracker-sse', handleSse);
    }

    // SSE ('office-tracker-sse', wired above) is the primary update path --
    // this interval is only a slow backstop in case a stream drops silently
    // for a while. It used to run every 4s *in addition to* SSE already
    // firing the same 3 calls on every relevant event, so every push was
    // immediately followed by a duplicate fetch, and the timer alone fired
    // ~900 times/hour per open dashboard regardless of whether anything had
    // changed -- a meaningful, avoidable share of Supabase egress.
    const interval = setInterval(() => {
      if (document.hidden) return; // no requests while the tab isn't being looked at
      loadCorrections();
      loadNotifications();
      loadComplaintsCount();
    }, 60000);

    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('office-tracker-sse', handleSse);
      }
      clearInterval(interval);
    };
  }, [unlocked, loadCorrections, loadNotifications, loadComplaintsCount]);

  // Keep selectedEmployee up to date whenever summary refreshes
  useEffect(() => {
    if (selectedEmployee && summary) {
      const allEmps = [
        ...(summary.inOffice || []),
        ...(summary.grace || []),
        ...(summary.away || []),
        ...(summary.notArrived || []),
        ...(summary.onLeave || []),
      ];
      const found = allEmps.find((e) => e.employeeId === selectedEmployee.employeeId);
      if (found) {
        setSelectedEmployee(found);
      }
    }
  }, [summary]);

  const decideCorrection = async (
    id: string,
    decision: 'APPROVED' | 'REJECTED' | 'AMENDED',
    notes: string,
    adjustmentMinutes?: number,
  ) => {
    await api.decideCorrection(id, decision, notes, adjustmentMinutes);
    await Promise.all([refresh(), loadCorrections()]);
  };

  const addEmployee = async (
    name: string,
    role: string,
    baseSalary?: number,
    currency?: string,
    startDate?: string
  ) => {
    await api.createEmployee(name, role, { baseSalary, currency, startDate });
    await refresh();
  };

  const pairDevice = async (employee: AdminEmployee) => {
    try {
      const result = await api.enrollmentCode(employee.id);
      setPairing({ ...result, name: employee.name });
      refresh().catch(() => {});
    } catch (err: any) {
      alert(err?.message || 'Failed to generate pairing code');
    }
  };

  const exportCsv = async (from: string, to: string) => {
    const blob = await api.exportCsv(from, to);
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `attendance-${from}_${to}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  if (unlocked === undefined) {
    return (
      <div className="grid min-h-screen place-items-center bg-transparent text-sm text-slate-400">
        <div className="flex items-center gap-3 rounded-2xl border border-white/10 bg-slate-900/80 p-6 shadow-2xl backdrop-blur-xl">
          <div className="h-5 w-5 animate-spin rounded-full border-2 border-indigo-500 border-t-transparent" />
          <span className="font-semibold text-slate-200">Authenticating HR Dashboard…</span>
        </div>
      </div>
    );
  }

  if (!unlocked) {
    return (
      <Gate
        initialError={gateError}
        onUnlocked={() => {
          setGateError('');
          notifyKeyChanged();
        }}
      />
    );
  }

  const pendingCorrectionsCount = corrections.filter(
    (c) => c.status === 'PENDING',
  ).length;

  const navTabs: { id: DashboardTab; label: string; icon: React.ReactNode; badge?: number }[] = [
    {
      id: 'overview',
      label: 'Live Workforce',
      badge: pendingCorrectionsCount > 0 ? pendingCorrectionsCount : undefined,
      icon: (
        <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0zm6 3a2 2 0 11-4 0 2 2 0 014 0zM7 10a2 2 0 11-4 0 2 2 0 014 0z" />
        </svg>
      ),
    },
    {
      id: 'workstations',
      label: 'Workstations & Screen Capture',
      icon: (
        <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9.75 17L9 20l-1 1h8l-1-1-.75-3M3 13h18M5 17h14a2 2 0 002-2V5a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
        </svg>
      ),
    },
    {
      id: 'leave',
      label: 'Leave & Holidays',
      icon: (
        <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" />
        </svg>
      ),
    },
    {
      id: 'disciplinary',
      label: 'Disciplinary & Warnings',
      icon: (
        <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
        </svg>
      ),
    },
    {
      id: 'documents',
      label: 'Document Vault & KYC',
      icon: (
        <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
        </svg>
      ),
    },
    {
      id: 'complaints',
      label: 'Employee Concerns',
      badge: pendingComplaintsCount,
      icon: (
        <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 10h.01M12 10h.01M16 10h.01M9 16H5a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2h-5l-5 5v-5z" />
        </svg>
      ),
    },
    {
      id: 'workforce',
      label: 'Workforce Directory',
      icon: (
        <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0zm6 3a2 2 0 11-4 0 2 2 0 014 0zM7 10a2 2 0 11-4 0 2 2 0 014 0z" />
        </svg>
      ),
    },
    {
      id: 'payroll',
      label: 'Payroll Prep',
      icon: (
        <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 9V7a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2m2 4h10a2 2 0 002-2v-6a2 2 0 00-2-2H9a2 2 0 00-2 2v6a2 2 0 002 2zm7-5a2 2 0 11-4 0 2 2 0 014 0z" />
        </svg>
      ),
    },
    {
      id: 'ota',
      label: 'App Releases & OTA',
      icon: (
        <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12" />
        </svg>
      ),
    },
    {
      id: 'settings',
      label: 'Settings & Email',
      icon: (
        <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
        </svg>
      ),
    },
    {
      id: 'access',
      label: 'Access Control',
      icon: (
        <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 11c0-1.1.9-2 2-2s2 .9 2 2-.9 2-2 2m-4-2a2 2 0 11-4 0 2 2 0 014 0zM3 20v-1a4 4 0 014-4h2a4 4 0 014 4v1m4-4h4m-2-2v4" />
        </svg>
      ),
    },
  ];
  const visibleTabs = navTabs.filter((t) => canSee(t.id));
  const activeLevel = levelOf(activeTab);

  return (
    <div className="min-h-screen bg-transparent text-slate-100">
      {/* Floating header + tab bar (glass, sticky) */}
      <div className="sticky top-0 z-40 flex flex-col gap-2 px-4 pt-3 pb-2 sm:px-6">
        <Header
          summary={summary}
          connection={connection}
          onLock={() => void signOut()}
          userLabel={sessionUser ? `${sessionUser.displayName}` : undefined}
          unreadNotificationsCount={unreadNotificationsCount}
          onOpenNotifications={() => setNotificationDrawerOpen(true)}
        />

        <nav aria-label="Dashboard sections" className="glass-panel rounded-2xl p-1.5">
          <div className="flex items-center justify-between gap-3 overflow-x-auto">
            <div className="flex items-center gap-1">
              {visibleTabs.map((tab) => {
                const isActive = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setActiveTab(tab.id)}
                    aria-current={isActive ? 'page' : undefined}
                    className={`relative flex shrink-0 items-center gap-2 rounded-xl px-3.5 py-2 text-xs font-bold tracking-tight transition-all duration-200 cursor-pointer ${
                      isActive
                        ? 'bg-accent-gradient text-on-accent shadow-accent'
                        : 'text-slate-400 hover:bg-white/5 hover:text-slate-100'
                    }`}
                  >
                    <span className="shrink-0">{tab.icon}</span>
                    <span className="whitespace-nowrap">{tab.label}</span>
                    {tab.badge !== undefined && tab.badge > 0 && (
                      <span
                        className={`ml-0.5 rounded-full px-1.5 py-0.5 text-[9px] font-black ${
                          isActive ? 'bg-on-accent/25 text-on-accent' : 'bg-rose-500 text-on-accent'
                        }`}
                      >
                        {tab.badge}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            <span className="hidden shrink-0 items-center gap-1.5 rounded-full bg-emerald-500/10 px-3 py-1 text-xs font-semibold text-emerald-400 border border-emerald-500/20 xl:inline-flex">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-pulse" />
              Office beacon active
            </span>
          </div>
        </nav>
      </div>

      {summary && <WarningBar summary={summary} />}

      {error && (
        <div className="mx-6 mt-4 flex items-center gap-3 rounded-2xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-xs text-rose-300 shadow-lg shadow-rose-500/5">
          <svg className="h-4 w-4 shrink-0 text-rose-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
          </svg>
          <span>{error} — displaying cached state.</span>
        </div>
      )}

      <main className="px-4 pb-12 pt-4 sm:px-6">
        {canOverview && !summary ? (
          <div className="flex h-64 flex-col items-center justify-center gap-3">
            <div className="h-8 w-8 animate-spin rounded-full border-2 border-indigo-500 border-t-transparent" />
            <p className="text-sm font-medium text-slate-400">Synchronizing workforce intelligence…</p>
          </div>
        ) : (
          <>
            {activeLevel === 'view' && activeTab !== 'access' && (
              <div role="note" className="mb-4 flex items-center gap-2.5 rounded-2xl border border-sky-500/30 bg-sky-500/10 px-4 py-2.5 text-xs text-sky-100">
                <svg className="h-4 w-4 shrink-0 text-sky-300" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
                </svg>
                <span><strong className="font-semibold">View only.</strong> You can look at everything on this tab, but changes are switched off for your account.</span>
              </div>
            )}

            {/* 1. CONSOLIDATED LIVE WORKFORCE COMMAND CENTER */}
            {activeTab === 'overview' && summary && (
              <div className="grid grid-cols-1 gap-6 xl:grid-cols-[minmax(0,2.2fr)_minmax(0,1fr)]">
                <div className="flex min-w-0 flex-col gap-6">
                  <UnifiedWorkforcePanel
                    summary={summary}
                    employees={employees}
                    corrections={corrections}
                    onDecideCorrection={decideCorrection}
                    onRefreshCorrections={loadCorrections}
                    openCorrectionsSignal={focus?.target === 'corrections' ? focus.nonce : undefined}
                    onExportCsv={exportCsv}
                    onSelectEmployee={(emp, open) => {
                      setDrawerOpen(open ?? null);
                      setSelectedEmployee(emp);
                    }}
                  />
                </div>

                <div className="flex min-w-0 flex-col gap-6">
                  <HrAlertsPanel focusSignal={focus?.target === 'hr-alerts' ? focus.nonce : undefined} />
                  {summary && <ActivityFeed movements={summary.recentMovements} />}
                </div>
              </div>
            )}

            {/* 2. WORKSTATIONS & SCREEN CAPTURE TAB */}
            {activeTab === 'workstations' && (
              <div className="flex flex-col gap-6">
                <WorkstationsPanel
                  onSelectEmployee={(empId) => {
                    // Today's real row (with the shared day view) when there is one,
                    // so the drawer shows the same figures as everywhere else
                    // instead of a 0m placeholder.
                    const live = summary
                      ? [
                          ...(summary.inOffice || []), ...(summary.grace || []), ...(summary.away || []),
                          ...(summary.notArrived || []), ...(summary.onLeave || []),
                        ].find((e) => e.employeeId === empId)
                      : undefined;
                    if (live) {
                      setSelectedEmployee(live);
                      return;
                    }
                    const found = employees.find(e => e.id === empId || e.employeeNumber === empId);
                    if (found) {
                      setSelectedEmployee({
                        employeeId: found.id,
                        employeeName: found.name,
                        role: found.role,
                        status: found.active ? 'IN_OFFICE' : 'AWAY',
                        statusLabel: found.active ? 'Active' : 'Offline',
                        timeWorkedSeconds: 0,
                        timeWorkedFormatted: '0m',
                        firstCheckIn: '—',
                        lastActiveTime: '—',
                        date: new Date().toISOString().slice(0, 10),
                      } as any);
                    }
                  }}
                />
              </div>
            )}

            {/* 3. LEAVE & HOLIDAYS TAB */}
            {activeTab === 'leave' && (
              <div className="flex flex-col gap-6">
                <LeaveManagementPanel />
              </div>
            )}

            {/* 4. DISCIPLINARY & LATENESS TAB */}
            {activeTab === 'disciplinary' && (
              <div className="flex flex-col gap-6">
                <WarningBoard />
              </div>
            )}

            {/* 5. DOCUMENT VAULT & KYC TAB */}
            {activeTab === 'documents' && (
              <div className="flex flex-col gap-6">
                <DocumentVaultPanel />
              </div>
            )}

            {/* 6. EMPLOYEE CONCERNS & COMPLAINTS TAB */}
            {activeTab === 'complaints' && (
              <div className="flex flex-col gap-6">
                <ComplaintsManagementPanel />
              </div>
            )}

            {/* 6. WORKFORCE DIRECTORY TAB */}
            {activeTab === 'workforce' && (
              <div className="grid grid-cols-1 gap-6 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
                <div className="min-w-0">
                  <TeamPanel
                    employees={employees}
                    onAdd={addEmployee}
                    onPair={pairDevice}
                    onRefresh={refresh}
                  />
                </div>
                <div className="flex min-w-0 flex-col gap-6">
                  <div className="glass-panel rounded-2xl p-6">
                    <h3 className="text-base font-bold text-white">Staff Management & Onboarding</h3>
                    <p className="mt-2 text-xs leading-relaxed text-slate-400">
                      Generate 6-digit pairing codes to onboard staff devices onto the Office Tracker system.
                      Once enrolled, their presence will automatically synchronize via mobile check-ins, workstation activity, and office network sensors.
                    </p>
                    <div className="mt-4 rounded-xl border border-indigo-500/20 bg-indigo-500/10 p-4">
                      <div className="flex items-center gap-2 text-xs font-semibold text-indigo-300">
                        <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                        </svg>
                        Automatic Audit Compliance
                      </div>
                      <p className="mt-1 text-[11px] text-slate-400">
                        All device revocations, role adjustments, and KYC verifications are immutably logged with actor timestamps.
                      </p>
                    </div>
                  </div>
                  {summary && <ActivityFeed movements={summary.recentMovements} />}
                </div>
              </div>
            )}

            {/* 7. PAYROLL PREPARATION TAB */}
            {activeTab === 'payroll' && (
              <div className="flex flex-col gap-6">
                <PayrollPanel />
              </div>
            )}

            {/* 8. APP RELEASES & OTA TAB */}
            {activeTab === 'ota' && (
              <div className="flex flex-col gap-6">
                <OtaPanel />
              </div>
            )}

            {/* ACCESS CONTROL (super admin) */}
            {activeTab === 'access' && sessionUser?.canManageAccess && (
              <div className="flex flex-col gap-6">
                <AccessControlPanel currentUserId={sessionUser.id} />
              </div>
            )}

            {/* 9. SETTINGS & EMAIL NOTIFICATIONS TAB */}
            {activeTab === 'settings' && (
              <div className="flex flex-col gap-6">
                <EmailSettingsPanel />
              </div>
            )}
          </>
        )}
      </main>

      {/* Slide-out Employee Detail Drawer */}
      <EmployeeDetailDrawer
        employee={selectedEmployee}
        initialTab={drawerOpen?.tab}
        initialDate={drawerOpen?.date}
        todayKey={summary?.currentDateKey}
        onClose={() => {
          setSelectedEmployee(null);
          setDrawerOpen(null);
        }}
        onOpenPairing={async (emp) => {
          await pairDevice({ id: emp.id, name: emp.name } as any);
        }}
        onRefresh={refresh}
      />

      {/* Slide-out HR Notifications Drawer */}
      <NotificationDrawer
        open={notificationDrawerOpen}
        onClose={() => setNotificationDrawerOpen(false)}
        notifications={notifications}
        unreadCount={unreadNotificationsCount}
        onRefresh={loadNotifications}
        onNavigate={navigateTo}
      />

      {/* Single-Use Enrollment Code Modal (Always in front of drawers) */}
      {pairing && (
        <CodeModal
          code={pairing.code}
          employeeName={pairing.name}
          expires={pairing.expiresAtDisplay}
          onClose={() => setPairing(null)}
        />
      )}

      {/* Real-Time Toast Notification Banner for Incoming Requests */}
      {toastNotification && (
        <div role="status"
          className="glass-panel-elevated fixed bottom-6 right-6 z-50 flex max-w-md items-start gap-3.5 rounded-2xl border-indigo-500/40 p-4 text-white animate-in slide-in-from-bottom-5 duration-300">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-accent-gradient text-on-accent shadow-accent">
            <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M15 17h5l-1.4-1.4A2 2 0 0118 14.2V11a6 6 0 00-4-5.7V5a2 2 0 10-4 0v.3A6 6 0 006 11v3.2a2 2 0 01-.6 1.4L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9" />
            </svg>
          </div>
          <div className="flex-1 min-w-0">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex rounded-md bg-indigo-500/20 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-indigo-300">
                {toastNotification.category}
              </span>
              <span className="text-[11px] text-slate-400">{toastNotification.at}</span>
            </div>
            <h4 className="mt-1 text-sm font-bold tracking-tight text-white line-clamp-1">
              {toastNotification.title}
            </h4>
            <p className="mt-0.5 text-xs text-slate-300 line-clamp-2">
              {toastNotification.body}
            </p>
            <div className="mt-3 flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  openNotification(toastNotification);
                  setToastNotification(null);
                }}
                className="rounded-xl bg-accent-gradient hover:brightness-110 px-3 py-1.5 text-xs font-bold text-on-accent shadow-accent transition cursor-pointer"
              >
                Review Now
              </button>
              <button
                type="button"
                onClick={() => setToastNotification(null)}
                className="rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 px-3 py-1.5 text-xs font-medium text-slate-300 transition cursor-pointer"
              >
                Dismiss
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
