'use client';

import React, { useEffect, useState, useCallback } from 'react';
import { api } from '../lib/api';
import type { EmployeeDay, WorkstationItem, AppUsageItem, ScreenshotItem, EmployeeScreenshotsResponse, ShiftPattern } from '../lib/types';
import { Badge, Button } from './primitives';
import { ManualTimeModal } from './ManualTimeModal';
import { EmploymentStatusControl } from './EmploymentStatusControl';
import { ExportReportModal } from './ExportReportModal';
import { LiveScreenViewer } from './LiveScreenViewer';
import { EmployeeHistory } from './history/EmployeeHistory';
import { useHistoryStore } from './history/historyStore';
import { isDateKey, monthOf, type HistoryView } from './history/historyMeta';
import { localDateKey } from './payroll/format';
import {
  AlertTriangleIcon,
  BotIcon,
  BriefcaseIcon,
  BrowserIcon,
  CalendarIcon,
  CameraIcon,
  ChartBarIcon,
  ChatBubbleIcon,
  CheckCircleIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ClockIcon,
  CodeIcon,
  CoffeeIcon,
  DownloadIcon,
  FilmIcon,
  GitBranchIcon,
  GlobeIcon,
  HistoryIcon,
  HourglassIcon,
  LaptopIcon,
  LockIcon,
  MailIcon,
  RefreshIcon,
  ScaleIcon,
  TimerIcon,
  TrashIcon,
  VideoIcon,
  XIcon,
  ZoomInIcon,
} from './icons';

interface EmployeeDetailDrawerProps {
  employee: EmployeeDay | null;
  onClose: () => void;
  onOpenPairing?: (employee: { id: string; name: string }) => Promise<void> | void;
  onRefresh?: () => void;
  /** Tab to show when the drawer opens (e.g. 'history' from a past-date list). */
  initialTab?: DrawerTab;
  /** YYYY-MM-DD to open on the History tab. */
  initialDate?: string;
  /** Today's YYYY-MM-DD in the office timezone (the summary's currentDateKey). */
  todayKey?: string;
}

export type DrawerTab = 'sessions' | 'history' | 'workstation' | 'apps' | 'policy' | 'screenshots' | 'schedule';

/** How a caller asks for the drawer to open somewhere other than its default tab. */
export interface DrawerOpenOptions {
  tab?: DrawerTab;
  date?: string;
}

function formatBytes(bytes: number) {
  if (!bytes || bytes <= 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`;
}

function formatSeconds(secs: number) {
  if (!secs || secs <= 0) return '0m';
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function getAppCategory(appName: string, explicitCategory?: 'WEBSITE' | 'APPLICATION') {
  const lower = (appName || '').toLowerCase();

  if (lower.includes('youtube')) {
    return { label: 'Streaming (Web)', icon: <FilmIcon className="h-5 w-5" />, badgeClass: 'text-rose-400 bg-rose-500/10 border-rose-500/20' };
  }
  if (lower.includes('whatsapp') || lower.includes('web.whatsapp')) {
    return { label: 'WhatsApp Web', icon: <ChatBubbleIcon className="h-5 w-5" />, badgeClass: 'text-emerald-400 bg-emerald-500/10 border-emerald-500/20' };
  }
  if (lower.includes('github') || lower.includes('gitlab')) {
    return { label: 'Code Repository', icon: <GitBranchIcon className="h-5 w-5" />, badgeClass: 'text-purple-400 bg-purple-500/10 border-purple-500/20' };
  }
  if (lower.includes('chatgpt') || lower.includes('openai') || lower.includes('claude') || lower.includes('gemini')) {
    return { label: 'AI Portal', icon: <BotIcon className="h-5 w-5" />, badgeClass: 'text-teal-400 bg-teal-500/10 border-teal-500/20' };
  }
  if (lower.includes('mail.google') || lower.includes('gmail')) {
    return { label: 'Email (Web)', icon: <MailIcon className="h-5 w-5" />, badgeClass: 'text-red-400 bg-red-500/10 border-red-500/20' };
  }
  if (lower.includes('linkedin')) {
    return { label: 'Professional Network', icon: <BriefcaseIcon className="h-5 w-5" />, badgeClass: 'text-blue-400 bg-blue-500/10 border-blue-500/20' };
  }
  if (
    explicitCategory === 'WEBSITE' ||
    lower.includes('.com') ||
    lower.includes('.org') ||
    lower.includes('.net') ||
    lower.includes('.io') ||
    lower.includes('.app') ||
    lower.includes('.dev') ||
    lower.includes('.ai') ||
    lower.includes('.co')
  ) {
    return { label: 'Website / Portal', icon: <GlobeIcon className="h-5 w-5" />, badgeClass: 'text-cyan-400 bg-cyan-500/10 border-cyan-500/20' };
  }
  if (
    lower.includes('code') ||
    lower.includes('antigravity') ||
    lower.includes('ide') ||
    lower.includes('studio') ||
    lower.includes('terminal') ||
    lower.includes('git') ||
    lower.includes('dbeaver') ||
    lower.includes('postman')
  ) {
    return { label: 'Development', icon: <CodeIcon className="h-5 w-5" />, badgeClass: 'text-sky-400 bg-sky-500/10 border-sky-500/20' };
  }
  if (
    lower.includes('chrome') ||
    lower.includes('edge') ||
    lower.includes('firefox') ||
    lower.includes('browser') ||
    lower.includes('safari') ||
    lower.includes('brave')
  ) {
    return { label: 'Web Browser', icon: <BrowserIcon className="h-5 w-5" />, badgeClass: 'text-indigo-400 bg-indigo-500/10 border-indigo-500/20' };
  }
  if (
    lower.includes('teams') ||
    lower.includes('slack') ||
    lower.includes('zoom') ||
    lower.includes('meet') ||
    lower.includes('outlook') ||
    lower.includes('discord')
  ) {
    return { label: 'Communication', icon: <ChatBubbleIcon className="h-5 w-5" />, badgeClass: 'text-emerald-400 bg-emerald-500/10 border-emerald-500/20' };
  }
  if (
    lower.includes('excel') ||
    lower.includes('word') ||
    lower.includes('docs') ||
    lower.includes('sheets') ||
    lower.includes('notion') ||
    lower.includes('figma')
  ) {
    return { label: 'Productivity', icon: <ChartBarIcon className="h-5 w-5" />, badgeClass: 'text-amber-400 bg-amber-500/10 border-amber-500/20' };
  }
  if (lower.includes('spotify') || lower.includes('netflix')) {
    return { label: 'Media', icon: <FilmIcon className="h-5 w-5" />, badgeClass: 'text-rose-400 bg-rose-500/10 border-rose-500/20' };
  }
  return { label: 'Application', icon: <LaptopIcon className="h-5 w-5" />, badgeClass: 'text-slate-400 bg-slate-500/10 border-slate-500/20' };
}

export function EmployeeDetailDrawer({ employee, onClose, onOpenPairing, onRefresh, initialTab, initialDate, todayKey }: EmployeeDetailDrawerProps) {
  const [activeTab, setActiveTab] = useState<DrawerTab>('sessions');

  // Attendance history: fetched months/days live in this store for as long as
  // the drawer is open; the view (month, open day, layout) survives tab switches.
  const historyStore = useHistoryStore();
  const clearHistory = historyStore.clear;
  const [historyView, setHistoryView] = useState<HistoryView | null>(null);
  const [fallbackToday] = useState(() => localDateKey());
  const historyToday = todayKey || fallbackToday;

  // Apply an open request (tab + date) once per opening, adjusting state
  // during render rather than in an effect.
  const openIntent = employee ? `${employee.employeeId}|${initialTab ?? ''}|${initialDate ?? ''}` : '';
  const [appliedIntent, setAppliedIntent] = useState('');
  if (openIntent !== appliedIntent) {
    setAppliedIntent(openIntent);
    if (employee) {
      if (initialTab) setActiveTab(initialTab);
      const date = isDateKey(initialDate) ? (initialDate > historyToday ? historyToday : initialDate) : null;
      setHistoryView(date ? { month: monthOf(date), day: date, mode: 'calendar' } : null);
    }
  }
  const [workstation, setWorkstation] = useState<WorkstationItem | null>(null);
  const [apps, setApps] = useState<AppUsageItem[]>([]);
  const [loadingTelemetry, setLoadingTelemetry] = useState(false);
  const [generatingPairing, setGeneratingPairing] = useState(false);
  const [isManualTimeModalOpen, setIsManualTimeModalOpen] = useState(false);
  const [manualModalMode, setManualModalMode] = useState<'TIME' | 'BREAK' | 'PERIOD_CREDIT' | 'DEFICIT_FIX'>('TIME');
  const [manualModalDate, setManualModalDate] = useState<string | undefined>(undefined);
  const [manualModalCallback, setManualModalCallback] = useState<(() => void) | null>(null);
  const [isExportModalOpen, setIsExportModalOpen] = useState(false);
  // HR "Resume shift": reopen today's day after any clock-out.
  const [resumeOpen, setResumeOpen] = useState(false);
  const [resumeCredit, setResumeCredit] = useState(true);
  const [resumeReason, setResumeReason] = useState('');
  const [resuming, setResuming] = useState(false);
  const [resumeMsg, setResumeMsg] = useState<{ ok: boolean; text: string } | null>(null);

  // Live Screen View State (the session itself lives in LiveScreenViewer)
  const [isLiveScreenOpen, setIsLiveScreenOpen] = useState(false);

  const handlePairDevice = async () => {
    if (!onOpenPairing || !employee || generatingPairing) return;
    setGeneratingPairing(true);
    try {
      await onOpenPairing({ id: employee.employeeId, name: employee.employeeName });
    } finally {
      setGeneratingPairing(false);
    }
  };

  const handleCloseDrawer = useCallback(() => {
    if (isLiveScreenOpen && workstation?.deviceId) {
      api.stopLiveStream(workstation.deviceId).catch(() => {});
    }
    setIsLiveScreenOpen(false);
    clearHistory();
    onClose();
  }, [isLiveScreenOpen, workstation?.deviceId, onClose, clearHistory]);

  // Close on Escape key press
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (isLiveScreenOpen) {
          if (workstation?.deviceId) {
            api.stopLiveStream(workstation.deviceId).catch(() => {});
          }
          setIsLiveScreenOpen(false);
        } else {
          handleCloseDrawer();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleCloseDrawer, isLiveScreenOpen, workstation?.deviceId]);

  // Load workstation and app telemetry when an employee is selected
  const loadTelemetry = useCallback(async (empId: string) => {
    setLoadingTelemetry(true);
    try {
      const [wsRes, appRes] = await Promise.all([
        api.fetchWorkstations().catch(() => null),
        api.fetchAppUsage().catch(() => null),
      ]);

      if (wsRes?.workstations) {
        const matchWs = wsRes.workstations.find((w) => w.employeeId === empId) || null;
        setWorkstation(matchWs);
      } else {
        setWorkstation(null);
      }

      if (appRes?.appUsage) {
        const matchApps = appRes.appUsage.filter((a) => a.employeeId === empId);
        // Sort descending by activeSeconds
        matchApps.sort((a, b) => (b.activeSeconds || 0) - (a.activeSeconds || 0));
        setApps(matchApps);
      } else {
        setApps([]);
      }
    } finally {
      setLoadingTelemetry(false);
    }
  }, []);

  // Screenshots & Surveillance State
  const [shotsData, setShotsData] = useState<EmployeeScreenshotsResponse | null>(null);
  const [shotsLoading, setShotsLoading] = useState(false);
  const [shotsError, setShotsError] = useState<string | null>(null);
  const [selectedShotDate, setSelectedShotDate] = useState<string>(() => new Date().toISOString().slice(0, 10));
  const [shotEnabled, setShotEnabled] = useState<boolean>(false);
  const [shotInterval, setShotInterval] = useState<number>(5);
  const [shotMode, setShotMode] = useState<'ACTIVE_ONLY' | 'CONTINUOUS'>('ACTIVE_ONLY');
  const [savingShotConfig, setSavingShotConfig] = useState<boolean>(false);
  const [shotConfigSuccess, setShotConfigSuccess] = useState<string | null>(null);
  const [lightboxShot, setLightboxShot] = useState<ScreenshotItem | null>(null);
  const [lightboxIndex, setLightboxIndex] = useState<number>(0);
  const [selectedShotIds, setSelectedShotIds] = useState<Set<string>>(new Set());
  const [isDeletingShots, setIsDeletingShots] = useState<boolean>(false);

  const loadEmployeeScreenshots = useCallback(async (empId: string, dateStr: string) => {
    setShotsLoading(true);
    setShotsError(null);
    try {
      const res = await api.fetchEmployeeScreenshots(empId, dateStr);
      setShotsData(res);
      if (res.employee) {
        setShotEnabled(res.employee.screenshotEnabled);
        setShotInterval(res.employee.intervalMinutes || 5);
        setShotMode(res.employee.mode || 'ACTIVE_ONLY');
      }
    } catch (err: any) {
      setShotsError(err?.message || 'Failed to load screenshots');
    } finally {
      setShotsLoading(false);
    }
  }, []);

  const handleSaveScreenshotConfig = async () => {
    if (!employee?.employeeId) return;
    setSavingShotConfig(true);
    setShotConfigSuccess(null);
    try {
      await api.updateScreenshotConfig(employee.employeeId, {
        enabled: shotEnabled,
        intervalMinutes: shotInterval,
        mode: shotMode,
      });
      setShotConfigSuccess(
        shotEnabled
          ? `Screen surveillance activated! Capturing every ${shotInterval}m in ${shotMode === 'ACTIVE_ONLY' ? 'Active Work' : 'Continuous'} mode.`
          : 'Screenshot surveillance disabled for this employee.'
      );
      setTimeout(() => setShotConfigSuccess(null), 5000);
      loadEmployeeScreenshots(employee.employeeId, selectedShotDate);
    } catch (err: any) {
      alert('Failed to update screenshot config: ' + (err?.message || 'Unknown error'));
    } finally {
      setSavingShotConfig(false);
    }
  };

  const handleDeleteSingleShot = async (shotId: string) => {
    if (!confirm('Are you sure you want to permanently delete this screenshot from Supabase S3?')) return;
    try {
      await api.deleteScreenshots([shotId]);
      if (employee?.employeeId) {
        loadEmployeeScreenshots(employee.employeeId, selectedShotDate);
      }
      if (lightboxShot?.id === shotId) {
        setLightboxShot(null);
      }
    } catch (err: any) {
      alert('Failed to delete screenshot: ' + (err?.message || 'Unknown error'));
    }
  };

  const handleDeleteSelectedShots = async () => {
    if (selectedShotIds.size === 0) return;
    if (!confirm(`Permanently delete ${selectedShotIds.size} selected screenshot(s) from Supabase S3?`)) return;
    setIsDeletingShots(true);
    try {
      await api.deleteScreenshots(Array.from(selectedShotIds));
      setSelectedShotIds(new Set());
      if (employee?.employeeId) {
        loadEmployeeScreenshots(employee.employeeId, selectedShotDate);
      }
    } catch (err: any) {
      alert('Failed to delete screenshots: ' + (err?.message || 'Unknown error'));
    } finally {
      setIsDeletingShots(false);
    }
  };

  const handleToggleSelectShot = (shotId: string) => {
    setSelectedShotIds((prev) => {
      const next = new Set(prev);
      if (next.has(shotId)) next.delete(shotId);
      else next.add(shotId);
      return next;
    });
  };

  const handleSelectAllShots = () => {
    if (!shotsData?.screenshots) return;
    if (selectedShotIds.size === shotsData.screenshots.length) {
      setSelectedShotIds(new Set());
    } else {
      setSelectedShotIds(new Set(shotsData.screenshots.map((s) => s.id)));
    }
  };

  // Shift, Remote Work & Overtime Configuration State (HR Only)
  const [availableShifts, setAvailableShifts] = useState<ShiftPattern[]>([]);
  const [employeeProfile, setEmployeeProfile] = useState<any>(null);
  const [shiftSelectionMode, setShiftSelectionMode] = useState<'PRESET' | 'CUSTOM'>('PRESET');
  const [selectedShiftId, setSelectedShiftId] = useState<string>('wp_default');
  const [customStartTime, setCustomStartTime] = useState<string>('11:00');
  const [customEndTime, setCustomEndTime] = useState<string>('19:00');
  const [customBreakMinutes, setCustomBreakMinutes] = useState<number>(30);
  const [customGraceMinutes, setCustomGraceMinutes] = useState<number>(10);
  const [customWorkingDays, setCustomWorkingDays] = useState<string>('mon,tue,wed,thu,fri');
  const [overtimeCounted, setOvertimeCounted] = useState<boolean>(false);
  const [flexibleHours, setFlexibleHours] = useState<boolean>(false);
  const [flexibleTargetHours, setFlexibleTargetHours] = useState<number>(8);
  const [selectedWorkMode, setSelectedWorkMode] = useState<'IN_OFFICE' | 'REMOTE' | 'HYBRID'>('IN_OFFICE');
  const [shiftsLoading, setShiftsLoading] = useState(false);
  const [savingShift, setSavingShift] = useState(false);
  const [shiftSuccessMsg, setShiftSuccessMsg] = useState<string | null>(null);
  const [shiftErrorMsg, setShiftErrorMsg] = useState<string | null>(null);

  const loadShiftData = useCallback(async (empId: string) => {
    setShiftsLoading(true);
    try {
      const [shiftsRes, profileRes, assignRes] = await Promise.all([
        api.fetchShifts().catch(() => null),
        api.getEmployeeProfile(empId).catch(() => null),
        api.getEmployeeShiftAssignment(empId).catch(() => null),
      ]);
      if (shiftsRes?.shifts) {
        setAvailableShifts(shiftsRes.shifts);
      }
      const assign = assignRes?.employee;
      const prof = profileRes?.profile;
      if (assign || prof) {
        setEmployeeProfile(prof || assign);
        setSelectedWorkMode(assign?.workMode || prof?.workMode || 'IN_OFFICE');
        const isOt = assign?.overtimeCounted !== undefined
          ? assign.overtimeCounted
          : Boolean(prof?.overtimeCounted);
        setOvertimeCounted(isOt);
        const isFlex = assign?.flexibleHours !== undefined
          ? Boolean(assign.flexibleHours)
          : Boolean(assign?.schedule?.flexibleHours);
        setFlexibleHours(isFlex);
        const flexMins = assign?.flexibleTargetMinutes ?? assign?.schedule?.flexibleTargetMinutes;
        setFlexibleTargetHours(flexMins ? Math.round((Number(flexMins) / 60) * 100) / 100 : 8);

        const schedule = assign?.schedule || prof?.schedule;
        const patId = schedule?.patternId;
        if (patId && patId.startsWith('wp_custom_')) {
          setShiftSelectionMode('CUSTOM');
          if (schedule.startTime) setCustomStartTime(schedule.startTime);
          if (schedule.endTime) setCustomEndTime(schedule.endTime);
          if (schedule.permittedBreakMinutes !== undefined) setCustomBreakMinutes(schedule.permittedBreakMinutes);
          if (schedule.graceMinutes !== undefined) setCustomGraceMinutes(schedule.graceMinutes);
          if (schedule.workingDays) setCustomWorkingDays(schedule.workingDays);
        } else {
          setShiftSelectionMode('PRESET');
          setSelectedShiftId(patId || 'wp_default');
          if (schedule) {
            if (schedule.startTime) setCustomStartTime(schedule.startTime);
            if (schedule.endTime) setCustomEndTime(schedule.endTime);
            if (schedule.permittedBreakMinutes !== undefined) setCustomBreakMinutes(schedule.permittedBreakMinutes);
            if (schedule.graceMinutes !== undefined) setCustomGraceMinutes(schedule.graceMinutes);
            if (schedule.workingDays) setCustomWorkingDays(schedule.workingDays);
          }
        }
      }
    } finally {
      setShiftsLoading(false);
    }
  }, []);

  const handleSaveShiftAndMode = async () => {
    if (!employee?.employeeId) return;
    setSavingShift(true);
    setShiftSuccessMsg(null);
    setShiftErrorMsg(null);
    try {
      const payload: any = {
        workMode: selectedWorkMode,
        remoteAllowed: selectedWorkMode === 'REMOTE' || selectedWorkMode === 'HYBRID',
        overtimeCounted,
        flexibleHours,
        flexibleTargetMinutes: flexibleHours ? Math.round((Number(flexibleTargetHours) || 8) * 60) : null,
      };

      if (shiftSelectionMode === 'CUSTOM') {
        payload.customShift = {
          startTime: customStartTime,
          endTime: customEndTime,
          permittedBreakMinutes: Number(customBreakMinutes) || 30,
          graceMinutes: Number(customGraceMinutes) || 10,
          workingDays: customWorkingDays || 'mon,tue,wed,thu,fri',
        };
      } else {
        payload.workingPatternId = selectedShiftId;
      }

      await api.assignEmployeeShift(employee.employeeId, payload);
      setShiftSuccessMsg('Shift hours, custom break allowance and overtime policy updated successfully by HR!');
      setTimeout(() => setShiftSuccessMsg(null), 5000);
      await loadShiftData(employee.employeeId);
      if (onRefresh) onRefresh();
    } catch (err: any) {
      setShiftErrorMsg(err?.message || 'Failed to update schedule');
    } finally {
      setSavingShift(false);
    }
  };

  useEffect(() => {
    if (employee?.employeeId) {
      loadTelemetry(employee.employeeId);
      loadEmployeeScreenshots(employee.employeeId, selectedShotDate);
      loadShiftData(employee.employeeId);
    }
  }, [employee?.employeeId, selectedShotDate, loadTelemetry, loadEmployeeScreenshots, loadShiftData]);

  // Live Screen Override & Handlers
  const isLiveScreenDisabled = Boolean(
    workstation?.liveScreenEnabled === false ||
      employee?.employeeId === 'emp_8619' ||
      employee?.employeeNumber?.toUpperCase() === 'PK016' ||
      (employee?.employeeName || '').toLowerCase().replace(/\s+/g, '') === 'abdullahshahid' ||
      (workstation?.employeeName || '').toLowerCase().replace(/\s+/g, '') === 'abdullahshahid',
  );

  const handleOpenLiveScreen = () => {
    if (!workstation?.deviceId || isLiveScreenDisabled) return;
    const confirmed = window.confirm(
      `Start live screen viewing for ${employee?.employeeName || 'this employee'}? ` +
        'Their workstation screen will be streamed to you in near real time until you close this view.',
    );
    if (!confirmed) return;
    setIsLiveScreenOpen(true);
  };

  // LiveScreenViewer stops the stream itself when it closes.
  const handleCloseLiveScreen = useCallback(() => {
    setIsLiveScreenOpen(false);
  }, []);

  if (!employee) return null;

  const initials = employee.employeeName
    .split(' ')
    .map((n) => n[0])
    .slice(0, 2)
    .join('')
    .toUpperCase();

  // Shift calculation (dynamically resolved from employee's assigned shift pattern)
  // The full day, break included: totalMinutes is time present, break and all.
  // The scheduled shift (start to end, e.g. 11:00-19:00 = 8h), break included:
  // totalMinutes is time present, break and all.
  const REQUIRED_SHIFT_MINUTES = (() => {
    const sch = employeeProfile?.schedule;
    const toMin = (t?: string) => {
      const m = /^(\d{1,2}):(\d{2})/.exec(t || '');
      return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
    };
    const len = toMin(sch?.endTime) - toMin(sch?.startTime);
    if (Number.isFinite(len) && len > 0) return len;
    return (sch?.dayEquivalentMinutes || 450) + (sch?.breakMinutes ?? 30);
  })();
  // The shared day view decides today's numbers (identical on the phone and
  // the laptop). The profile-based target above is only a fallback for a
  // backend that doesn't send `day`.
  const day = employee.day;
  const canHrResume = Boolean(day?.checkedOut && employee.date === historyToday);

  const handleResumeShift = async () => {
    if (!employee || resuming) return;
    setResuming(true);
    setResumeMsg(null);
    try {
      const r = await api.resumeEmployeeShift(employee.employeeId, resumeCredit, resumeReason.trim() || undefined);
      setResumeMsg({ ok: true, text: r.message || 'Shift resumed.' });
      setResumeOpen(false);
      setResumeReason('');
      if (onRefresh) onRefresh();
    } catch (err: any) {
      setResumeMsg({ ok: false, text: err?.message || 'Could not resume the shift.' });
    } finally {
      setResuming(false);
    }
  };
  const targetMinutes = day ? day.targetMinutes : REQUIRED_SHIFT_MINUTES;
  const workedMinutes = day ? day.workedMinutes : (employee.totalMinutes || 0);
  const shiftProgressPercent = day
    ? day.progressPercent
    : Math.min(100, Math.round((workedMinutes / REQUIRED_SHIFT_MINUTES) * 100));
  const remainingMinutes = day ? day.remainingMinutes : Math.max(0, REQUIRED_SHIFT_MINUTES - workedMinutes);
  const remainingFormatted = `${Math.floor(remainingMinutes / 60)}h ${remainingMinutes % 60}m`;
  const permittedBreak = day ? day.permittedBreakMinutes : 30;

  const isLate = (employee.lateMinutes ?? 0) > 0 || employee.isLate;

  // Separate website domains vs desktop software
  const isWebsiteApp = (app: AppUsageItem) => {
    if (app.category === 'WEBSITE') return true;
    if (app.category === 'APPLICATION') return false;
    const lower = (app.appName || '').toLowerCase().trim();
    if (lower === 'whatsapp' || lower === 'whatsapp.root' || lower === 'worksync' || lower === 'desktop active') {
      return false;
    }
    if (/\((chrome|edge|firefox|safari|brave|arc|opera|vivaldi|browser)\)/i.test(lower)) {
      return true;
    }
    return (
      /\.(com|org|net|io|app|co|uk|pk|ai|dev|tech|edu|gov|me|gg|tv|us|ca|au|de|fr|in|xyz|info|biz|cloud|so|sh|ly)(\b|\/|\s|$)/i.test(lower) ||
      lower.includes('web browsing') ||
      lower.startsWith('http://') ||
      lower.startsWith('https://') ||
      lower.startsWith('localhost')
    );
  };

  const websiteItems = apps.filter(isWebsiteApp);
  const desktopItems = apps.filter((a) => !isWebsiteApp(a));

  const totalWebSeconds = websiteItems.reduce((acc, a) => acc + (a.activeSeconds || 0), 0);
  const totalDesktopSeconds = desktopItems.reduce((acc, a) => acc + (a.activeSeconds || 0), 0);

  return (
    <div className="fixed inset-0 z-50 overflow-hidden">
      {/* Backdrop */}
      <div
        onClick={handleCloseDrawer}
        className="fixed inset-0 bg-black/60 backdrop-blur-md transition-opacity animate-fade-in cursor-pointer"
        aria-hidden="true"
      />

      {/* Slide-over Drawer Panel */}
      <div className="fixed inset-y-0 right-0 flex max-w-full pl-6 pointer-events-none">
        <div className="w-screen max-w-2xl pointer-events-auto bg-sheet border-l border-white/10 shadow-2xl flex flex-col animate-slide-in-right">
          {/* Top Bar / Header */}
          <div className="flex items-center justify-between border-b border-white/8 px-6 py-4 bg-slate-950/60 backdrop-blur-xl">
            <div className="flex items-center gap-2">
              <span className="h-2 w-2 rounded-full bg-emerald-400 animate-pulse" />
              <span className="text-xs font-bold uppercase tracking-wider text-slate-400">
                Workforce Intelligence Profile
              </span>
            </div>
            <button
              onClick={handleCloseDrawer}
              type="button"
              className="rounded-xl border border-white/10 bg-slate-900/80 p-1.5 text-slate-400 hover:bg-white/10 hover:text-white transition cursor-pointer"
              title="Close (Esc)"
            >
              <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>

          {/* Drawer Body */}
          <div className="flex-1 overflow-y-auto p-6 space-y-6">
            {/* Employee Hero Card */}
            <div className="glass-panel-elevated rounded-2xl p-5 relative overflow-hidden border border-white/12">
              {/* Subtle ambient accent glow */}
              <div className="absolute top-0 right-0 -mr-16 -mt-16 h-48 w-48 rounded-full bg-indigo-500/10 blur-3xl pointer-events-none" />

              {/* Top Section: Identity & Status Badge */}
              <div className="flex items-start justify-between gap-4">
                <div className="flex items-center gap-4 min-w-0 flex-1">
                  <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl bg-gradient-to-br from-indigo-600 via-indigo-700 to-slate-900 border border-indigo-400/30 text-lg font-black text-on-accent shadow-xl shadow-indigo-950/50">
                    {initials}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2.5 flex-wrap">
                      <h2 className="text-xl font-black text-white tracking-tight">
                        {employee.employeeName}
                      </h2>
                      {employee.employeeNumber && (
                        <span className="shrink-0 rounded-lg bg-indigo-500/20 px-2 py-0.5 text-xs font-mono font-bold text-indigo-300 border border-indigo-500/30">
                          {employee.employeeNumber}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2 flex-wrap mt-1">
                      <span className="text-xs font-medium text-slate-300">{employee.role}</span>
                      <span className="text-slate-600">•</span>
                      <span className="inline-flex items-center gap-1.5 text-[11px] text-slate-400 whitespace-nowrap">
                        <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                        {employee.presenceSource ? `via ${employee.presenceSource}` : 'App / Workstation'}
                      </span>
                      <span className="text-slate-600">•</span>
                      <span className="text-[11px] text-emerald-400 font-semibold whitespace-nowrap">
                        Office Wi-Fi Verified
                      </span>
                    </div>
                  </div>
                </div>

                {/* Primary Status Badge Top Right */}
                <div className="shrink-0">
                  <Badge
                    tone={
                      employee.status === 'IN_OFFICE'
                        ? 'ok'
                        : employee.status === 'GRACE_PERIOD'
                        ? 'warn'
                        : employee.status === 'AWAY'
                        ? 'muted'
                        : 'dim'
                    }
                    dot
                    size="md"
                  >
                    {employee.statusLabel || employee.status}
                  </Badge>
                </div>
              </div>

              <EmploymentStatusControl employeeId={employee.employeeId} employeeName={employee.employeeName} onChanged={onRefresh} />

              {/* Actions & Alerts Toolbar */}
              <div className="mt-4 pt-3.5 border-t border-white/8 flex items-center justify-between gap-3 flex-wrap">
                <div className="flex items-center gap-2 flex-wrap">
                  {/* Live Screen Quick Button */}
                  {workstation?.deviceId && !isLiveScreenDisabled && (
                    <button
                      type="button"
                      onClick={handleOpenLiveScreen}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-gradient-to-r from-red-600 via-rose-600 to-red-700 hover:from-red-500 hover:to-rose-500 px-3.5 py-1.5 text-xs font-bold text-on-accent shadow-lg shadow-rose-950/40 border border-rose-400/30 transition-all duration-200 cursor-pointer active:scale-95"
                      title="Real-time ephemeral live screen feed"
                    >
                      <span className="relative flex h-2 w-2">
                        <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-rose-300 opacity-75" />
                        <span className="relative inline-flex rounded-full h-2 w-2 bg-white" />
                      </span>
                      <VideoIcon className="h-3.5 w-3.5 shrink-0" />
                      <span>Live Screen</span>
                    </button>
                  )}

                  {/* HR Direct Manual Time Button */}
                  <button
                    type="button"
                    onClick={() => setIsManualTimeModalOpen(true)}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600/20 hover:bg-indigo-600/40 text-indigo-200 border border-indigo-500/30 px-3.5 py-1.5 text-xs font-bold transition-all duration-200 cursor-pointer active:scale-95 shadow-sm"
                    title="HR Direct Attendance & Time Adjustment"
                  >
                    <TimerIcon className="h-3.5 w-3.5 shrink-0" />
                    <span>Add Manual Time</span>
                  </button>

                  {/* Export Report for this employee */}
                  <button
                    type="button"
                    onClick={() => setIsExportModalOpen(true)}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-violet-600/20 hover:bg-violet-600/40 text-violet-200 border border-violet-500/30 px-3.5 py-1.5 text-xs font-bold transition-all duration-200 cursor-pointer active:scale-95 shadow-sm"
                    title="Export Attendance, Deficit & Employment Records (Excel/CSV)"
                  >
                    <DownloadIcon className="h-3.5 w-3.5 shrink-0" />
                    <span>Export Report</span>
                  </button>

                  {/* HR Resume Shift: reopen today's day after any clock-out */}
                  {canHrResume && (
                    <button
                      type="button"
                      onClick={() => { setResumeOpen(o => !o); setResumeMsg(null); }}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600/20 hover:bg-emerald-600/40 text-emerald-200 border border-emerald-500/30 px-3.5 py-1.5 text-xs font-bold transition-all duration-200 cursor-pointer active:scale-95 shadow-sm"
                      title="Reopen today's working day after a clock-out"
                    >
                      <RefreshIcon className="h-3.5 w-3.5 shrink-0" />
                      <span>Resume Shift</span>
                    </button>
                  )}

                  {/* Screenshots Quick Button */}
                  <button
                    type="button"
                    onClick={() => setActiveTab('screenshots')}
                    className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-bold transition-all duration-200 cursor-pointer active:scale-95 shadow-sm ${
                      activeTab === 'screenshots'
                        ? 'bg-sky-500 text-on-accent shadow-sky-500/30'
                        : 'bg-sky-600/20 hover:bg-sky-600/40 text-sky-200 border border-sky-500/30'
                    }`}
                    title="Configure screenshots & view capture gallery"
                  >
                    <CameraIcon className="h-3.5 w-3.5 shrink-0" />
                    <span>Screenshots</span>
                    {shotEnabled && (
                      <span className="h-2 w-2 rounded-full bg-sky-400 animate-pulse" />
                    )}
                  </button>

                  {/* HR Shift & Remote Button */}
                  <button
                    type="button"
                    onClick={() => setActiveTab('schedule')}
                    className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-bold transition-all duration-200 cursor-pointer active:scale-95 shadow-sm ${
                      activeTab === 'schedule'
                        ? 'bg-amber-500 text-slate-950 font-black shadow-amber-500/30'
                        : 'bg-amber-500/20 hover:bg-amber-500/40 text-amber-200 border border-amber-500/30'
                    }`}
                    title="Configure shift timings & remote work mode (HR Only)"
                  >
                    <CalendarIcon className="h-3.5 w-3.5 shrink-0" />
                    <span>Shift & Remote</span>
                    {selectedWorkMode === 'REMOTE' && (
                      <span className="h-2 w-2 rounded-full bg-emerald-400 animate-pulse" />
                    )}
                  </button>
                </div>

                {/* Contextual Badges (Late / Break / Remote) */}
                <div className="flex items-center gap-2 flex-wrap">
                  {selectedWorkMode === 'REMOTE' && (
                    <span className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-bold bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 shadow-[0_0_10px_rgba(16,185,129,0.2)] whitespace-nowrap">
                      <LaptopIcon className="h-3.5 w-3.5 shrink-0" /> Remote (WFH)
                    </span>
                  )}

                  {isLate && (
                    <span className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-bold bg-rose-500/15 text-rose-400 border border-rose-500/30 shadow-[0_0_10px_rgba(244,63,94,0.2)] whitespace-nowrap">
                      <AlertTriangleIcon className="h-3.5 w-3.5 shrink-0" /> Late (+{employee.lateMinutes}m)
                    </span>
                  )}

                  {employee.onBreak && (
                    <span className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-bold bg-amber-500/15 text-amber-300 border border-amber-500/30 shadow-[0_0_10px_rgba(245,158,11,0.2)] whitespace-nowrap">
                      <CoffeeIcon className="h-3.5 w-3.5 shrink-0" /> On Break ({employee.activeBreakMinutes ?? 0}m)
                    </span>
                  )}
                </div>
              </div>

              {resumeOpen && canHrResume && (
                <div className="mt-4 rounded-xl bg-emerald-500/10 border border-emerald-500/25 px-3.5 py-3 text-xs text-emerald-100 space-y-2.5">
                  <div>
                    <strong className="font-semibold">Resume {employee.employeeName}&apos;s shift?</strong>{' '}
                    The clock-out at {day?.checkedOutTime || 'today'} is cancelled (kept in the audit log) and today counts again from now.
                  </div>
                  <label className="flex items-start gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      className="mt-0.5"
                      checked={resumeCredit}
                      onChange={(e) => setResumeCredit(e.target.checked)}
                    />
                    <span>
                      They were working the whole time: count the time since {day?.checkedOutTime || 'the clock-out'} as present
                      (entered by HR). Untick if they really were away.
                    </span>
                  </label>
                  <input
                    type="text"
                    value={resumeReason}
                    onChange={(e) => setResumeReason(e.target.value)}
                    placeholder="Reason (optional), e.g. End shift pressed by mistake"
                    className="w-full rounded-lg bg-black/20 border border-white/10 px-2.5 py-1.5 text-xs text-white placeholder:text-white/40"
                  />
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={resuming}
                      onClick={handleResumeShift}
                      className="rounded-lg bg-emerald-500 hover:bg-emerald-400 disabled:opacity-60 px-3 py-1.5 text-xs font-bold text-slate-950 cursor-pointer"
                    >
                      {resuming ? 'Resuming…' : 'Resume shift'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setResumeOpen(false)}
                      className="rounded-lg px-3 py-1.5 text-xs font-semibold text-emerald-200 hover:bg-white/5 cursor-pointer"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              )}
              {resumeMsg && (
                <div className={`mt-3 rounded-xl px-3.5 py-2 text-xs border ${resumeMsg.ok ? 'bg-emerald-500/10 border-emerald-500/25 text-emerald-200' : 'bg-rose-500/10 border-rose-500/25 text-rose-300'}`}>
                  {resumeMsg.text}
                </div>
              )}

              {/* Policy Warning Callout if Late */}
              {isLate && (
                <div className="mt-4 flex items-center justify-between rounded-xl bg-rose-500/10 border border-rose-500/25 px-3.5 py-2 text-xs text-rose-300">
                  <div className="flex items-center gap-2">
                    <AlertTriangleIcon className="h-4 w-4 shrink-0" />
                    <div>
                      <strong className="font-semibold">Late Arrival Policy Exception:</strong> Arrived at{' '}
                      <span className="font-mono text-white">{employee.firstCheckIn}</span> (Official window opens 11:00 AM).
                    </div>
                  </div>
                  <span className="font-mono font-bold text-rose-400 shrink-0">
                    +{employee.lateMinutes}m deficit
                  </span>
                </div>
              )}

              {/* Shift Target Progress Bar */}
              <div className="mt-4 pt-4 border-t border-white/8">
                <div className="flex items-center justify-between text-xs mb-1.5">
                  <span className="font-semibold text-slate-300 flex items-center gap-1.5">
                    <TimerIcon className="h-3.5 w-3.5 shrink-0" /> Daily Shift Target ({Math.floor(targetMinutes / 60)}h {targetMinutes % 60}m / day)
                  </span>
                  <span className="font-mono font-bold text-emerald-400">
                    {day ? day.workedFormatted : employee.timeWorkedFormatted}{' '}
                    <span className="text-slate-400 font-normal">({shiftProgressPercent}%)</span>
                  </span>
                </div>
                <div className="h-2.5 w-full rounded-full bg-slate-800/80 overflow-hidden border border-white/5 p-0.5">
                  <div
                    className={`h-full rounded-full transition-all duration-500 ${
                      shiftProgressPercent >= 100
                        ? 'bg-gradient-to-r from-emerald-500 to-teal-400'
                        : 'bg-gradient-to-r from-indigo-500 to-emerald-400'
                    }`}
                    style={{ width: `${Math.max(4, shiftProgressPercent)}%` }}
                  />
                </div>
                <div className="flex items-center justify-between text-[11px] text-slate-400 mt-1.5">
                  <span>
                    Worked {day ? day.workedFormatted : employee.timeWorkedFormatted}
                    {day ? ` + break ${Math.min(day.breakMinutes, permittedBreak)}m` : ''} of {Math.floor(targetMinutes / 60)}h {targetMinutes % 60}m
                    {day && day.idleMinutes > 0 ? ` · ${day.idleMinutes}m idle not counted` : ''}
                    {day && day.overtimeMinutes > 0 ? ` · ${day.overtimeMinutes}m after shift` : ''}
                  </span>
                  <span>
                    {remainingMinutes > 0 ? (
                      <span className="text-amber-400 font-medium"><HourglassIcon className="inline-block h-3.5 w-3.5" /> {remainingFormatted} remaining</span>
                    ) : (
                      <span className="text-emerald-400 font-bold"><CheckCircleIcon className="inline-block h-3.5 w-3.5" /> Target Achieved</span>
                    )}
                  </span>
                </div>
              </div>
            </div>

            {/* Quick Metrics Grid */}
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div className="glass-panel rounded-xl p-3 text-center">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 block mb-1">
                  First In
                </span>
                <span className={`text-sm font-extrabold tnum ${isLate ? 'text-rose-400 font-bold' : 'text-white'}`}>
                  {day?.checkIn || employee.firstCheckIn || '—'}
                </span>
                <span className="text-[10px] text-slate-400 block mt-0.5">Office Arrival</span>
              </div>

              <div className="glass-panel rounded-xl p-3 text-center">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 block mb-1">
                  {day?.checkedOut ? 'Clocked Out' : 'Last Active'}
                </span>
                <span className="text-sm font-extrabold text-white tnum">
                  {day?.lastSeen || employee.lastActiveTime || '—'}
                </span>
                <span className="text-[10px] text-slate-400 block mt-0.5">
                  {day ? `Idle ${day.idleMinutes}m (not counted)` : 'Network Ping'}
                </span>
              </div>

              <div
                onClick={() => {
                  setManualModalMode('BREAK');
                  setManualModalDate(employee.date);
                  setManualModalCallback(null);
                  setIsManualTimeModalOpen(true);
                }}
                title="Click to edit, reduce, or clear break time"
                className="glass-panel rounded-xl p-3 text-center cursor-pointer hover:border-amber-400/40 transition group"
              >
                <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 block mb-1">
                  Break Taken <span className="text-amber-400 opacity-80 group-hover:underline">· Edit</span>
                </span>
                <span className="text-sm font-extrabold text-amber-300 tnum">
                  {`${day ? day.breakMinutes : (employee.breakMinutes ?? 0)}m`}
                </span>
                <span className="text-[10px] text-slate-400 block mt-0.5">of {permittedBreak}m permitted</span>
              </div>

              <div className="glass-panel rounded-xl p-3 text-center">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 block mb-1">
                  Daily Deficit
                </span>
                <span className={`text-sm font-extrabold tnum ${((employee.dailyDeficitMinutes ?? 0) > 0 || isLate) ? 'text-rose-400' : 'text-slate-400'}`}>
                  {employee.dailyDeficitMinutes ? `${employee.dailyDeficitMinutes}m` : (isLate ? `+${employee.lateMinutes}m` : '0m')}
                </span>
                <span className="text-[10px] text-slate-400 block mt-0.5">Accumulated</span>
              </div>
            </div>

            {/* Navigation Tabs within Drawer */}
            <div className="flex border-b border-white/10 gap-2 overflow-x-auto pb-0.5">
              <button
                type="button"
                onClick={() => setActiveTab('sessions')}
                className={`pb-2.5 px-3 text-xs font-bold border-b-2 transition-all cursor-pointer whitespace-nowrap ${
                  activeTab === 'sessions'
                    ? 'border-indigo-500 text-white'
                    : 'border-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                <ClockIcon className="inline-block h-3.5 w-3.5" /> Work Sessions ({employee.sessions?.length || 0})
              </button>

              <button
                type="button"
                onClick={() => setActiveTab('history')}
                className={`pb-2.5 px-3 text-xs font-bold border-b-2 transition-all cursor-pointer flex items-center gap-1.5 whitespace-nowrap ${
                  activeTab === 'history'
                    ? 'border-indigo-500 text-white'
                    : 'border-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                <HistoryIcon className="h-3.5 w-3.5 shrink-0" /> History
              </button>

              <button
                type="button"
                onClick={() => setActiveTab('workstation')}
                className={`pb-2.5 px-3 text-xs font-bold border-b-2 transition-all cursor-pointer flex items-center gap-1.5 whitespace-nowrap ${
                  activeTab === 'workstation'
                    ? 'border-indigo-500 text-white'
                    : 'border-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                <LaptopIcon className="h-3.5 w-3.5 shrink-0" /> Workstation Telemetry
                {workstation && <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />}
              </button>

              <button
                type="button"
                onClick={() => setActiveTab('apps')}
                className={`pb-2.5 px-3 text-xs font-bold border-b-2 transition-all cursor-pointer flex items-center gap-1.5 whitespace-nowrap ${
                  activeTab === 'apps'
                    ? 'border-indigo-500 text-white'
                    : 'border-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                <ChartBarIcon className="h-3.5 w-3.5 shrink-0" /> App & Web Activity ({apps.length})
              </button>

              <button
                type="button"
                onClick={() => setActiveTab('policy')}
                className={`pb-2.5 px-3 text-xs font-bold border-b-2 transition-all cursor-pointer whitespace-nowrap ${
                  activeTab === 'policy'
                    ? 'border-indigo-500 text-white'
                    : 'border-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                <ScaleIcon className="inline-block h-3.5 w-3.5" /> Policy & Deficit
              </button>

              <button
                type="button"
                onClick={() => setActiveTab('screenshots')}
                className={`pb-2.5 px-3 text-xs font-bold border-b-2 transition-all cursor-pointer flex items-center gap-1.5 whitespace-nowrap ${
                  activeTab === 'screenshots'
                    ? 'border-sky-400 text-white'
                    : 'border-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                <CameraIcon className="h-3.5 w-3.5 shrink-0" /> Screenshots
                {shotEnabled ? (
                  <span className="rounded-full bg-sky-500/20 px-1.5 py-0.2 text-[9px] font-bold text-sky-300 border border-sky-500/30">
                    Active ({shotsData?.screenshots?.length || 0})
                  </span>
                ) : (
                  <span className="text-slate-500 text-[10px]">Off</span>
                )}
              </button>

              <button
                type="button"
                onClick={() => setActiveTab('schedule')}
                className={`pb-2.5 px-3 text-xs font-bold border-b-2 transition-all cursor-pointer flex items-center gap-1.5 whitespace-nowrap ${
                  activeTab === 'schedule'
                    ? 'border-amber-400 text-white'
                    : 'border-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                <CalendarIcon className="h-3.5 w-3.5 shrink-0" /> Shift & Remote
                {selectedWorkMode === 'REMOTE' ? (
                  <span className="rounded-full bg-emerald-500/20 px-1.5 py-0.2 text-[9px] font-bold text-emerald-300 border border-emerald-500/30">
                    Remote
                  </span>
                ) : (
                  <span className="text-slate-500 text-[10px]">
                    {employeeProfile?.schedule?.startTime || '11:00'}–{employeeProfile?.schedule?.endTime || '19:00'}
                  </span>
                )}
              </button>
            </div>

            {/* Tab 1: Work Sessions Timeline */}
            {activeTab === 'sessions' && (
              <div className="space-y-4">
                <div className="flex items-center justify-between text-xs text-slate-400">
                  <span>Recorded Presence Intervals Today ({employee.date})</span>
                  <span className="text-emerald-400 font-semibold">{employee.timeWorkedFormatted} total</span>
                </div>

                {(!employee.sessions || employee.sessions.length === 0) ? (
                  <div className="glass-panel rounded-2xl p-8 text-center text-slate-400 text-xs">
                    <p>No active presence sessions recorded for today yet.</p>
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {employee.sessions.map((sess, idx) => (
                      <div
                        key={`${sess.from}-${idx}`}
                        className="glass-panel rounded-xl p-3.5 flex items-center justify-between text-xs border border-white/5 hover:border-white/15 transition"
                      >
                        <div className="flex items-center gap-3">
                          <div className={`h-8 w-8 rounded-lg flex items-center justify-center font-bold text-xs ${
                            sess.open ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/30' : 'bg-slate-800 text-slate-300'
                          }`}>
                            #{idx + 1}
                          </div>
                          <div>
                            <div className="font-semibold text-white flex items-center gap-2">
                              <span className="font-mono">{sess.from}</span>
                              <span className="text-slate-400">→</span>
                              <span className="font-mono">{sess.to}</span>
                              {sess.open && (
                                <span className="rounded-full bg-emerald-500/20 px-2 py-0.5 text-[10px] font-bold text-emerald-400 border border-emerald-500/30 animate-pulse">
                                  Live Now
                                </span>
                              )}
                            </div>
                            <span className="text-[11px] text-slate-400">Continuous in-office presence</span>
                          </div>
                        </div>

                        <div className="text-right">
                          <span className="font-extrabold text-emerald-400 font-mono text-sm block">
                            {sess.duration}
                          </span>
                          <span className="text-[10px] text-slate-400">Session length</span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Tab 2: Workstation & Hardware */}
            {activeTab === 'workstation' && (
              <div className="space-y-4">
                {loadingTelemetry ? (
                  <div className="glass-panel rounded-2xl p-8 text-center">
                    <div className="h-6 w-6 animate-spin rounded-full border-2 border-indigo-500 border-t-transparent mx-auto mb-2" />
                    <span className="text-xs text-slate-400">Loading workstation telemetry…</span>
                  </div>
                ) : workstation ? (
                  <div className="space-y-4">
                    <div className="glass-panel rounded-2xl p-4.5 border border-white/10 space-y-4">
                      <div className="flex items-center justify-between pb-3 border-b border-white/8 flex-wrap gap-2">
                        <div>
                          <div className="flex items-center gap-2">
                            <h4 className="text-sm font-bold text-white">{workstation.model || 'Workstation Agent'}</h4>
                            <span className="rounded bg-slate-800 px-2 py-0.5 text-[10px] font-mono text-slate-300">
                              {workstation.platform || 'Desktop'}
                            </span>
                          </div>
                          <p className="text-xs text-slate-400 mt-0.5">{workstation.label || 'Assigned Work Laptop'}</p>
                        </div>
                        <div className="flex items-center gap-2">
                          <Badge
                            tone={
                              workstation.status === 'ACTIVE'
                                ? 'ok'
                                : workstation.status === 'ON_BREAK'
                                ? 'warn'
                                : workstation.status === 'AGENT_STOPPED'
                                ? 'danger'
                                : 'muted'
                            }
                            dot
                            size="md"
                          >
                            {workstation.status === 'AGENT_STOPPED' ? 'Agent stopped by user' : workstation.status}
                          </Badge>

                          {workstation.deviceId && !isLiveScreenDisabled && (
                            <button
                              type="button"
                              onClick={handleOpenLiveScreen}
                              className="inline-flex items-center gap-1.5 rounded-lg bg-rose-500/20 hover:bg-rose-500/30 text-rose-300 border border-rose-500/30 px-2.5 py-1 text-xs font-semibold transition cursor-pointer"
                            >
                              <span className="h-2 w-2 rounded-full bg-rose-500 animate-pulse" />
                              <span>View Live Screen</span>
                            </button>
                          )}
                        </div>
                      </div>

                      <div className="grid grid-cols-2 gap-3 text-xs">
                        <div className="bg-slate-900/60 p-3 rounded-xl border border-white/5">
                          <span className="text-[11px] text-slate-400 block mb-1">Active Typing / Mouse Time</span>
                          <span className="text-base font-extrabold text-emerald-400 font-mono">
                            {workstation.activeMinutes}m
                          </span>
                          {(workstation.unverifiedMinutes || 0) > 0 ? (
                            <span className="text-[10px] text-amber-300 block mt-1 bg-amber-500/10 px-1.5 py-0.5 rounded border border-amber-500/20 font-medium">
                              Verified Office: {workstation.verifiedActiveMinutes || 0}m • Remote/Hotspot: {workstation.unverifiedMinutes}m
                            </span>
                          ) : (
                            <span className="text-[10px] text-slate-400 block mt-0.5">
                              {Math.round(((workstation.activeMinutes || 0) / Math.max(1, (workstation.activeMinutes || 0) + (workstation.idleMinutes || 0))) * 100)}% efficiency (Verified Office)
                            </span>
                          )}
                        </div>

                        <div className="bg-slate-900/60 p-3 rounded-xl border border-white/5">
                          <span className="text-[11px] text-slate-400 block mb-1">Idle / Lock Time</span>
                          <span className="text-base font-extrabold text-amber-300 font-mono">
                            {workstation.idleMinutes}m
                          </span>
                          <span className="text-[10px] text-slate-400 block mt-0.5">Lock state: {workstation.lockState || 'UNLOCKED'}</span>
                        </div>

                        <div className="bg-slate-900/60 p-3 rounded-xl border border-white/5">
                          <span className="text-[11px] text-slate-400 block mb-1">Connected Network</span>
                          <span className="text-xs font-semibold text-white block truncate">
                            {workstation.connectedBssid ? `Office AP (${workstation.connectedBssid})` : 'Office Subnet Verified'}
                          </span>
                          <span className="text-[10px] text-emerald-400 block mt-0.5">In-Office Hardware</span>
                        </div>

                        <div className="bg-slate-900/60 p-3 rounded-xl border border-white/5">
                          <span className="text-[11px] text-slate-400 block mb-1">Last Heartbeat</span>
                          <span className="text-xs font-mono font-semibold text-white block">
                            {workstation.lastHeartbeat || '—'}
                          </span>
                          <span className="text-[10px] text-slate-400 block mt-0.5">Real-time sync</span>
                        </div>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="glass-panel rounded-2xl p-8 text-center text-slate-400 text-xs space-y-3">
                    <p className="text-slate-300 font-medium">No Desktop Workstation Paired</p>
                    <p className="text-[11px] text-slate-400 max-w-sm mx-auto">
                      This staff member is currently checking in via the mobile app. You can pair their work laptop to monitor software usage and idle time.
                    </p>
                    {onOpenPairing && (
                      <Button
                        size="sm"
                        variant="accent"
                        onClick={() => onOpenPairing({ id: employee.employeeId, name: employee.employeeName })}
                      >
                        Generate Workstation Pairing Code
                      </Button>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Tab 3: Application & Browsing Activity */}
            {activeTab === 'apps' && (
              <div className="space-y-5">
                <div className="rounded-xl bg-indigo-500/10 border border-indigo-500/20 p-3 text-[11px] text-indigo-300 flex items-start gap-2">
                  <LockIcon className="h-4 w-4 shrink-0" />
                  <div>
                    <strong>Domain & Software Telemetry:</strong> Active window titles and browser URLs are inspected natively during office hours. Telemetry pauses automatically during official breaks.
                  </div>
                </div>

                {loadingTelemetry ? (
                  <div className="glass-panel rounded-2xl p-8 text-center">
                    <div className="h-6 w-6 animate-spin rounded-full border-2 border-indigo-500 border-t-transparent mx-auto mb-2" />
                    <span className="text-xs text-slate-400">Loading application & browsing telemetry…</span>
                  </div>
                ) : apps.length === 0 ? (
                  <div className="glass-panel rounded-2xl p-8 text-center text-slate-400 text-xs">
                    <p>No software or browsing activity logged for today yet.</p>
                  </div>
                ) : (
                  <div className="space-y-6">
                    {/* Section 1: Websites & Web Services */}
                    <div className="space-y-3">
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <GlobeIcon className="h-4 w-4 shrink-0" />
                          <h4 className="text-xs font-bold uppercase tracking-wider text-slate-300">
                            Websites Visited Today ({websiteItems.length})
                          </h4>
                        </div>
                        <span className="text-[11px] font-mono text-cyan-400 font-semibold">
                          {formatSeconds(totalWebSeconds)} active browsing
                        </span>
                      </div>

                      {websiteItems.length === 0 ? (
                        <div className="glass-panel rounded-xl p-4 text-center text-slate-500 text-xs">
                          No direct website domains recorded yet.
                        </div>
                      ) : (
                        <div className="space-y-2">
                          {websiteItems.map((app) => {
                            const cat = getAppCategory(app.appName, app.category);
                            const appMins = app.activeMinutes || Math.round((app.activeSeconds || 0) / 60);
                            const webShare = totalWebSeconds > 0 ? Math.min(100, Math.round(((app.activeSeconds || 0) / totalWebSeconds) * 100)) : 0;

                            return (
                              <div
                                key={app.id || app.appName}
                                className="glass-panel rounded-xl p-3 flex items-center justify-between text-xs border border-white/5 hover:border-cyan-500/30 transition"
                              >
                                <div className="flex items-center gap-3 min-w-0">
                                  <span className="text-lg shrink-0">{cat.icon}</span>
                                  <div className="min-w-0">
                                    <div className="font-bold text-white font-mono truncate text-xs">
                                      {app.appName}
                                    </div>
                                    <span className={`inline-block px-1.5 py-0.2 rounded text-[10px] font-semibold border ${cat.badgeClass}`}>
                                      {cat.label}
                                    </span>
                                  </div>
                                </div>

                                <div className="text-right shrink-0">
                                  <div className="flex items-center gap-2 justify-end">
                                    <span className="font-extrabold text-cyan-300 font-mono text-sm">
                                      {appMins}m
                                    </span>
                                    <span className="text-[10px] text-slate-500 font-mono">
                                      ({webShare}%)
                                    </span>
                                  </div>
                                  <span className="text-[10px] text-slate-400">
                                    {app.activeSeconds ? `${formatSeconds(app.activeSeconds)} active` : 'tracked'}
                                  </span>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>

                    {/* Section 2: Desktop Software */}
                    <div className="space-y-3">
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <LaptopIcon className="h-4 w-4 shrink-0" />
                          <h4 className="text-xs font-bold uppercase tracking-wider text-slate-300">
                            Desktop Software Used Today ({desktopItems.length})
                          </h4>
                        </div>
                        <span className="text-[11px] font-mono text-emerald-400 font-semibold">
                          {formatSeconds(totalDesktopSeconds)} desktop runtime
                        </span>
                      </div>

                      {desktopItems.length === 0 ? (
                        <div className="glass-panel rounded-xl p-4 text-center text-slate-500 text-xs">
                          No desktop application sessions logged yet.
                        </div>
                      ) : (
                        <div className="space-y-2">
                          {desktopItems.map((app) => {
                            const cat = getAppCategory(app.appName, app.category);
                            const appMins = app.activeMinutes || Math.round((app.activeSeconds || 0) / 60);

                            return (
                              <div
                                key={app.id || app.appName}
                                className="glass-panel rounded-xl p-3 flex items-center justify-between text-xs border border-white/5 hover:border-white/12 transition"
                              >
                                <div className="flex items-center gap-3 min-w-0">
                                  <span className="text-lg shrink-0">{cat.icon}</span>
                                  <div className="min-w-0">
                                    <div className="font-bold text-white truncate">{app.appName}</div>
                                    <span className={`inline-block px-1.5 py-0.2 rounded text-[10px] font-semibold border ${cat.badgeClass}`}>
                                      {cat.label}
                                    </span>
                                  </div>
                                </div>

                                <div className="text-right shrink-0">
                                  <span className="font-extrabold text-white font-mono text-sm block">
                                    {appMins}m
                                  </span>
                                  <span className="text-[10px] text-slate-400">
                                    {app.activeSeconds ? `${formatSeconds(app.activeSeconds)} active` : 'tracked'}
                                  </span>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Attendance History: any past day back to the employment start */}
            {activeTab === 'history' && (
              <EmployeeHistory
                employeeId={employee.employeeId}
                employeeName={employee.employeeName}
                today={historyToday}
                store={historyStore}
                view={historyView}
                onViewChange={setHistoryView}
                onViewScreenshots={(dateKey) => {
                  setSelectedShotDate(dateKey);
                  setActiveTab('screenshots');
                }}
                onEditBreak={(dateKey, reloadHistory) => {
                  setManualModalMode('BREAK');
                  setManualModalDate(dateKey);
                  setManualModalCallback(() => reloadHistory);
                  setIsManualTimeModalOpen(true);
                }}
              />
            )}

            {/* Tab 4: Policy & Deficit Breakdown */}
            {activeTab === 'policy' && (
              <div className="space-y-4">
                <div className="glass-panel rounded-2xl p-4.5 border border-white/10 space-y-3 text-xs">
                  <h4 className="font-bold text-white text-sm">Policy & Deficit Rules</h4>
                  <div className="space-y-2 text-slate-300 text-xs">
                    <div className="flex items-center justify-between py-1.5 border-b border-white/5">
                      <span className="text-slate-400">Shift</span>
                      <span className="font-semibold text-white">
                        {day?.shiftStart || employeeProfile?.schedule?.startTime || '—'} – {day?.shiftEnd || employeeProfile?.schedule?.endTime || '—'}
                      </span>
                    </div>
                    <div className="flex items-center justify-between py-1.5 border-b border-white/5">
                      <span className="text-slate-400">Daily Target (break included)</span>
                      <span className="font-semibold text-white">{Math.floor(targetMinutes / 60)}h {targetMinutes % 60}m</span>
                    </div>
                    <div className="flex items-center justify-between py-1.5 border-b border-white/5">
                      <span className="text-slate-400">Break Counted Towards Target</span>
                      <span className="font-semibold text-amber-300">up to {permittedBreak} minutes</span>
                    </div>
                    <div className="flex items-center justify-between py-1.5 border-b border-white/5">
                      <span className="text-slate-400">Not Counted As Worked</span>
                      <span className="font-semibold text-white">Break · laptop idle 5+ min · before shift start · after shift end</span>
                    </div>
                  </div>
                </div>

                <div className="glass-panel rounded-2xl p-4.5 border border-white/10 space-y-3 text-xs">
                  <h4 className="font-bold text-white text-sm">Today&apos;s Policy Flags & Deficit Breakdown</h4>
                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between bg-slate-900/60 p-2.5 rounded-xl border border-white/5">
                      <div>
                        <span className="font-semibold text-white block">Late Arrival Time</span>
                        <span className="text-[10px] text-slate-400">Arrival after the grace window</span>
                      </div>
                      <span className={`font-mono font-bold ${isLate ? 'text-rose-400 text-sm' : 'text-slate-400'}`}>
                        {isLate ? `+${employee.lateMinutes}m` : '0m'}
                      </span>
                    </div>

                    <div className="flex items-center justify-between bg-slate-900/60 p-2.5 rounded-xl border border-white/5">
                      <div>
                        <span className="font-semibold text-white block">Excess Break Time</span>
                        <span className="text-[10px] text-slate-400">Break duration exceeding 30 minutes</span>
                      </div>
                      <span className={`font-mono font-bold ${(employee.excessBreakMinutes ?? 0) > 0 ? 'text-rose-400 text-sm' : 'text-slate-400'}`}>
                        {(employee.excessBreakMinutes ?? 0) > 0 ? `+${employee.excessBreakMinutes}m` : '0m'}
                      </span>
                    </div>

                    <div className="flex items-center justify-between bg-slate-900/60 p-2.5 rounded-xl border border-white/5">
                      <div>
                        <span className="font-semibold text-white block">Approved HR Adjustments</span>
                        <span className="text-[10px] text-slate-400">Disputes approved by management</span>
                      </div>
                      <span className="font-mono font-bold text-emerald-400">
                        {employee.adjustmentMinutes ? `-${employee.adjustmentMinutes}m` : '0m'}
                      </span>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* Tab 5: Screenshots & Surveillance Gallery */}
            {activeTab === 'screenshots' && (
              <div className="space-y-6">
                {/* 1. Surveillance Settings & Policy Card */}
                <div className="glass-panel rounded-2xl p-4.5 border border-white/10 space-y-4">
                  <div className="flex items-center justify-between pb-3 border-b border-white/8 flex-wrap gap-2">
                    <div>
                      <h4 className="text-sm font-bold text-white flex items-center gap-2">
                        <CameraIcon className="h-4 w-4 shrink-0" /> Screen Surveillance Policy
                      </h4>
                      <p className="text-xs text-slate-400">
                        Periodic background screen capture configured for {employee.employeeName}.
                      </p>
                    </div>

                    <label className="relative inline-flex items-center cursor-pointer">
                      <input
                        type="checkbox"
                        checked={shotEnabled}
                        onChange={(e) => setShotEnabled(e.target.checked)}
                        className="sr-only peer"
                      />
                      <div className="w-11 h-6 bg-slate-800 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-sky-500 shadow-inner" />
                      <span className="ml-2 text-xs font-bold text-slate-300">
                        {shotEnabled ? (
                          <span className="text-sky-400 font-bold">Enabled</span>
                        ) : (
                          <span className="text-slate-500">Disabled</span>
                        )}
                      </span>
                    </label>
                  </div>

                  {shotConfigSuccess && (
                    <div className="p-3 bg-emerald-500/10 border border-emerald-500/30 rounded-xl text-emerald-300 text-xs font-semibold animate-fade-in flex items-center gap-2">
                      <CheckCircleIcon className="h-4 w-4 shrink-0" /> {shotConfigSuccess}
                    </div>
                  )}

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div>
                      <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                        Capture Interval
                      </label>
                      <select
                        value={shotInterval}
                        onChange={(e) => setShotInterval(Number(e.target.value))}
                        disabled={!shotEnabled}
                        className="w-full bg-slate-950 border border-slate-700 rounded-xl p-2.5 text-xs text-white focus:outline-none focus:border-sky-500 disabled:opacity-50 cursor-pointer"
                      >
                        <option value="1">Every 1 Minute (High Frequency)</option>
                        <option value="2">Every 2 Minutes</option>
                        <option value="3">Every 3 Minutes</option>
                        <option value="5">Every 5 Minutes (Standard Recommended)</option>
                        <option value="10">Every 10 Minutes</option>
                        <option value="15">Every 15 Minutes</option>
                        <option value="30">Every 30 Minutes</option>
                        <option value="60">Every 1 Hour (Light Storage Footprint)</option>
                      </select>
                      <p className="text-[10px] text-slate-500 mt-1">
                        How frequently the agent captures the workstation screen.
                      </p>
                    </div>

                    <div>
                      <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                        Operating Mode
                      </label>
                      <div className="space-y-1.5">
                        <label className={`flex items-start gap-2.5 p-2 rounded-xl border cursor-pointer transition text-xs ${
                          shotMode === 'ACTIVE_ONLY'
                            ? 'bg-sky-500/10 border-sky-500/40 text-white'
                            : 'bg-slate-950/60 border-slate-800 text-slate-400 hover:border-slate-700'
                        }`}>
                          <input
                            type="radio"
                            name="drawerShotMode"
                            checked={shotMode === 'ACTIVE_ONLY'}
                            onChange={() => setShotMode('ACTIVE_ONLY')}
                            disabled={!shotEnabled}
                            className="mt-0.5 text-sky-500 focus:ring-0"
                          />
                          <div>
                            <span className="font-bold block text-white text-xs">Active Work Only (Recommended)</span>
                            <span className="text-[10px] text-slate-400">Pauses on breaks, idle lock, and outside office hours</span>
                          </div>
                        </label>

                        <label className={`flex items-start gap-2.5 p-2 rounded-xl border cursor-pointer transition text-xs ${
                          shotMode === 'CONTINUOUS'
                            ? 'bg-sky-500/10 border-sky-500/40 text-white'
                            : 'bg-slate-950/60 border-slate-800 text-slate-400 hover:border-slate-700'
                        }`}>
                          <input
                            type="radio"
                            name="drawerShotMode"
                            checked={shotMode === 'CONTINUOUS'}
                            onChange={() => setShotMode('CONTINUOUS')}
                            disabled={!shotEnabled}
                            className="mt-0.5 text-sky-500 focus:ring-0"
                          />
                          <div>
                            <span className="font-bold block text-white text-xs">Continuous During Shift</span>
                            <span className="text-[10px] text-slate-400">Captures on fixed interval throughout shift</span>
                          </div>
                        </label>
                      </div>
                    </div>
                  </div>

                  <div className="flex justify-end pt-2 border-t border-white/5">
                    <button
                      type="button"
                      disabled={savingShotConfig}
                      onClick={handleSaveScreenshotConfig}
                      className="px-4 py-2 rounded-xl bg-gradient-to-r from-sky-500 to-indigo-600 hover:from-sky-400 hover:to-indigo-500 text-xs font-bold text-on-accent shadow-lg shadow-sky-950/40 border border-sky-400/30 transition-all cursor-pointer active:scale-95 disabled:opacity-50"
                    >
                      {savingShotConfig ? 'Saving Policy…' : 'Save Screenshot Settings'}
                    </button>
                  </div>
                </div>

                {/* 2. Gallery Header & Date Filter */}
                <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 bg-slate-900/60 p-3.5 rounded-2xl border border-white/5">
                  <div className="flex items-center gap-3 flex-wrap">
                    <label className="text-xs font-semibold text-slate-300 flex items-center gap-2">
                      <CalendarIcon className="h-3.5 w-3.5 shrink-0" />
                      <span>Date:</span>
                      <input
                        type="date"
                        value={selectedShotDate}
                        onChange={(e) => {
                          setSelectedShotDate(e.target.value);
                          if (employee?.employeeId) {
                            loadEmployeeScreenshots(employee.employeeId, e.target.value);
                          }
                        }}
                        className="bg-slate-950 border border-slate-700 rounded-xl px-2.5 py-1 text-xs text-white focus:outline-none focus:border-sky-500 cursor-pointer"
                      />
                    </label>

                    <button
                      type="button"
                      onClick={() => {
                        if (employee?.employeeId) {
                          loadEmployeeScreenshots(employee.employeeId, selectedShotDate);
                        }
                      }}
                      className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white transition cursor-pointer text-xs"
                      title="Refresh Gallery"
                    >
                      <RefreshIcon className="h-4 w-4" />
                    </button>

                    {shotsData && (
                      <span className="text-xs text-slate-400 font-mono">
                        {shotsData.screenshots?.length || 0} Captures ({formatBytes(
                          (shotsData.screenshots || []).reduce((acc, s) => acc + (s.fileSizeBytes || 0), 0)
                        )})
                      </span>
                    )}
                  </div>

                  {shotsData?.screenshots && shotsData.screenshots.length > 0 && (
                    <div className="flex items-center gap-2 w-full sm:w-auto justify-end">
                      <button
                        type="button"
                        onClick={handleSelectAllShots}
                        className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-[11px] font-semibold text-slate-300 hover:text-white transition cursor-pointer border border-white/5"
                      >
                        {selectedShotIds.size === shotsData.screenshots.length ? 'Deselect All' : 'Select All'}
                      </button>

                      {selectedShotIds.size > 0 && (
                        <button
                          type="button"
                          disabled={isDeletingShots}
                          onClick={handleDeleteSelectedShots}
                          className="px-2.5 py-1 rounded-lg bg-rose-500/20 hover:bg-rose-500/40 text-[11px] font-bold text-rose-300 border border-rose-500/30 transition cursor-pointer active:scale-95"
                        >
                          {isDeletingShots ? 'Deleting…' : `Delete (${selectedShotIds.size})`}
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {/* 3. Screenshots Grid */}
                {shotsLoading ? (
                  <div className="py-16 text-center space-y-3">
                    <div className="h-7 w-7 animate-spin rounded-full border-2 border-sky-400 border-t-transparent mx-auto" />
                    <p className="text-xs text-slate-400">Loading workstation captures from Supabase S3…</p>
                  </div>
                ) : shotsError ? (
                  <div className="p-4 bg-rose-950/40 border border-rose-800/60 rounded-xl text-rose-300 text-xs">
                    {shotsError}
                  </div>
                ) : !shotsData?.screenshots || shotsData.screenshots.length === 0 ? (
                  <div className="py-16 text-center space-y-2 border border-dashed border-white/10 rounded-2xl glass-panel">
                    <CameraIcon className="mx-auto h-8 w-8" />
                    <h4 className="text-sm font-bold text-white">No Screenshots for {selectedShotDate}</h4>
                    <p className="text-xs text-slate-400 max-w-sm mx-auto">
                      {shotEnabled
                        ? 'Captures will appear here automatically as the desktop agent uploads periodic frames.'
                        : 'Screen surveillance is currently turned OFF. Toggle it ON above to begin capturing.'}
                    </p>
                  </div>
                ) : (
                  <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
                    {shotsData.screenshots.map((shot, idx) => {
                      const isSelected = selectedShotIds.has(shot.id);
                      return (
                        <div
                          key={shot.id}
                          className={`group relative rounded-xl border overflow-hidden transition-all bg-slate-900/60 flex flex-col ${
                            isSelected
                              ? 'border-sky-400 ring-2 ring-sky-400/40'
                              : 'border-slate-800 hover:border-slate-700'
                          }`}
                        >
                          {/* Selection Checkbox */}
                          <div className="absolute top-2 left-2 z-10">
                            <input
                              type="checkbox"
                              checked={isSelected}
                              onChange={() => handleToggleSelectShot(shot.id)}
                              className="h-4 w-4 rounded border-slate-700 bg-slate-900/90 text-sky-500 focus:ring-0 cursor-pointer"
                            />
                          </div>

                          {/* Quick Delete Single Button */}
                          <div className="absolute top-2 right-2 z-10 opacity-0 group-hover:opacity-100 transition-opacity">
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleDeleteSingleShot(shot.id);
                              }}
                              className="p-1 rounded-md bg-black/75 hover:bg-rose-900/90 text-slate-400 hover:text-rose-200 text-xs transition cursor-pointer"
                              title="Delete from S3"
                            >
                              <TrashIcon className="h-4 w-4" />
                            </button>
                          </div>

                          {/* Thumbnail */}
                          <div
                            onClick={() => {
                              setLightboxShot(shot);
                              setLightboxIndex(idx);
                            }}
                            className="aspect-video w-full bg-black cursor-pointer relative overflow-hidden flex items-center justify-center"
                          >
                            <img
                              src={shot.imageUrl}
                              alt={`Capture at ${shot.displayTime}`}
                              loading="lazy"
                              className="object-cover w-full h-full group-hover:scale-105 transition-transform duration-300"
                            />
                            <div className="absolute inset-0 bg-black/0 group-hover:bg-black/20 transition-colors flex items-center justify-center opacity-0 group-hover:opacity-100">
                              <span className="p-1 rounded-lg bg-black/75 text-white text-[11px] font-semibold backdrop-blur-sm">
                                <ZoomInIcon className="inline-block h-3.5 w-3.5" /> Expand
                              </span>
                            </div>
                          </div>

                          {/* Meta footer */}
                          <div className="p-2 flex-1 flex flex-col justify-between text-[11px] bg-slate-950/80">
                            <div className="flex items-center justify-between font-mono font-bold text-white">
                              <span>{shot.displayTime}</span>
                              <span className="text-[10px] text-slate-400 font-normal">{formatBytes(shot.fileSizeBytes)}</span>
                            </div>
                            <div className="text-[10px] text-slate-400 truncate mt-1" title={shot.windowTitle || shot.activeApp}>
                              <span className="truncate block font-mono">{shot.activeApp || 'Active Screen'}</span>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* Tab 6: Shift & Remote Work Configuration (HR Only) */}
            {activeTab === 'schedule' && (
              <div className="space-y-6">
                {/* HR Control Notice */}
                <div className="glass-panel rounded-2xl p-5 border border-amber-500/30 bg-amber-500/5 relative overflow-hidden">
                  <div className="flex items-start gap-3">
                    <div className="p-2 rounded-xl bg-amber-500/20 text-amber-300 border border-amber-500/30 shrink-0">
                      <LockIcon className="h-5 w-5" />
                    </div>
                    <div className="flex-1 min-w-0">
                      <h4 className="text-sm font-bold text-white flex items-center gap-2">
                        HR Administration Only
                        <span className="rounded-full bg-amber-500/20 text-amber-300 px-2 py-0.5 text-[10px] font-mono border border-amber-500/40">
                          Restricted
                        </span>
                      </h4>
                      <p className="text-xs text-slate-300 mt-1 leading-relaxed">
                        Employees cannot modify their own work schedule or work location mode. Changes saved here immediately update this employee&apos;s attendance verification engine, mobile background tracking, and daily shift targets.
                      </p>
                    </div>
                  </div>
                </div>

                {shiftSuccessMsg && (
                  <div className="p-3.5 bg-emerald-500/10 border border-emerald-500/30 rounded-xl text-emerald-300 text-xs font-semibold animate-fade-in flex items-center gap-2">
                    <CheckCircleIcon className="h-4 w-4 shrink-0 text-emerald-400" /> {shiftSuccessMsg}
                  </div>
                )}

                {shiftErrorMsg && (
                  <div className="p-3.5 bg-rose-500/10 border border-rose-500/30 rounded-xl text-rose-300 text-xs font-semibold animate-fade-in flex items-center gap-2">
                    <AlertTriangleIcon className="h-4 w-4 shrink-0 text-rose-400" /> {shiftErrorMsg}
                  </div>
                )}

                {/* Configuration Form */}
                <div className="glass-panel rounded-2xl p-5 border border-white/10 space-y-5">
                  <h4 className="text-sm font-bold text-white flex items-center gap-2 border-b border-white/8 pb-3">
                    <CalendarIcon className="h-4 w-4 text-amber-400" /> Working Pattern & Location Mode
                  </h4>

                  {/* 1. Work Mode Selector */}
                  <div>
                    <label className="block text-xs font-bold text-slate-300 mb-2">
                      Work Mode (Location Verification Policy)
                    </label>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                      <button
                        type="button"
                        onClick={() => setSelectedWorkMode('IN_OFFICE')}
                        className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
                          selectedWorkMode === 'IN_OFFICE'
                            ? 'bg-indigo-600/20 border-indigo-500 text-white shadow-lg shadow-indigo-950/40'
                            : 'bg-slate-900/60 border-white/5 text-slate-400 hover:border-white/20'
                        }`}
                      >
                        <div className="flex items-center justify-between mb-1">
                          <span className="text-xs font-bold text-white">In Office</span>
                          {selectedWorkMode === 'IN_OFFICE' && <CheckCircleIcon className="h-3.5 w-3.5 text-indigo-400" />}
                        </div>
                        <p className="text-[11px] text-slate-400 leading-tight">
                          Tracked via physical office ESP32 sensors & office Wi-Fi allowlist.
                        </p>
                      </button>

                      <button
                        type="button"
                        onClick={() => setSelectedWorkMode('REMOTE')}
                        className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
                          selectedWorkMode === 'REMOTE'
                            ? 'bg-emerald-600/20 border-emerald-500 text-white shadow-lg shadow-emerald-950/40'
                            : 'bg-slate-900/60 border-white/5 text-slate-400 hover:border-white/20'
                        }`}
                      >
                        <div className="flex items-center justify-between mb-1">
                          <span className="text-xs font-bold text-white flex items-center gap-1">
                            Remote (WFH)
                          </span>
                          {selectedWorkMode === 'REMOTE' && <CheckCircleIcon className="h-3.5 w-3.5 text-emerald-400" />}
                        </div>
                        <p className="text-[11px] text-slate-400 leading-tight">
                          Works from home. Tracked via Workstation Desktop Agent (keyboard/mouse + app telemetry).
                        </p>
                      </button>

                      <button
                        type="button"
                        onClick={() => setSelectedWorkMode('HYBRID')}
                        className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
                          selectedWorkMode === 'HYBRID'
                            ? 'bg-purple-600/20 border-purple-500 text-white shadow-lg shadow-purple-950/40'
                            : 'bg-slate-900/60 border-white/5 text-slate-400 hover:border-white/20'
                        }`}
                      >
                        <div className="flex items-center justify-between mb-1">
                          <span className="text-xs font-bold text-white">Hybrid</span>
                          {selectedWorkMode === 'HYBRID' && <CheckCircleIcon className="h-3.5 w-3.5 text-purple-400" />}
                        </div>
                        <p className="text-[11px] text-slate-400 leading-tight">
                          Flexible work policy verified in-office or at home through either channel.
                        </p>
                      </button>
                    </div>
                  </div>

                  {/* 2. Shift Mode Switcher: Preset Template vs Custom / Manual Hours */}
                  <div>
                    <label className="block text-xs font-bold text-slate-300 mb-2">
                      Shift Schedule Configuration
                    </label>
                    <div className="flex gap-2 p-1 bg-slate-950/80 rounded-xl border border-white/10 mb-3">
                      <button
                        type="button"
                        onClick={() => setShiftSelectionMode('PRESET')}
                        className={`flex-1 py-2 px-3 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                          shiftSelectionMode === 'PRESET'
                            ? 'bg-amber-500 text-slate-950 shadow-md shadow-amber-500/20'
                            : 'text-slate-400 hover:text-white'
                        }`}
                      >
                        Preset Template
                      </button>
                      <button
                        type="button"
                        onClick={() => setShiftSelectionMode('CUSTOM')}
                        className={`flex-1 py-2 px-3 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                          shiftSelectionMode === 'CUSTOM'
                            ? 'bg-amber-500 text-slate-950 shadow-md shadow-amber-500/20'
                            : 'text-slate-400 hover:text-white'
                        }`}
                      >
                        Manual / Custom Shift & Breaks
                      </button>
                    </div>

                    {shiftSelectionMode === 'PRESET' ? (
                      <div className="space-y-3">
                        <div>
                          <label className="block text-xs font-semibold text-slate-400 mb-1.5">
                            Assigned Shift Template
                          </label>
                          <select
                            value={selectedShiftId}
                            onChange={(e) => setSelectedShiftId(e.target.value)}
                            className="w-full bg-slate-950 border border-slate-700 rounded-xl p-3 text-xs text-white focus:outline-none focus:border-amber-500 cursor-pointer font-medium"
                          >
                            {availableShifts.map((shift) => (
                              <option key={shift.id} value={shift.id}>
                                {shift.name} ({shift.startTime} – {shift.endTime}) {shift.isDefault ? '[Org Default]' : ''}
                              </option>
                            ))}
                          </select>
                          <p className="text-[11px] text-slate-400 mt-1">
                            Defines the daily required working hours, arrival grace period, and absence thresholds.
                          </p>
                        </div>

                        {/* Shift Details Card */}
                        {(() => {
                          const currentShift = availableShifts.find((s) => s.id === selectedShiftId) || availableShifts[0];
                          if (!currentShift) return null;
                          return (
                            <div className="p-4 rounded-xl bg-slate-900/70 border border-white/5 grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                              <div>
                                <span className="text-slate-400 block text-[10px] uppercase font-bold tracking-wider">Start Time</span>
                                <span className="font-mono font-bold text-white text-sm">{currentShift.startTime}</span>
                              </div>
                              <div>
                                <span className="text-slate-400 block text-[10px] uppercase font-bold tracking-wider">End Time</span>
                                <span className="font-mono font-bold text-white text-sm">{currentShift.endTime}</span>
                              </div>
                              <div>
                                <span className="text-slate-400 block text-[10px] uppercase font-bold tracking-wider">Permitted Break</span>
                                <span className="font-mono font-bold text-amber-300 text-sm">{currentShift.permittedBreakMinutes} mins</span>
                              </div>
                              <div>
                                <span className="text-slate-400 block text-[10px] uppercase font-bold tracking-wider">Daily Target</span>
                                <span className="font-mono font-bold text-emerald-400 text-sm">
                                  {Math.floor(currentShift.dayEquivalentMinutes / 60)}h {currentShift.dayEquivalentMinutes % 60}m
                                </span>
                              </div>
                            </div>
                          );
                        })()}
                      </div>
                    ) : (
                      /* Custom / Manual Shift Form */
                      <div className="p-4 rounded-xl bg-slate-900/80 border border-amber-500/30 space-y-4">
                        <div className="flex items-center justify-between pb-2 border-b border-white/5">
                          <span className="text-xs font-bold text-white flex items-center gap-1.5">
                            <ClockIcon className="h-4 w-4 text-amber-400" /> Custom Shift Hours & Break Policy
                          </span>
                          <span className="text-[10px] bg-amber-500/20 text-amber-300 px-2 py-0.5 rounded-full font-mono border border-amber-500/30">
                            Custom Policy
                          </span>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                          <div>
                            <label className="block text-slate-300 font-semibold mb-1">
                              Shift Start Time
                            </label>
                            <input
                              type="time"
                              value={customStartTime}
                              onChange={(e) => setCustomStartTime(e.target.value)}
                              className="w-full rounded-xl border border-white/15 bg-slate-950 px-3 py-2 text-xs font-mono font-bold text-white focus:border-amber-500 focus:outline-none"
                            />
                          </div>

                          <div>
                            <label className="block text-slate-300 font-semibold mb-1">
                              Shift End Time
                            </label>
                            <input
                              type="time"
                              value={customEndTime}
                              onChange={(e) => setCustomEndTime(e.target.value)}
                              className="w-full rounded-xl border border-white/15 bg-slate-950 px-3 py-2 text-xs font-mono font-bold text-white focus:border-amber-500 focus:outline-none"
                            />
                          </div>

                          <div>
                            <label className="block text-slate-300 font-semibold mb-1">
                              Permitted Break Allowance (Minutes)
                            </label>
                            <input
                              type="number"
                              min="0"
                              max="180"
                              value={customBreakMinutes}
                              onChange={(e) => setCustomBreakMinutes(Number(e.target.value))}
                              placeholder="e.g. 30, 45, 60"
                              className="w-full rounded-xl border border-white/15 bg-slate-950 px-3 py-2 text-xs font-mono font-bold text-amber-300 focus:border-amber-500 focus:outline-none"
                            />
                            <p className="text-[10px] text-slate-400 mt-1">
                              Allowance for tea/lunch. Excess break time is deducted from worked hours.
                            </p>
                          </div>

                          <div>
                            <label className="block text-slate-300 font-semibold mb-1">
                              Arrival Grace Window (Minutes)
                            </label>
                            <input
                              type="number"
                              min="0"
                              max="60"
                              value={customGraceMinutes}
                              onChange={(e) => setCustomGraceMinutes(Number(e.target.value))}
                              placeholder="e.g. 10"
                              className="w-full rounded-xl border border-white/15 bg-slate-950 px-3 py-2 text-xs font-mono font-bold text-white focus:border-amber-500 focus:outline-none"
                            />
                            <p className="text-[10px] text-slate-400 mt-1">
                              Buffer window before marking arrival as late.
                            </p>
                          </div>
                        </div>

                        {/* Working Days Selector */}
                        <div>
                          <label className="block text-slate-300 font-semibold mb-1 text-xs">
                            Scheduled Working Days
                          </label>
                          <div className="flex flex-wrap gap-1.5">
                            {[
                              { key: 'mon', label: 'Mon' },
                              { key: 'tue', label: 'Tue' },
                              { key: 'wed', label: 'Wed' },
                              { key: 'thu', label: 'Thu' },
                              { key: 'fri', label: 'Fri' },
                              { key: 'sat', label: 'Sat' },
                              { key: 'sun', label: 'Sun' },
                            ].map((day) => {
                              const activeDays = (customWorkingDays || '').toLowerCase().split(',').map((s) => s.trim());
                              const isSelected = activeDays.includes(day.key);
                              return (
                                <button
                                  key={day.key}
                                  type="button"
                                  onClick={() => {
                                    let next: string[];
                                    if (isSelected) {
                                      next = activeDays.filter((d) => d !== day.key);
                                    } else {
                                      next = [...activeDays, day.key];
                                    }
                                    setCustomWorkingDays(next.join(','));
                                  }}
                                  className={`px-3 py-1 rounded-lg text-xs font-bold transition cursor-pointer border ${
                                    isSelected
                                      ? 'bg-amber-500/20 text-amber-300 border-amber-500/50'
                                      : 'bg-slate-950 text-slate-500 border-white/5 hover:text-slate-300'
                                  }`}
                                >
                                  {day.label}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* 3. Individual Overtime Counting Policy Card */}
                  <div className="p-4.5 rounded-xl bg-slate-900/80 border border-white/10 space-y-3">
                    <div className="flex items-center justify-between flex-wrap gap-2">
                      <div>
                        <h5 className="text-xs font-bold text-white flex items-center gap-2">
                          <TimerIcon className="h-4 w-4 text-emerald-400" /> Overtime Counting Policy
                        </h5>
                        <p className="text-[11px] text-slate-400 mt-0.5">
                          Configure whether extra hours past shift end are counted towards compensable overtime for this employee.
                        </p>
                      </div>

                      <label className="relative inline-flex items-center cursor-pointer">
                        <input
                          type="checkbox"
                          checked={overtimeCounted}
                          onChange={(e) => setOvertimeCounted(e.target.checked)}
                          className="sr-only peer"
                        />
                        <div className="w-11 h-6 bg-slate-800 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-emerald-500 shadow-inner" />
                        <span className="ml-2 text-xs font-bold">
                          {overtimeCounted ? (
                            <span className="text-emerald-400 font-bold">Overtime Enabled</span>
                          ) : (
                            <span className="text-slate-500">Excluded</span>
                          )}
                        </span>
                      </label>
                    </div>

                    <div className="p-3 rounded-lg bg-slate-950/60 border border-white/5 text-[11px] text-slate-300 leading-relaxed">
                      {overtimeCounted ? (
                        <div className="flex items-start gap-2 text-emerald-300">
                          <CheckCircleIcon className="h-4 w-4 shrink-0 text-emerald-400 mt-0.5" />
                          <span>
                            <strong>Overtime Counted:</strong> Working past scheduled shift hours is credited to daily additional minutes and counted towards overtime payroll for {employee.employeeName}.
                          </span>
                        </div>
                      ) : (
                        <div className="flex items-start gap-2 text-slate-400">
                          <span className="h-2 w-2 rounded-full bg-slate-500 shrink-0 mt-1.5" />
                          <span>
                            <strong>Standard Shift Only:</strong> Hours worked past shift end are recorded in presence logs for audit and visibility, but will <em>not</em> be credited as compensable overtime.
                          </span>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* 3b. Individual Flexible Extra Hours Policy Card */}
                  <div className="p-4.5 rounded-xl bg-slate-900/80 border border-white/10 space-y-3">
                    <div className="flex items-center justify-between flex-wrap gap-2">
                      <div>
                        <h5 className="text-xs font-bold text-white flex items-center gap-2">
                          <TimerIcon className="h-4 w-4 text-sky-400" /> Flexible Extra Hours
                        </h5>
                        <p className="text-[11px] text-slate-400 mt-0.5">
                          Core shift enforces punctuality/deficit, while extra hours worked anytime in the day count toward the daily target.
                        </p>
                      </div>

                      <label className="relative inline-flex items-center cursor-pointer">
                        <input
                          type="checkbox"
                          checked={flexibleHours}
                          onChange={(e) => setFlexibleHours(e.target.checked)}
                          className="sr-only peer"
                        />
                        <div className="w-11 h-6 bg-slate-800 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-sky-500 shadow-inner" />
                        <span className="ml-2 text-xs font-bold">
                          {flexibleHours ? (
                            <span className="text-sky-400 font-bold">Flexible Enabled</span>
                          ) : (
                            <span className="text-slate-500">Fixed Shift Only</span>
                          )}
                        </span>
                      </label>
                    </div>

                    {flexibleHours && (
                      <div className="flex items-center gap-3 pt-1">
                        <label className="text-[11px] font-semibold text-slate-300">
                          Total Daily Target (hours)
                        </label>
                        <input
                          type="number"
                          min={1}
                          max={16}
                          step={0.5}
                          value={flexibleTargetHours}
                          onChange={(e) => setFlexibleTargetHours(Number(e.target.value) || 8)}
                          className="w-24 rounded-lg border border-white/15 bg-slate-950 px-2.5 py-1.5 text-xs font-mono text-white focus:border-sky-400 focus:outline-none"
                        />
                        <span className="text-[11px] text-slate-400">
                          ({Math.round((Number(flexibleTargetHours) || 8) * 60)}m total)
                        </span>
                      </div>
                    )}

                    <div className="p-3 rounded-lg bg-slate-950/60 border border-white/5 text-[11px] text-slate-300 leading-relaxed">
                      {flexibleHours ? (
                        <div className="flex items-start gap-2 text-sky-300">
                          <CheckCircleIcon className="h-4 w-4 shrink-0 text-sky-400 mt-0.5" />
                          <span>
                            <strong>Core + Flexible Active:</strong> Late arrival and early departure are still checked on the core shift window ({customStartTime}–{customEndTime}), while active work anywhere in the day counts toward {flexibleTargetHours}h without adding deficit for flexible hours.
                          </span>
                        </div>
                      ) : (
                        <div className="flex items-start gap-2 text-slate-400">
                          <span className="h-2 w-2 rounded-full bg-slate-500 shrink-0 mt-1.5" />
                          <span>
                            <strong>Standard Fixed Window:</strong> Only work inside the scheduled shift window counts toward the daily target.
                          </span>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* 4. Save Button */}
                  <div className="pt-2 flex justify-end">
                    <button
                      type="button"
                      onClick={handleSaveShiftAndMode}
                      disabled={savingShift}
                      className="inline-flex items-center gap-2 rounded-xl bg-gradient-to-r from-amber-500 to-amber-600 hover:from-amber-400 hover:to-amber-500 text-slate-950 font-black px-5 py-2.5 text-xs shadow-lg shadow-amber-500/25 transition cursor-pointer disabled:opacity-50 active:scale-95"
                    >
                      {savingShift ? (
                        <>
                          <RefreshIcon className="h-4 w-4 animate-spin shrink-0" />
                          <span>Saving Changes...</span>
                        </>
                      ) : (
                        <>
                          <CheckCircleIcon className="h-4 w-4 shrink-0" />
                          <span>Save Shift & Work Mode</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Drawer Footer Actions */}
          <div className="border-t border-white/8 p-4 bg-slate-950/80 backdrop-blur-xl flex items-center justify-between gap-3">
            <div className="text-[11px] text-slate-400">
              Press <kbd className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 font-mono text-[10px] border border-white/10">Esc</kbd> to exit
            </div>

            <div className="flex items-center gap-2">
              {onOpenPairing && (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={generatingPairing}
                  onClick={handlePairDevice}
                >
                  {generatingPairing ? (
                    <span className="flex items-center gap-1.5">
                      <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-slate-300 border-t-transparent" />
                      <span>Generating Key…</span>
                    </span>
                  ) : (
                    'Pair Device'
                  )}
                </Button>
              )}
              <Button size="sm" variant="accent" onClick={handleCloseDrawer}>
                Close
              </Button>
            </div>
          </div>
        </div>
      </div>

      {/* Real-time Workstation Live Screen Modal */}
      {isLiveScreenOpen && workstation?.deviceId && !isLiveScreenDisabled && (
        <LiveScreenViewer
          deviceId={workstation.deviceId}
          employeeName={employee.employeeName}
          model={workstation.model}
          onClose={handleCloseLiveScreen}
        />
      )}

      {/* Full-Resolution Screenshot Lightbox Modal */}
      {lightboxShot && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center p-4 bg-black/90 backdrop-blur-md animate-fade-in">
          <div className="relative w-full max-w-5xl h-[88vh] flex flex-col rounded-2xl bg-slate-950 border border-white/20 shadow-2xl overflow-hidden">
            {/* Header bar */}
            <div className="flex items-center justify-between px-5 py-3.5 border-b border-white/10 bg-slate-900/90">
              <div className="flex items-center gap-3 min-w-0">
                <span className="text-sm font-bold text-white flex items-center gap-2">
                  <CameraIcon className="h-4 w-4 shrink-0" /> Workstation Capture
                </span>
                <span className="text-slate-500">•</span>
                <span className="text-xs font-mono font-bold text-sky-400">
                  {lightboxShot.displayTime} ({lightboxShot.dateKey})
                </span>
                <span className="text-slate-500">•</span>
                <span className="text-xs text-slate-400 truncate max-w-xs font-mono">
                  {lightboxShot.activeApp || 'Desktop'} {lightboxShot.windowTitle ? `— ${lightboxShot.windowTitle}` : ''}
                </span>
              </div>

              <div className="flex items-center gap-2">
                <span className="text-xs text-slate-400 font-mono hidden sm:inline">
                  {formatBytes(lightboxShot.fileSizeBytes)}
                </span>

                <a
                  href={lightboxShot.imageUrl}
                  target="_blank"
                  rel="noreferrer"
                  download
                  className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white text-xs font-semibold transition flex items-center gap-1 border border-white/5"
                  title="Open/Download full size"
                >
                  <DownloadIcon className="h-3.5 w-3.5 shrink-0" /> Download
                </a>

                <button
                  type="button"
                  onClick={() => handleDeleteSingleShot(lightboxShot.id)}
                  className="px-2.5 py-1 rounded-lg bg-rose-500/20 hover:bg-rose-500/40 text-rose-300 text-xs font-bold transition border border-rose-500/30 cursor-pointer"
                  title="Delete from S3"
                >
                  <TrashIcon className="inline-block h-3.5 w-3.5" /> Delete
                </button>

                <button
                  type="button"
                  onClick={() => setLightboxShot(null)}
                  className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-white/10 transition cursor-pointer"
                  title="Close (Esc)"
                >
                  <XIcon className="h-4 w-4" />
                </button>
              </div>
            </div>

            {/* Image viewport */}
            <div className="flex-1 bg-black flex items-center justify-center relative overflow-hidden p-2">
              <img
                src={lightboxShot.imageUrl}
                alt={`Screenshot at ${lightboxShot.displayTime}`}
                className="max-h-full max-w-full object-contain rounded-lg shadow-2xl"
              />

              {/* Prev / Next Arrows */}
              {shotsData?.screenshots && shotsData.screenshots.length > 1 && (
                <>
                  {lightboxIndex > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        const nextIdx = lightboxIndex - 1;
                        setLightboxIndex(nextIdx);
                        setLightboxShot(shotsData.screenshots[nextIdx]);
                      }}
                      className="absolute left-6 p-3 rounded-full bg-black/60 hover:bg-black/90 text-white text-lg border border-white/20 transition cursor-pointer shadow-lg"
                      title="Previous"
                    >
                      <ChevronLeftIcon className="h-5 w-5" />
                    </button>
                  )}

                  {lightboxIndex < shotsData.screenshots.length - 1 && (
                    <button
                      type="button"
                      onClick={() => {
                        const nextIdx = lightboxIndex + 1;
                        setLightboxIndex(nextIdx);
                        setLightboxShot(shotsData.screenshots[nextIdx]);
                      }}
                      className="absolute right-6 p-3 rounded-full bg-black/60 hover:bg-black/90 text-white text-lg border border-white/20 transition cursor-pointer shadow-lg"
                      title="Next"
                    >
                      <ChevronRightIcon className="h-5 w-5" />
                    </button>
                  )}
                </>
              )}
            </div>

            {/* Lightbox Footer indicator */}
            <div className="px-5 py-2.5 border-t border-white/10 bg-slate-950 flex items-center justify-between text-xs text-slate-400 font-mono">
              <span>Device: {lightboxShot.deviceId || 'Workstation'}</span>
              <span>
                Image {lightboxIndex + 1} of {shotsData?.screenshots?.length || 0}
              </span>
            </div>
          </div>
        </div>
      )}

      {/* Manual Time Entry Modal */}
      <ManualTimeModal
        isOpen={isManualTimeModalOpen}
        onClose={() => {
          setIsManualTimeModalOpen(false);
          setManualModalMode('TIME');
          setManualModalDate(undefined);
          setManualModalCallback(null);
        }}
        employees={[{ id: employee.employeeId, name: employee.employeeName }]}
        defaultEmployeeId={employee.employeeId}
        defaultDate={manualModalDate || employee.date}
        defaultMode={manualModalMode}
        onSuccess={() => {
          if (manualModalCallback) {
            try { manualModalCallback(); } catch {}
          }
          if (employee?.employeeId) {
            loadTelemetry(employee.employeeId);
          }
          if (onRefresh) {
            onRefresh();
          }
        }}
      />

      {/* Export Report Modal */}
      {isExportModalOpen && (
        <ExportReportModal
          isOpen={isExportModalOpen}
          onClose={() => setIsExportModalOpen(false)}
          employees={[{ id: employee.employeeId, name: employee.employeeName }]}
          defaultEmployeeId={employee.employeeId}
        />
      )}
    </div>
  );
}
