'use client';

import { useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import type {
  AbsenceRecord,
  FormalWarningItem,
  WarningBoardEmployee,
  WarningBoardSummary,
  WarningTrigger,
  EmployeeLatenessStatus,
} from '@/lib/types';
import { Badge, Button, Empty, Input, Panel } from './primitives';
import {
  AlertTriangleIcon,
  CalendarIcon,
  CheckIcon,
  ClockIcon,
  InfoIcon,
  PaperclipIcon,
  SearchIcon,
  SirenIcon,
  ThermometerIcon,
  XIcon,
} from './icons';

function formatLateMinutes(mins: number) {
  if (!mins || mins <= 0) return '0m';
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h > 0) {
    return `${h}h ${m > 0 ? `${m}m` : ''}`.trim();
  }
  return `${m}m`;
}

function formatFullDate(dateStr: string) {
  try {
    const [y, m, d] = dateStr.split('-').map(Number);
    const date = new Date(Date.UTC(y, m - 1, d));
    return date.toLocaleDateString('en-GB', {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      timeZone: 'UTC',
    });
  } catch {
    return dateStr;
  }
}

export function WarningBoard() {
  const [board, setBoard] = useState<WarningBoardSummary | null>(null);
  const [triggers, setTriggers] = useState<WarningTrigger[]>([]);
  const [warnings, setWarnings] = useState<FormalWarningItem[]>([]);
  const [absences, setAbsences] = useState<AbsenceRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Tabs: 'triage' (workforce triage & triggers), 'formal' (issued formal warnings), 'absences' (no-shows & sickness)
  const [activeTab, setActiveTab] = useState<'triage' | 'formal' | 'absences'>('triage');

  // Filters
  const [bandFilter, setBandFilter] = useState<'ALL' | 'RED' | 'AMBER' | 'GREEN'>('ALL');
  const [formalFilter, setFormalFilter] = useState<'ALL' | 'ACTIVE'>('ALL');
  const [absenceStatusFilter, setAbsenceStatusFilter] = useState<'ALL' | 'PENDING_REVIEW' | 'CONFIRMED' | 'DISMISSED'>('PENDING_REVIEW');
  const [search, setSearch] = useState('');

  // Modals & Action states (Triggers)
  const [selectedTrigger, setSelectedTrigger] = useState<WarningTrigger | null>(null);
  const [triggerAction, setTriggerAction] = useState<'CONFIRM' | 'WAIVE' | null>(null);
  const [reviewNotes, setReviewNotes] = useState('');
  const [reviewExplanation, setReviewExplanation] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // Modals & Action states (Absences)
  const [selectedAbsence, setSelectedAbsence] = useState<AbsenceRecord | null>(null);
  const [absenceAction, setAbsenceAction] = useState<'CONFIRM' | 'DISMISS' | null>(null);
  const [deductAnnualLeave, setDeductAnnualLeave] = useState(true);
  const [treatAsUnpaid, setTreatAsUnpaid] = useState(true);
  const [createWarningTrigger, setCreateWarningTrigger] = useState(false);
  const [absenceNotes, setAbsenceNotes] = useState('');
  const [scanDate, setScanDate] = useState(() => new Date().toISOString().split('T')[0]);
  const [scanning, setScanning] = useState(false);

  // Direct Issue Warning Modal
  const [showIssueModal, setShowIssueModal] = useState(false);
  const [issueEmployeeId, setIssueEmployeeId] = useState('');
  const [issueLevel, setIssueLevel] = useState('INFORMAL_NOTICE');
  const [issueType, setIssueType] = useState('LATENESS');
  const [issueExplanation, setIssueExplanation] = useState('');

  const resolveWarningLevel = (emp: WarningBoardEmployee): string => {
    if (emp.nextLevel) {
      return emp.nextLevel === 'INFORMAL' ? 'INFORMAL_NOTICE' : emp.nextLevel;
    }
    const label = (emp.nextLevelIfConfirmed || '').toLowerCase();
    if (label.includes('final')) return 'FINAL_WRITTEN';
    if (label.includes('first')) return 'FIRST_WRITTEN';
    return 'INFORMAL_NOTICE';
  };

  // Withdraw Warning Modal
  const [selectedWithdrawWarning, setSelectedWithdrawWarning] = useState<FormalWarningItem | null>(null);
  const [withdrawReason, setWithdrawReason] = useState('');

  // Lateness Breakdown & Dates Modal
  const [selectedLatenessEmp, setSelectedLatenessEmp] = useState<WarningBoardEmployee | null>(null);
  const [latenessLoading, setLatenessLoading] = useState(false);
  const [latenessData, setLatenessData] = useState<EmployeeLatenessStatus | null>(null);

  const handleOpenLateness = async (emp: WarningBoardEmployee) => {
    setSelectedLatenessEmp(emp);
    if (emp.lateness) {
      setLatenessData(emp.lateness);
    } else {
      setLatenessData(null);
    }
    setLatenessLoading(!emp.lateness);
    try {
      const res = await api.employeeWarningView(emp.employeeId);
      if (res?.lateness) {
        setLatenessData(res.lateness);
      }
    } catch (e) {
      console.error('Failed to load employee lateness details', e);
    } finally {
      setLatenessLoading(false);
    }
  };

  // The Pending Triggers card jumps to the review queue and flashes it.
  const triggerQueueRef = useRef<HTMLDivElement>(null);
  const [highlightQueue, setHighlightQueue] = useState(false);
  const showPendingTriggers = () => {
    setActiveTab('triage');
    setBandFilter('ALL');
    requestAnimationFrame(() => triggerQueueRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
    setHighlightQueue(true);
    setTimeout(() => setHighlightQueue(false), 1500);
  };
  const showActiveWarnings = () => {
    setActiveTab('formal');
    setFormalFilter('ACTIVE');
  };

  const refresh = async (silent = false) => {
    if (!silent) setLoading(true);
    setError(null);
    try {
      const [bData, tData, wData, aData] = await Promise.all([
        api.warningBoard(),
        api.warningTriggers('PENDING_REVIEW'),
        api.formalWarnings(),
        api.absences('ALL'),
      ]);
      setBoard(bData);
      setTriggers(tData.triggers || []);
      setWarnings(wData.warnings || []);
      setAbsences(aData.absences || []);
    } catch (err: unknown) {
      if (!silent) setError(err instanceof Error ? err.message : 'Failed to load warning board data.');
    } finally {
      if (!silent) setLoading(false);
    }
  };

  useEffect(() => {
    refresh();

    const handleSse = () => {
      refresh(true);
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('office-tracker-sse', handleSse);
    }

    // SSE (above) is the primary update path; this is only a backstop for a
    // stream that silently stops delivering. It used to run every 4s next to
    // SSE already refreshing on every relevant event -- doubling every push.
    const interval = setInterval(() => {
      if (document.hidden) return; // no requests while the tab isn't being looked at
      refresh(true);
    }, 60000);

    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('office-tracker-sse', handleSse);
      }
      clearInterval(interval);
    };
  }, []);

  const handleReviewAbsence = async () => {
    if (!selectedAbsence || !absenceAction) return;
    if (!absenceNotes.trim()) {
      alert('A review note explaining the decision is required.');
      return;
    }

    setSubmitting(true);
    try {
      await api.reviewAbsence(selectedAbsence.id, {
        status: absenceAction === 'CONFIRM' ? 'CONFIRMED' : 'DISMISSED',
        deductAnnualLeave: absenceAction === 'CONFIRM' ? deductAnnualLeave : false,
        treatAsUnpaid: absenceAction === 'CONFIRM' ? treatAsUnpaid : false,
        createWarningTrigger: absenceAction === 'CONFIRM' ? createWarningTrigger : false,
        notes: absenceNotes.trim(),
      });
      setSelectedAbsence(null);
      setAbsenceAction(null);
      setAbsenceNotes('');
      await refresh();
    } catch (err: unknown) {
      alert(err instanceof Error ? err.message : 'Failed to decide absence record.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleScanAbsences = async () => {
    setScanning(true);
    try {
      const res = await api.scanAbsences(scanDate);
      alert(`Absence Scan Complete for ${res.dateKey}:\n• Scanned: ${res.scannedCount} employees\n• Flagged: ${res.detectedCount} suspected absence(s)`);
      await refresh();
    } catch (err: unknown) {
      alert(err instanceof Error ? err.message : 'Failed to scan absences.');
    } finally {
      setScanning(false);
    }
  };

  const handleReviewTrigger = async () => {
    if (!selectedTrigger || !triggerAction) return;
    if (!reviewNotes.trim()) {
      alert('A review note is required.');
      return;
    }
    if (triggerAction === 'CONFIRM' && !reviewExplanation.trim()) {
      alert('An explanation the employee will see is required when confirming a formal warning.');
      return;
    }

    setSubmitting(true);
    try {
      await api.reviewWarningTrigger(
        selectedTrigger.id,
        triggerAction === 'CONFIRM' ? 'CONFIRMED' : 'WAIVED',
        reviewNotes.trim(),
        triggerAction === 'CONFIRM' ? reviewExplanation.trim() : undefined,
      );
      setSelectedTrigger(null);
      setTriggerAction(null);
      setReviewNotes('');
      setReviewExplanation('');
      await refresh();
    } catch (err: unknown) {
      alert(err instanceof Error ? err.message : 'Failed to decide warning trigger.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleIssueWarning = async () => {
    if (!issueEmployeeId) {
      alert('Please select an employee.');
      return;
    }
    if (!issueExplanation.trim()) {
      alert('An explanation is required.');
      return;
    }

    setSubmitting(true);
    try {
      await api.issueFormalWarning(
        issueEmployeeId,
        issueLevel,
        issueExplanation.trim(),
        issueType,
      );
      setShowIssueModal(false);
      setIssueEmployeeId('');
      setIssueExplanation('');
      await refresh();
    } catch (err: unknown) {
      alert(err instanceof Error ? err.message : 'Failed to issue formal warning.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleWithdrawWarning = async () => {
    if (!selectedWithdrawWarning) return;
    if (!withdrawReason.trim()) {
      alert('A reason is required to withdraw a warning.');
      return;
    }

    setSubmitting(true);
    try {
      await api.withdrawFormalWarning(selectedWithdrawWarning.id, withdrawReason.trim());
      setSelectedWithdrawWarning(null);
      setWithdrawReason('');
      await refresh();
    } catch (err: unknown) {
      alert(err instanceof Error ? err.message : 'Failed to withdraw warning.');
    } finally {
      setSubmitting(false);
    }
  };

  const filteredEmployees = (board?.employees || []).filter((e) => {
    if (bandFilter !== 'ALL' && e.band !== bandFilter) return false;
    if (search.trim()) {
      const q = search.toLowerCase();
      return e.employeeName.toLowerCase().includes(q) || e.role.toLowerCase().includes(q);
    }
    return true;
  });

  const redCount = board?.counts.red || 0;
  const amberCount = board?.counts.amber || 0;
  const greenCount = board?.counts.green || 0;
  const pendingCount = triggers.length;
  const activeWarningsCount = warnings.filter((w) => w.status === 'ACTIVE').length;
  const visibleWarnings =
    formalFilter === 'ACTIVE' ? warnings.filter((w) => w.status === 'ACTIVE') : warnings;
  const pendingAbsencesCount = absences.filter((a) => a.status === 'PENDING_REVIEW').length;

  const filteredAbsences = absences.filter((a) => {
    if (absenceStatusFilter !== 'ALL' && a.status !== absenceStatusFilter) return false;
    if (search.trim()) {
      const q = search.toLowerCase();
      return (
        a.employeeName.toLowerCase().includes(q) ||
        (a.role || '').toLowerCase().includes(q) ||
        a.absenceType.toLowerCase().includes(q)
      );
    }
    return true;
  });

  return (
    <Panel
      title="Warning & Disciplinary Board (Spec 9, 10 & 21)"
      note="Lateness monitoring, unauthorised absence review, and formal escalation lifecycle"
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant={activeTab === 'triage' ? 'primary' : 'ghost'}
            onClick={() => setActiveTab('triage')}
            className="py-1 px-3 text-xs"
          >
            Workforce Triage
          </Button>
          <Button
            variant={activeTab === 'absences' ? 'primary' : 'ghost'}
            onClick={() => setActiveTab('absences')}
            className="py-1 px-3 text-xs"
          >
            No-Shows & Absences ({pendingAbsencesCount})
          </Button>
          <Button
            variant={activeTab === 'formal' ? 'primary' : 'ghost'}
            onClick={() => {
              setActiveTab('formal');
              setFormalFilter('ALL');
            }}
            className="py-1 px-3 text-xs"
          >
            Formal Warnings ({activeWarningsCount})
          </Button>
          <Button
            variant="primary"
            onClick={() => setShowIssueModal(true)}
            className="py-1 px-3 text-xs"
          >
            + Issue Warning
          </Button>
          <Button onClick={() => refresh()} disabled={loading} className="py-1 px-3 text-xs">
            {loading ? 'Refreshing…' : 'Refresh'}
          </Button>
        </div>
      }
    >
      {error && (
        <div className="mb-4 rounded-lg bg-danger-dim p-3 text-xs text-danger">
          <strong>Error:</strong> {error}
        </div>
      )}

      {/* Summary Stat Cards (Spec 21.1) */}
      <div className="mb-6 grid grid-cols-2 gap-3 sm:grid-cols-5">
        <div
          onClick={() => setBandFilter(bandFilter === 'GREEN' ? 'ALL' : 'GREEN')}
          className={`cursor-pointer rounded-xl border p-3.5 transition-all ${
            bandFilter === 'GREEN'
              ? 'border-brand bg-brand-dim/30 ring-1 ring-brand'
              : 'border-line bg-surface hover:bg-raised'
          }`}
        >
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold text-brand">Good Standing (0–1)</span>
            <span className="h-2 w-2 rounded-full bg-brand" />
          </div>
          <div className="mt-2 text-2xl font-extrabold text-text">{greenCount}</div>
          <div className="mt-0.5 text-[10px] text-muted">Within normal bounds</div>
        </div>

        <div
          onClick={() => setBandFilter(bandFilter === 'AMBER' ? 'ALL' : 'AMBER')}
          className={`cursor-pointer rounded-xl border p-3.5 transition-all ${
            bandFilter === 'AMBER'
              ? 'border-warn bg-warn-dim/30 ring-1 ring-warn'
              : 'border-line bg-surface hover:bg-raised'
          }`}
        >
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold text-warn">Warning Band (2–3)</span>
            <span className="h-2 w-2 rounded-full bg-warn" />
          </div>
          <div className="mt-2 text-2xl font-extrabold text-text">{amberCount}</div>
          <div className="mt-0.5 text-[10px] text-muted">1 late away from referral</div>
        </div>

        <div
          onClick={() => setBandFilter(bandFilter === 'RED' ? 'ALL' : 'RED')}
          className={`cursor-pointer rounded-xl border p-3.5 transition-all ${
            bandFilter === 'RED'
              ? 'border-danger bg-danger-dim/30 ring-1 ring-danger'
              : 'border-line bg-surface hover:bg-raised'
          }`}
        >
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold text-danger">Referral Level (4+)</span>
            <span className="h-2 w-2 rounded-full bg-danger" />
          </div>
          <div className="mt-2 text-2xl font-extrabold text-text">{redCount}</div>
          <div className="mt-0.5 text-[10px] text-muted">4+ lates or active warnings</div>
        </div>

        <div
          onClick={showPendingTriggers}
          className="cursor-pointer rounded-xl border border-line bg-surface p-3.5 transition-all hover:bg-raised"
        >
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold text-text">Pending Triggers</span>
            {pendingCount > 0 && <span className="h-2 w-2 rounded-full bg-warn animate-pulse" />}
          </div>
          <div className="mt-2 text-2xl font-extrabold text-warn">{pendingCount}</div>
          <div className="mt-0.5 text-[10px] text-muted">Awaiting HR decision</div>
        </div>

        <div
          onClick={showActiveWarnings}
          className={`cursor-pointer rounded-xl border p-3.5 transition-all ${
            activeTab === 'formal' && formalFilter === 'ACTIVE'
              ? 'border-danger bg-danger-dim/30 ring-1 ring-danger'
              : 'border-line bg-surface hover:bg-raised'
          }`}
        >
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold text-text">Active Warnings</span>
            <span className="h-2 w-2 rounded-full bg-line" />
          </div>
          <div className="mt-2 text-2xl font-extrabold text-text">{activeWarningsCount}</div>
          <div className="mt-0.5 text-[10px] text-muted">Formal disciplinary notices</div>
        </div>
      </div>

      {/* Pending Triggers Review Queue (Spec 9.3 & 21.2) */}
      {triggers.length > 0 && activeTab === 'triage' && (
        <div
          ref={triggerQueueRef}
          className={`mb-6 scroll-mt-4 rounded-xl border border-warn/40 bg-warn-dim/20 p-4 transition-shadow ${
            highlightQueue ? 'ring-2 ring-warn' : ''
          }`}
        >
          <div className="flex items-center justify-between mb-3">
            <div className="flex items-center gap-2">
              <span className="flex h-5 w-5 items-center justify-center rounded-full bg-warn text-[10px] font-bold text-on-bright">
                !
              </span>
              <h3 className="text-xs font-bold text-text uppercase tracking-wide">
                Pending Trigger Review Queue ({triggers.length}) — Spec 9.3
              </h3>
            </div>
            <span className="text-[11px] text-muted">
              Referrals raised automatically. A trigger is not a warning until confirmed.
            </span>
          </div>

          <div className="space-y-2.5">
            {triggers.map((t) => (
              <div
                key={t.id}
                className="flex flex-col gap-3 rounded-lg border border-line bg-surface p-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <span className="font-bold text-sm text-text">{t.employeeName}</span>
                    <Badge tone="danger">{t.occurrences} Lates</Badge>
                    <Badge tone="muted">{t.period}</Badge>
                  </div>
                  <div className="text-xs text-muted">
                    Rule: <span className="text-text font-medium">{t.reason}</span> · Raised on {t.raisedOn}
                  </div>
                  <div className="text-xs text-brand font-medium">
                    Proposed Escalation: {t.proposedLevelLabel ?? 'Formal Review'} (Prior Warnings:{' '}
                    {t.priorWarnings})
                  </div>
                </div>

                <div className="flex items-center gap-2 self-end sm:self-center">
                  <Button
                    variant="primary"
                    onClick={() => {
                      setSelectedTrigger(t);
                      setTriggerAction('CONFIRM');
                      setReviewNotes(`4th late occurrence reached in ${t.period}.`);
                      setReviewExplanation(
                        `You have exceeded the permitted 3 late arrivals for the period (${t.occurrences} recorded). A formal ${
                          t.proposedLevelLabel ?? 'warning'
                        } has been issued.`,
                      );
                    }}
                    className="py-1 px-3 text-xs"
                  >
                    Confirm Warning
                  </Button>
                  <Button
                    onClick={() => {
                      setSelectedTrigger(t);
                      setTriggerAction('WAIVE');
                      setReviewNotes('');
                      setReviewExplanation('');
                    }}
                    className="py-1 px-3 text-xs text-muted hover:text-text"
                  >
                    Waive Trigger
                  </Button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Main Triage View */}
      {activeTab === 'triage' && (
        <div>
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <span className="text-xs font-semibold text-muted">Filter Band:</span>
              {(['ALL', 'RED', 'AMBER', 'GREEN'] as const).map((b) => (
                <button
                  key={b}
                  onClick={() => setBandFilter(b)}
                  className={`rounded-lg px-2.5 py-1 text-xs font-semibold transition-all ${
                    bandFilter === b
                      ? 'bg-raised text-text border border-line'
                      : 'text-dim hover:text-text'
                  }`}
                >
                  {b}
                </button>
              ))}
            </div>

            <div className="w-full sm:w-64">
              <Input
                type="text"
                placeholder="Search employee or role…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="w-full text-xs py-1.5"
              />
            </div>
          </div>

          {filteredEmployees.length === 0 ? (
            <Empty>No employees matching the selected band/search filter.</Empty>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-line bg-raised text-dim">
                    <th className="px-3 py-2.5 font-semibold">Employee</th>
                    <th className="px-3 py-2.5 font-semibold">Lateness Standing</th>
                    <th className="px-3 py-2.5 font-semibold">Disciplinary Band</th>
                    <th className="px-3 py-2.5 font-semibold">Active Warnings</th>
                    <th className="px-3 py-2.5 font-semibold">Highest Level</th>
                    <th className="px-3 py-2.5 font-semibold">Next Level If Triggered</th>
                    <th className="px-3 py-2.5 font-semibold text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {filteredEmployees.map((emp) => {
                    const badgeTone =
                      emp.band === 'GREEN' ? 'brand' : emp.band === 'AMBER' ? 'warn' : 'danger';

                    return (
                      <tr key={emp.employeeId} className="hover:bg-white/[0.02]">
                        <td className="px-3 py-3 align-middle">
                          <div
                            className="font-semibold text-text hover:text-brand cursor-pointer inline-flex items-center gap-1 transition-colors"
                            onClick={() => handleOpenLateness(emp)}
                            title="Click to view lateness breakdown and dates"
                          >
                            <span>{emp.employeeName}</span>
                          </div>
                          <div className="text-[11px] text-muted">{emp.role}</div>
                        </td>
                        <td
                          className="px-3 py-3 align-middle cursor-pointer group hover:bg-white/[0.04] transition-colors rounded-lg select-none"
                          onClick={() => handleOpenLateness(emp)}
                          title="Click to view all late dates, arrival times & minutes late"
                        >
                          <div className="flex items-center gap-2">
                            <div className="flex items-center gap-1.5">
                              <span className="font-bold text-sm text-text group-hover:text-brand transition-colors">
                                {emp.lateOccurrences !== null ? emp.lateOccurrences : 0}
                              </span>
                              <span className="text-dim">/ {emp.allowed ?? 3} allowed</span>
                            </div>
                            <span className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-raised border border-line text-muted group-hover:border-brand/40 group-hover:text-brand transition-colors font-medium">
                              <ClockIcon className="w-2.5 h-2.5" /> Breakdown
                            </span>
                          </div>
                          {emp.pendingReview && (
                            <span className="mt-0.5 inline-block text-[10px] font-bold text-warn">
                              <span className="inline-block h-1.5 w-1.5 rounded-full bg-current align-middle" /> Pending HR Review
                            </span>
                          )}
                        </td>
                        <td className="px-3 py-3 align-middle">
                          <Badge tone={badgeTone}>{emp.bandLabel}</Badge>
                        </td>
                        <td className="px-3 py-3 align-middle">
                          {emp.activeWarnings > 0 ? (
                            <Badge tone="danger">{emp.activeWarnings} Active</Badge>
                          ) : (
                            <span className="text-dim">0 Active</span>
                          )}
                        </td>
                        <td className="px-3 py-3 align-middle">
                          <span className="text-xs text-text font-medium">
                            {emp.highestLevel ?? 'None'}
                          </span>
                        </td>
                        <td className="px-3 py-3 align-middle">
                          {emp.sequenceExhausted ? (
                            <span className="text-xs text-danger font-semibold">
                              Sequence Exhausted
                            </span>
                          ) : (
                            <span className="text-xs text-muted">
                              {emp.nextLevelIfConfirmed ?? 'Informal Notice'}
                            </span>
                          )}
                        </td>
                        <td className="px-3 py-3 align-middle text-right">
                          <Button
                            onClick={() => {
                              setIssueEmployeeId(emp.employeeId);
                              setIssueLevel(resolveWarningLevel(emp));
                              setShowIssueModal(true);
                            }}
                            className="py-1 px-2.5 text-[11px]"
                          >
                            Issue Warning
                          </Button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Formal Warnings List View */}
      {activeTab === 'formal' && (
        <div>
          <div className="mb-4 flex items-center gap-2">
            <span className="text-xs font-semibold text-muted">Show:</span>
            {(['ALL', 'ACTIVE'] as const).map((f) => (
              <button
                key={f}
                onClick={() => setFormalFilter(f)}
                className={`rounded-lg px-2.5 py-1 text-xs font-semibold transition-all ${
                  formalFilter === f
                    ? 'bg-raised text-text border border-line'
                    : 'text-dim hover:text-text'
                }`}
              >
                {f === 'ALL' ? `All (${warnings.length})` : `Active (${activeWarningsCount})`}
              </button>
            ))}
          </div>
          {visibleWarnings.length === 0 ? (
            <Empty>
              {formalFilter === 'ACTIVE' ? 'No active formal warnings.' : 'No formal warnings on record.'}
            </Empty>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-line bg-raised text-dim">
                    <th className="px-3 py-2.5 font-semibold">Employee</th>
                    <th className="px-3 py-2.5 font-semibold">Warning Level</th>
                    <th className="px-3 py-2.5 font-semibold">Reason / Explanation</th>
                    <th className="px-3 py-2.5 font-semibold">Issued Date</th>
                    <th className="px-3 py-2.5 font-semibold">Expiry Date</th>
                    <th className="px-3 py-2.5 font-semibold">Status</th>
                    <th className="px-3 py-2.5 font-semibold">Acknowledgement</th>
                    <th className="px-3 py-2.5 font-semibold text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {visibleWarnings.map((w) => {
                    const statusTone =
                      w.status === 'ACTIVE' ? 'danger' : w.status === 'EXPIRED' ? 'muted' : 'warn';

                    return (
                      <tr key={w.id} className="hover:bg-white/[0.02]">
                        <td className="px-3 py-3 align-middle">
                          <div className="font-semibold text-text">{w.employeeName}</div>
                          <div className="text-[11px] text-muted">{w.employeeRole || ''}</div>
                        </td>
                        <td className="px-3 py-3 align-middle">
                          <Badge tone="danger">{w.levelLabel}</Badge>
                          <div className="text-[10px] text-dim mt-0.5">{w.warningType}</div>
                        </td>
                        <td className="px-3 py-3 align-middle max-w-[280px]">
                          <div className="text-xs leading-snug text-text">{w.explanation}</div>
                          {w.outcome && (
                            <div className="mt-1 text-[11px] italic text-muted">
                              Outcome / Note: {w.outcome}
                            </div>
                          )}
                        </td>
                        <td className="px-3 py-3 align-middle font-mono text-[11px]">
                          {w.issuedDate}
                        </td>
                        <td className="px-3 py-3 align-middle font-mono text-[11px]">
                          {w.expiryDate ?? 'None'}
                        </td>
                        <td className="px-3 py-3 align-middle">
                          <Badge tone={statusTone}>{w.status}</Badge>
                        </td>
                        <td className="px-3 py-3 align-middle">
                          {w.acknowledgedAt ? (
                            <div>
                              <span className="text-[11px] font-semibold text-brand">
                                <CheckIcon className="inline-block h-3.5 w-3.5" /> Acknowledged
                              </span>
                              <div className="text-[10px] text-dim">{w.acknowledgedAt}</div>
                              {w.ackComments && (
                                <div className="text-[10px] italic text-muted mt-0.5">
                                  &quot;{w.ackComments}&quot;
                                </div>
                              )}
                            </div>
                          ) : (
                            <span className="text-[11px] text-warn font-medium">
                              Pending Receipt
                            </span>
                          )}
                        </td>
                        <td className="px-3 py-3 align-middle text-right">
                          {w.status === 'ACTIVE' && (
                            <Button
                              onClick={() => {
                                setSelectedWithdrawWarning(w);
                                setWithdrawReason('');
                              }}
                              className="py-1 px-2.5 text-[11px] text-danger hover:bg-danger-dim"
                            >
                              Withdraw
                            </Button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* 3. Unauthorised Absences & Sickness Reporting Tab (Spec 10 & 2.2) */}
      {activeTab === 'absences' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-raised/50 p-4">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-semibold text-text mr-1">Filter Status:</span>
              {(['PENDING_REVIEW', 'CONFIRMED', 'DISMISSED', 'ALL'] as const).map((st) => (
                <Button
                  key={st}
                  variant={absenceStatusFilter === st ? 'primary' : 'ghost'}
                  onClick={() => setAbsenceStatusFilter(st)}
                  className="py-1 px-2.5 text-xs"
                >
                  {st === 'PENDING_REVIEW'
                    ? `Pending Review (${pendingAbsencesCount})`
                    : st === 'CONFIRMED'
                    ? 'Confirmed'
                    : st === 'DISMISSED'
                    ? 'Dismissed / Excused'
                    : 'All'}
                </Button>
              ))}
            </div>

            <div className="flex items-center gap-2">
              <span className="text-xs text-dim">Scan Date:</span>
              <Input
                type="date"
                value={scanDate}
                onChange={(e) => setScanDate(e.target.value)}
                className="py-1 text-xs w-36"
              />
              <Button
                variant="primary"
                onClick={handleScanAbsences}
                disabled={scanning}
                className="py-1 px-3 text-xs"
              >
                {scanning ? 'Scanning…' : <><SearchIcon className="h-3.5 w-3.5 shrink-0" /> Scan for No-Shows</>}
              </Button>
            </div>
          </div>

          {filteredAbsences.length === 0 ? (
            <Empty>No absence or no-show records matching this filter.</Empty>
          ) : (
            <div className="overflow-x-auto rounded-xl border border-line bg-surface">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-line bg-raised text-[11px] text-dim uppercase">
                  <tr>
                    <th className="px-3 py-2.5 font-semibold">Employee</th>
                    <th className="px-3 py-2.5 font-semibold">Date</th>
                    <th className="px-3 py-2.5 font-semibold">Absence Type</th>
                    <th className="px-3 py-2.5 font-semibold">Reason / Details</th>
                    <th className="px-3 py-2.5 font-semibold">Consequence Decisions</th>
                    <th className="px-3 py-2.5 font-semibold">Status</th>
                    <th className="px-3 py-2.5 font-semibold text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {filteredAbsences.map((abs) => {
                    const isNoShow = abs.absenceType === 'SUSPECTED_NO_SHOW';
                    const isSick = abs.absenceType === 'SICK' || abs.absenceType === 'MEDICAL';

                    return (
                      <tr key={abs.id} className="hover:bg-white/[0.02]">
                        <td className="px-3 py-3 align-middle">
                          <div className="font-semibold text-text">{abs.employeeName}</div>
                          <div className="text-[11px] text-muted">{abs.role || ''}</div>
                        </td>
                        <td className="px-3 py-3 align-middle font-mono font-medium text-slate-200">
                          {abs.date}
                          <div className="text-[10px] text-dim">Detected: {abs.detectedAt}</div>
                        </td>
                        <td className="px-3 py-3 align-middle">
                          <Badge tone={isNoShow ? 'danger' : isSick ? 'warn' : 'muted'}>
                            {isNoShow ? <><SirenIcon className="h-3.5 w-3.5 shrink-0" /> SUSPECTED NO-SHOW</> : <><ThermometerIcon className="h-3.5 w-3.5 shrink-0" /> {abs.absenceType}</>}
                          </Badge>
                        </td>
                        <td className="px-3 py-3 align-middle max-w-[260px]">
                          <div className="text-xs text-text">{abs.reason || 'Auto-flagged scheduled no-show'}</div>
                          {abs.documentTitle && (
                            <div className="mt-1 text-[11px] text-brand font-medium">
                              <PaperclipIcon className="inline-block h-3.5 w-3.5" /> Attached Doc: {abs.documentTitle}
                            </div>
                          )}
                          {abs.reviewNotes && (
                            <div className="mt-1 text-[11px] italic text-muted">
                              Review Note: {abs.reviewNotes}
                            </div>
                          )}
                        </td>
                        <td className="px-3 py-3 align-middle text-[11px]">
                          {abs.status === 'CONFIRMED' ? (
                            <div className="space-y-0.5">
                              <div className={abs.deductAnnualLeave ? 'text-amber-400 font-medium' : 'text-dim'}>
                                • Deduct Annual Leave: {abs.deductAnnualLeave ? 'YES' : 'NO'}
                              </div>
                              <div className={abs.treatAsUnpaid ? 'text-danger font-medium' : 'text-dim'}>
                                • Treat as Unpaid: {abs.treatAsUnpaid ? 'YES' : 'NO'}
                              </div>
                              <div className={abs.createWarningTrigger ? 'text-danger font-medium' : 'text-dim'}>
                                • Disciplinary Trigger: {abs.createWarningTrigger ? 'YES' : 'NO'}
                              </div>
                            </div>
                          ) : (
                            <span className="text-dim">Decision Pending</span>
                          )}
                        </td>
                        <td className="px-3 py-3 align-middle">
                          <Badge
                            tone={
                              abs.status === 'CONFIRMED'
                                ? 'danger'
                                : abs.status === 'DISMISSED'
                                ? 'ok'
                                : 'warn'
                            }
                          >
                            {abs.status === 'PENDING_REVIEW'
                              ? 'Pending Review'
                              : abs.status === 'CONFIRMED'
                              ? 'Confirmed'
                              : 'Dismissed'}
                          </Badge>
                        </td>
                        <td className="px-3 py-3 align-middle text-right">
                          {abs.status === 'PENDING_REVIEW' && (
                            <div className="flex items-center justify-end gap-1.5">
                              <Button
                                variant="primary"
                                onClick={() => {
                                  setSelectedAbsence(abs);
                                  setAbsenceAction('CONFIRM');
                                  setDeductAnnualLeave(true);
                                  setTreatAsUnpaid(true);
                                  setCreateWarningTrigger(false);
                                  setAbsenceNotes('');
                                }}
                                className="py-1 px-2.5 text-[11px]"
                              >
                                Review & Decide
                              </Button>
                              <Button
                                onClick={() => {
                                  setSelectedAbsence(abs);
                                  setAbsenceAction('DISMISS');
                                  setAbsenceNotes('Excused with management approval.');
                                }}
                                className="py-1 px-2.5 text-[11px] text-muted hover:text-text"
                              >
                                Dismiss
                              </Button>
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Review Absence Modal (Spec 10.2 Independent Policy Switches) */}
      {selectedAbsence && absenceAction && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-black/70 p-6">
          <div className="w-full max-w-lg rounded-2xl border border-line bg-surface p-6">
            <h2 className="text-base font-bold text-text">
              {absenceAction === 'CONFIRM'
                ? `Decide Absence Consequences: ${selectedAbsence.employeeName}`
                : `Dismiss / Excuse Absence: ${selectedAbsence.employeeName}`}
            </h2>
            <p className="mt-1 text-xs text-muted">
              Date: {selectedAbsence.date} · Type: {selectedAbsence.absenceType}
            </p>

            {selectedAbsence.reason && (
              <div className="my-3 rounded-lg bg-raised p-3 text-xs text-text">
                <div className="font-semibold text-dim mb-0.5">Reported Reason:</div>
                {selectedAbsence.reason}
              </div>
            )}

            {absenceAction === 'CONFIRM' && (
              <div className="my-4 space-y-3 rounded-xl border border-line bg-raised/60 p-4 text-xs">
                <div className="font-semibold text-text text-sm">
                  Independent Policy Consequences (Spec 10.2):
                </div>
                <p className="text-dim text-[11px] leading-relaxed">
                  Per the Forgotten Women HR policy, consequences must be decided separately case-by-case and not bundled automatically.
                </p>

                <label className="flex items-start gap-3 p-2.5 rounded-lg bg-surface border border-line cursor-pointer hover:border-brand transition">
                  <input
                    type="checkbox"
                    checked={deductAnnualLeave}
                    onChange={(e) => setDeductAnnualLeave(e.target.checked)}
                    className="mt-0.5 rounded border-line text-brand focus:ring-brand h-4 w-4"
                  />
                  <div>
                    <div className="font-semibold text-text">1. Deduct from Annual Leave Balance</div>
                    <div className="text-[11px] text-muted">Deducts 1 full day from the employee's available paid leave balance.</div>
                  </div>
                </label>

                <label className="flex items-start gap-3 p-2.5 rounded-lg bg-surface border border-line cursor-pointer hover:border-brand transition">
                  <input
                    type="checkbox"
                    checked={treatAsUnpaid}
                    onChange={(e) => setTreatAsUnpaid(e.target.checked)}
                    className="mt-0.5 rounded border-line text-brand focus:ring-brand h-4 w-4"
                  />
                  <div>
                    <div className="font-semibold text-text">2. Treat Day as Unpaid (Salary Deduction)</div>
                    <div className="text-[11px] text-muted">Marks day as unpaid for payroll calculation (1/260th annual rate deduction).</div>
                  </div>
                </label>

                <label className="flex items-start gap-3 p-2.5 rounded-lg bg-surface border border-line cursor-pointer hover:border-brand transition">
                  <input
                    type="checkbox"
                    checked={createWarningTrigger}
                    onChange={(e) => setCreateWarningTrigger(e.target.checked)}
                    className="mt-0.5 rounded border-line text-brand focus:ring-brand h-4 w-4"
                  />
                  <div>
                    <div className="font-semibold text-text">3. Create Disciplinary Warning Trigger</div>
                    <div className="text-[11px] text-muted">Escalates this unauthorised absence into the formal warning referral queue.</div>
                  </div>
                </label>
              </div>
            )}

            <div className="mb-5">
              <label className="block text-xs font-semibold text-text mb-1">
                Decision Notes (Required for Audit Trail)
              </label>
              <textarea
                value={absenceNotes}
                onChange={(e) => setAbsenceNotes(e.target.value)}
                placeholder="Explain the rationale for this decision (e.g. employee failed to contact manager, emergency confirmed)..."
                rows={3}
                className="w-full rounded-lg border border-line bg-raised p-2.5 text-xs text-text placeholder-dim focus:border-brand focus:outline-none"
              />
            </div>

            <div className="flex justify-end gap-2">
              <Button
                onClick={() => {
                  setSelectedAbsence(null);
                  setAbsenceAction(null);
                }}
                disabled={submitting}
              >
                Cancel
              </Button>
              <Button
                variant="primary"
                onClick={handleReviewAbsence}
                disabled={submitting}
                className={absenceAction === 'DISMISS' ? 'bg-slate-700 text-white' : 'bg-brand text-white'}
              >
                {submitting ? 'Submitting…' : absenceAction === 'CONFIRM' ? 'Confirm Consequences' : 'Confirm Dismissal'}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Review Trigger Modal (Confirm / Waive) */}
      {selectedTrigger && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-black/70 p-6">
          <div className="w-full max-w-lg rounded-2xl border border-line bg-surface p-6">
            <h2 className="text-base font-bold text-text">
              {triggerAction === 'CONFIRM'
                ? `Confirm Formal Warning: ${selectedTrigger.employeeName}`
                : `Waive Lateness Trigger: ${selectedTrigger.employeeName}`}
            </h2>
            <p className="mt-1 text-xs text-muted">
              {selectedTrigger.occurrences} late arrivals recorded in {selectedTrigger.period} (Rule:{' '}
              {selectedTrigger.reason})
            </p>

            {triggerAction === 'CONFIRM' && (
              <div className="my-4 rounded-lg bg-danger-dim/30 border border-danger/30 p-3 text-xs">
                <div className="font-semibold text-danger">
                  Next Formal Escalation Level: {selectedTrigger.proposedLevelLabel ?? 'Formal Warning'}
                </div>
                <div className="text-muted mt-0.5">
                  Confirming will issue a formal warning, notify the employee on their app, and require
                  receipt acknowledgement.
                </div>
              </div>
            )}

            {triggerAction === 'CONFIRM' && (
              <div className="mb-4">
                <label className="block text-xs font-semibold text-text mb-1">
                  Employee-Facing Explanation (Required)
                </label>
                <textarea
                  value={reviewExplanation}
                  onChange={(e) => setReviewExplanation(e.target.value)}
                  placeholder="Explain the warning reason that will be displayed to the employee on their mobile app..."
                  rows={3}
                  className="w-full rounded-lg border border-line bg-raised p-2.5 text-xs text-text placeholder-dim focus:border-brand focus:outline-none"
                />
              </div>
            )}

            <div className="mb-5">
              <label className="block text-xs font-semibold text-text mb-1">
                Internal HR / Audit Note (Required)
              </label>
              <textarea
                value={reviewNotes}
                onChange={(e) => setReviewNotes(e.target.value)}
                placeholder={
                  triggerAction === 'WAIVE'
                    ? 'Explain why this trigger is being waived (e.g. transport disruption, authorised exception)...'
                    : 'Internal decision notes for the permanent audit trail...'
                }
                rows={3}
                className="w-full rounded-lg border border-line bg-raised p-2.5 text-xs text-text placeholder-dim focus:border-brand focus:outline-none"
              />
            </div>

            <div className="flex justify-end gap-2">
              <Button
                onClick={() => {
                  setSelectedTrigger(null);
                  setTriggerAction(null);
                }}
                disabled={submitting}
              >
                Cancel
              </Button>
              <Button
                variant={triggerAction === 'CONFIRM' ? 'primary' : 'ghost'}
                onClick={handleReviewTrigger}
                disabled={submitting}
                className={
                  triggerAction === 'CONFIRM' ? 'bg-danger text-white hover:bg-danger/90' : ''
                }
              >
                {submitting
                  ? 'Submitting…'
                  : triggerAction === 'CONFIRM'
                  ? 'Confirm & Issue Warning'
                  : 'Waive Trigger'}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Direct Issue Warning Modal */}
      {showIssueModal && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-black/70 p-6">
          <div className="w-full max-w-md rounded-2xl border border-line bg-surface p-6">
            <h2 className="text-base font-bold text-text">Issue Formal Warning (Spec 21.3)</h2>
            <p className="mt-1 text-xs text-muted">
              Issue a formal disciplinary warning directly to an employee record.
            </p>

            <div className="my-4 space-y-3">
              <div>
                <label className="block text-xs font-semibold text-text mb-1">Select Employee</label>
                <select
                  value={issueEmployeeId}
                  onChange={(e) => setIssueEmployeeId(e.target.value)}
                  className="w-full rounded-lg border border-line bg-raised p-2 text-xs text-text focus:border-brand focus:outline-none"
                >
                  <option value="">-- Choose Employee --</option>
                  {(board?.employees || []).map((e) => (
                    <option key={e.employeeId} value={e.employeeId}>
                      {e.employeeName} ({e.role}) - {e.bandLabel}
                    </option>
                  ))}
                </select>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-xs font-semibold text-text mb-1">Warning Level</label>
                  <select
                    value={issueLevel}
                    onChange={(e) => setIssueLevel(e.target.value)}
                    className="w-full rounded-lg border border-line bg-raised p-2 text-xs text-text focus:border-brand focus:outline-none"
                  >
                    <option value="INFORMAL_NOTICE">Informal Notice</option>
                    <option value="FIRST_WRITTEN">First Written</option>
                    <option value="FINAL_WRITTEN">Final Written</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-text mb-1">Warning Type</label>
                  <select
                    value={issueType}
                    onChange={(e) => setIssueType(e.target.value)}
                    className="w-full rounded-lg border border-line bg-raised p-2 text-xs text-text focus:border-brand focus:outline-none"
                  >
                    <option value="LATENESS">Lateness</option>
                    <option value="CONDUCT">Conduct</option>
                    <option value="PERFORMANCE">Performance</option>
                    <option value="OTHER">Other</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-text mb-1">
                  Explanation (Visible to Employee)
                </label>
                <textarea
                  value={issueExplanation}
                  onChange={(e) => setIssueExplanation(e.target.value)}
                  placeholder="Provide clear reasons and expectations for improvement..."
                  rows={3}
                  className="w-full rounded-lg border border-line bg-raised p-2.5 text-xs text-text placeholder-dim focus:border-brand focus:outline-none"
                />
              </div>
            </div>

            <div className="flex justify-end gap-2">
              <Button onClick={() => setShowIssueModal(false)} disabled={submitting}>
                Cancel
              </Button>
              <Button variant="primary" onClick={handleIssueWarning} disabled={submitting}>
                {submitting ? 'Issuing…' : 'Issue Formal Warning'}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Withdraw Warning Modal */}
      {selectedWithdrawWarning && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-black/70 p-6">
          <div className="w-full max-w-md rounded-2xl border border-line bg-surface p-6">
            <h2 className="text-base font-bold text-text">Withdraw Formal Warning</h2>
            <p className="mt-1 text-xs text-muted">
              {selectedWithdrawWarning.employeeName} · {selectedWithdrawWarning.levelLabel}
            </p>

            <div className="my-4 rounded-lg bg-raised p-3 text-xs">
              <div className="text-dim">Original Explanation:</div>
              <div className="mt-0.5 text-text font-medium">
                {selectedWithdrawWarning.explanation}
              </div>
            </div>

            <div className="mb-5">
              <label className="block text-xs font-semibold text-text mb-1">
                Reason for Withdrawal (Required for Audit Trail)
              </label>
              <textarea
                value={withdrawReason}
                onChange={(e) => setWithdrawReason(e.target.value)}
                placeholder="Explain why this warning is being withdrawn (e.g. overturned on appeal, administrative correction)..."
                rows={3}
                className="w-full rounded-lg border border-line bg-raised p-2.5 text-xs text-text placeholder-dim focus:border-brand focus:outline-none"
              />
              <span className="text-[11px] text-muted mt-1 block">
                A withdrawn warning stops counting toward future escalation sequences.
              </span>
            </div>

            <div className="flex justify-end gap-2">
              <Button onClick={() => setSelectedWithdrawWarning(null)} disabled={submitting}>
                Cancel
              </Button>
              <Button
                variant="ghost"
                onClick={handleWithdrawWarning}
                disabled={submitting}
                className="bg-danger text-white hover:bg-danger/90"
              >
                {submitting ? 'Withdrawing…' : 'Confirm Withdrawal'}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Lateness Breakdown & Dates Popup Modal */}
      {selectedLatenessEmp && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-black/75 backdrop-blur-xs p-4 sm:p-6 overflow-y-auto">
          <div className="w-full max-w-2xl rounded-2xl border border-line bg-surface p-6 shadow-2xl animate-in fade-in zoom-in-95 duration-150 my-auto">
            {/* Header */}
            <div className="flex items-start justify-between gap-4 pb-4 border-b border-line">
              <div className="flex items-center gap-3">
                <div className="h-10 w-10 rounded-xl bg-brand/10 border border-brand/20 flex items-center justify-center text-brand shrink-0">
                  <ClockIcon className="w-5 h-5" />
                </div>
                <div>
                  <div className="flex items-center gap-2 flex-wrap">
                    <h2 className="text-base font-bold text-text">
                      {selectedLatenessEmp.employeeName}
                    </h2>
                    <Badge
                      tone={
                        selectedLatenessEmp.band === 'GREEN'
                          ? 'brand'
                          : selectedLatenessEmp.band === 'AMBER'
                          ? 'warn'
                          : 'danger'
                      }
                    >
                      {selectedLatenessEmp.bandLabel}
                    </Badge>
                  </div>
                  <p className="text-xs text-muted mt-0.5">
                    {selectedLatenessEmp.role}
                    {selectedLatenessEmp.employeeNumber ? ` · ID: ${selectedLatenessEmp.employeeNumber}` : ''}
                  </p>
                </div>
              </div>
              <button
                onClick={() => {
                  setSelectedLatenessEmp(null);
                  setLatenessData(null);
                }}
                className="text-muted hover:text-text p-1.5 rounded-lg hover:bg-white/[0.06] transition-colors"
                title="Close"
              >
                <XIcon className="w-5 h-5" />
              </button>
            </div>

            {/* Quick Metrics Bar */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 my-4">
              <div className="rounded-xl border border-line bg-raised/50 p-3">
                <div className="text-[11px] font-semibold text-muted">Lateness Standing</div>
                <div className="mt-1 flex items-baseline gap-1">
                  <span
                    className={`text-xl font-black ${
                      (selectedLatenessEmp.lateOccurrences ?? 0) > (selectedLatenessEmp.allowed ?? 3)
                        ? 'text-danger'
                        : (selectedLatenessEmp.lateOccurrences ?? 0) > 0
                        ? 'text-warn'
                        : 'text-text'
                    }`}
                  >
                    {selectedLatenessEmp.lateOccurrences ?? 0}
                  </span>
                  <span className="text-xs text-dim">/ {selectedLatenessEmp.allowed ?? 3} allowed</span>
                </div>
                <div className="mt-1 text-[10px] text-muted font-medium">
                  {(selectedLatenessEmp.lateOccurrences ?? 0) > (selectedLatenessEmp.allowed ?? 3) ? (
                    <span className="text-danger font-semibold">Exceeds Allowance</span>
                  ) : (selectedLatenessEmp.lateOccurrences ?? 0) === (selectedLatenessEmp.allowed ?? 3) ? (
                    <span className="text-warn font-semibold">At Allowance Limit</span>
                  ) : (
                    <span className="text-muted">
                      {Math.max(0, (selectedLatenessEmp.allowed ?? 3) - (selectedLatenessEmp.lateOccurrences ?? 0))} remaining
                    </span>
                  )}
                </div>
              </div>

              <div className="rounded-xl border border-line bg-raised/50 p-3">
                <div className="text-[11px] font-semibold text-muted">Total Time Late</div>
                <div className="mt-1 text-xl font-black text-text">
                  {formatLateMinutes(
                    (latenessData?.occurrences || []).reduce((acc, o) => acc + (o.lateMinutes || 0), 0)
                  )}
                </div>
                <div className="mt-1 text-[10px] text-muted">
                  Across {latenessData?.occurrences?.length ?? selectedLatenessEmp.lateOccurrences ?? 0} event{(latenessData?.occurrences?.length ?? selectedLatenessEmp.lateOccurrences ?? 0) === 1 ? '' : 's'}
                </div>
              </div>

              <div className="rounded-xl border border-line bg-raised/50 p-3">
                <div className="text-[11px] font-semibold text-muted">Monitoring Period</div>
                <div className="mt-1 text-xs font-bold text-text truncate">
                  {latenessData?.periodFrom && latenessData?.periodTo
                    ? `${latenessData.periodFrom.slice(5)} to ${latenessData.periodTo.slice(5)}`
                    : 'Current Month'}
                </div>
                <div className="mt-1 text-[10px] text-muted">
                  {latenessData?.periodType || 'Monthly'} cycle
                </div>
              </div>

              <div className="rounded-xl border border-line bg-raised/50 p-3">
                <div className="text-[11px] font-semibold text-muted">Triage Status</div>
                <div className="mt-1 text-xs font-bold truncate">
                  {selectedLatenessEmp.pendingReview ? (
                    <span className="text-warn flex items-center gap-1">
                      <span className="h-1.5 w-1.5 rounded-full bg-warn animate-pulse" />
                      Pending HR Review
                    </span>
                  ) : (selectedLatenessEmp.lateOccurrences ?? 0) > (selectedLatenessEmp.allowed ?? 3) ? (
                    <span className="text-danger">Referred to HR</span>
                  ) : (
                    <span className="text-brand">Within Policy</span>
                  )}
                </div>
                <div className="mt-1 text-[10px] text-muted truncate">
                  Next: {selectedLatenessEmp.nextLevelIfConfirmed || 'None'}
                </div>
              </div>
            </div>

            {/* Policy Info / Referral Banner */}
            {(selectedLatenessEmp.lateOccurrences ?? 0) > (selectedLatenessEmp.allowed ?? 3) && (
              <div className="mb-4 rounded-xl border border-danger/30 bg-danger-dim/20 p-3 text-xs flex items-start gap-2.5">
                <AlertTriangleIcon className="w-4 h-4 text-danger shrink-0 mt-0.5" />
                <div>
                  <div className="font-semibold text-danger">Disciplinary Policy Threshold Exceeded</div>
                  <div className="text-muted text-[11px] mt-0.5 leading-relaxed">
                    This employee has logged {selectedLatenessEmp.lateOccurrences} late arrivals (company policy allows {selectedLatenessEmp.allowed ?? 3} per cycle).
                    Occurrences 4 and above automatically escalate to HR triage for formal review.
                  </div>
                </div>
              </div>
            )}

            {/* Occurrences List Header */}
            <div className="mb-2 flex items-center justify-between">
              <h3 className="text-xs font-bold uppercase tracking-wider text-muted">
                Late Occurrences Breakdown ({latenessData?.occurrences?.length ?? 0})
              </h3>
              <span className="text-[11px] text-dim">
                Threshold: &gt; {selectedLatenessEmp.allowed ?? 3} allowed
              </span>
            </div>

            {/* Table of Occurrences */}
            {latenessLoading && !latenessData ? (
              <div className="py-8 text-center text-xs text-muted">
                <div className="inline-block h-5 w-5 animate-spin rounded-full border-2 border-brand border-t-transparent mb-2" />
                <p>Loading lateness history…</p>
              </div>
            ) : !latenessData?.occurrences || latenessData.occurrences.length === 0 ? (
              <div className="rounded-xl border border-line bg-raised/30 p-8 text-center">
                <ClockIcon className="mx-auto h-8 w-8 text-dim mb-2" />
                <p className="text-xs font-semibold text-text">No Late Occurrences Recorded</p>
                <p className="text-[11px] text-muted mt-1">
                  This employee has had 0 late clock-ins during this monitoring period.
                </p>
              </div>
            ) : (
              <div className="max-h-64 overflow-y-auto rounded-xl border border-line bg-raised/30">
                <table className="w-full text-left text-xs">
                  <thead className="sticky top-0 bg-surface/95 backdrop-blur-xs border-b border-line text-[11px] text-muted">
                    <tr>
                      <th className="px-3 py-2 font-semibold">#</th>
                      <th className="px-3 py-2 font-semibold">Date</th>
                      <th className="px-3 py-2 font-semibold">Shift Start</th>
                      <th className="px-3 py-2 font-semibold">First Clock-In</th>
                      <th className="px-3 py-2 font-semibold">Minutes Late</th>
                      <th className="px-3 py-2 font-semibold">Worked</th>
                      <th className="px-3 py-2 font-semibold text-right">Policy Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line/60">
                    {latenessData.occurrences.map((occ) => {
                      const isOver = occ.exceedsThreshold || occ.index > (selectedLatenessEmp.allowed ?? 3);
                      return (
                        <tr
                          key={occ.date + occ.index}
                          className={`hover:bg-white/[0.02] transition-colors ${
                            isOver ? 'bg-danger-dim/10' : ''
                          }`}
                        >
                          <td className="px-3 py-2.5 font-bold text-dim align-middle">
                            #{occ.index}
                          </td>
                          <td className="px-3 py-2.5 align-middle">
                            <div className="font-semibold text-text">
                              {formatFullDate(occ.date)}
                            </div>
                            <div className="text-[10px] text-dim">{occ.date}</div>
                          </td>
                          <td className="px-3 py-2.5 text-muted align-middle">
                            {occ.scheduledStart || '09:00'}
                          </td>
                          <td className="px-3 py-2.5 align-middle">
                            <span className="font-semibold text-text">
                              {occ.firstClockIn || '—'}
                            </span>
                          </td>
                          <td className="px-3 py-2.5 align-middle">
                            <span
                              className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold ${
                                isOver
                                  ? 'bg-danger/15 text-danger border border-danger/30'
                                  : 'bg-warn/15 text-warn border border-warn/30'
                              }`}
                            >
                              +{occ.lateMinutes}m late
                              {occ.lateMinutes >= 60 ? ` (${formatLateMinutes(occ.lateMinutes)})` : ''}
                            </span>
                          </td>
                          <td className="px-3 py-2.5 text-muted align-middle">
                            {occ.workedMinutes > 0 ? formatLateMinutes(occ.workedMinutes) : '—'}
                          </td>
                          <td className="px-3 py-2.5 text-right align-middle">
                            {isOver ? (
                              <span className="inline-block text-[10px] font-bold text-danger bg-danger/10 px-2 py-0.5 rounded border border-danger/25">
                                Referral Triggered
                              </span>
                            ) : (
                              <span className="inline-block text-[10px] font-semibold text-dim bg-raised px-2 py-0.5 rounded border border-line">
                                Allowed ({occ.index} of {selectedLatenessEmp.allowed ?? 3})
                              </span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {/* Modal Actions */}
            <div className="mt-5 pt-4 border-t border-line flex items-center justify-between">
              <div className="text-[11px] text-muted">
                {selectedLatenessEmp.activeWarnings > 0 ? (
                  <span className="text-danger font-semibold">
                    {selectedLatenessEmp.activeWarnings} active formal warning(s) on file
                  </span>
                ) : (
                  <span>No active formal warnings on file</span>
                )}
              </div>
              <div className="flex items-center gap-2">
                <Button
                  onClick={() => {
                    setSelectedLatenessEmp(null);
                    setLatenessData(null);
                  }}
                >
                  Close
                </Button>
                <Button
                  variant="primary"
                  onClick={() => {
                    const emp = selectedLatenessEmp;
                    setSelectedLatenessEmp(null);
                    setLatenessData(null);
                    setIssueEmployeeId(emp.employeeId);
                    setIssueLevel(resolveWarningLevel(emp));
                    setIssueType('LATENESS');
                    setIssueExplanation(
                      `Accumulated ${emp.lateOccurrences ?? 0} late arrivals in the current monitoring period exceeding the allowed policy threshold of ${emp.allowed ?? 3}.`
                    );
                    setShowIssueModal(true);
                  }}
                  className="bg-brand text-white"
                >
                  Issue Formal Warning
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}
    </Panel>
  );
}
