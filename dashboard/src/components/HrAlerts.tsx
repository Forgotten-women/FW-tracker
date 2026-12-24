'use client';

// The Advanced HR alert board. Spec sections 20.2 and 21.
//
// Every notification card is clickable and opens a dedicated HR Action Popup
// tailored to that alert (confirm/extend probation, extend/renew employment
// contract or convert to open-ended, add probation check, update/archive
// expiring documents, complete/reschedule performance reviews, end employment,
// or snooze/dismiss).

import { useCallback, useEffect, useState } from 'react';

import { api } from '@/lib/api';
import type { HrAlert, HrAlerts, AlertSeverity } from '@/lib/types';
import { Button, Empty, Panel } from './primitives';
import { XIcon } from './icons';
import { EmploymentStatusModal } from './EmploymentStatusModal';

// Colour SUPPLEMENTS the words, per spec 21 - the label is always present, so
// colour is never the only signal.
const SEVERITY: Record<AlertSeverity, { label: string; tone: string; cardHover: string }> = {
  overdue: {
    label: 'Overdue',
    tone: 'border-danger bg-danger-dim text-danger',
    cardHover: 'border-danger/35 hover:border-danger/60',
  },
  urgent: {
    label: 'Due soon',
    tone: 'border-warn bg-warn-dim text-warn',
    cardHover: 'border-warn/35 hover:border-warn/60',
  },
  warning: {
    label: 'Upcoming',
    tone: 'border-line-strong bg-raised text-text-secondary',
    cardHover: 'border-line hover:border-indigo-400/50',
  },
};

const TYPE_LABEL: Record<HrAlert['type'], string> = {
  CONTRACT_EXPIRY: 'Contract',
  PROBATION_REVIEW: 'Probation',
  DOCUMENT_EXPIRY: 'Document',
  PERFORMANCE_REVIEW: 'Review',
};

function todayKey(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function addMonthsToDate(baseIso: string, months: number): string {
  const base = /^\d{4}-\d{2}-\d{2}$/.test(baseIso) ? baseIso : todayKey();
  const d = new Date(`${base}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.toISOString().slice(0, 10);
}

function addDaysToDate(baseIso: string, days: number): string {
  const base = /^\d{4}-\d{2}-\d{2}$/.test(baseIso) ? baseIso : todayKey();
  const d = new Date(`${base}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function targetIdFromAlert(a: HrAlert): string {
  if (a.targetId) return a.targetId;
  const idx = a.key.indexOf(':');
  return idx >= 0 ? a.key.slice(idx + 1) : a.key;
}

function whenText(days: number): string {
  if (days < 0) return `${Math.abs(days)} day${Math.abs(days) === 1 ? '' : 's'} overdue`;
  if (days === 0) return 'due today';
  return `in ${days} day${days === 1 ? '' : 's'}`;
}

type ModalActionTab =
  | 'PROBATION_CONFIRM'
  | 'PROBATION_EXTEND'
  | 'CONTRACT_RENEW'
  | 'DOCUMENT_EXTEND'
  | 'DOCUMENT_ARCHIVE'
  | 'REVIEW_COMPLETE'
  | 'REVIEW_RESCHEDULE'
  | 'END_EMPLOYMENT'
  | 'DISMISS';

function defaultTabFor(a: HrAlert): ModalActionTab {
  switch (a.type) {
    case 'PROBATION_REVIEW':
      return 'PROBATION_CONFIRM';
    case 'CONTRACT_EXPIRY':
      return 'CONTRACT_RENEW';
    case 'DOCUMENT_EXPIRY':
      return 'DOCUMENT_EXTEND';
    case 'PERFORMANCE_REVIEW':
      return 'REVIEW_COMPLETE';
  }
}

export function HrAlertsPanel({ focusSignal }: { focusSignal?: number } = {}) {
  const [data, setData] = useState<HrAlerts | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [activeAlert, setActiveAlert] = useState<HrAlert | null>(null);
  // End employment (contract / probation): opens 2-step Review & Confirm modal.
  const [ending, setEnding] = useState<HrAlert | null>(null);
  const [actionNote, setActionNote] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await api.hrAlerts());
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load HR alerts');
    }
  }, []);

  useEffect(() => {
    const initial = setTimeout(() => void load(), 0);
    const id = setInterval(() => {
      if (!document.hidden) void load();
    }, 5 * 60 * 1000);
    return () => {
      clearTimeout(initial);
      clearInterval(id);
    };
  }, [load]);

  // Arriving from an HR-alert notification: bring this card into view.
  useEffect(() => {
    if (focusSignal === undefined) return;
    const t = setTimeout(
      () => document.getElementById('hr-alerts')?.scrollIntoView({ behavior: 'smooth', block: 'start' }),
      50,
    );
    return () => clearTimeout(t);
  }, [focusSignal]);

  const note = data
    ? `${data.summary.total} open${data.summary.overdue ? ` · ${data.summary.overdue} overdue` : ''}`
    : undefined;

  return (
    <div id="hr-alerts" className="scroll-mt-4">
      <Panel title="Advanced HR" note={note}>
        {error && <p className="mb-3 text-xs text-danger">{error}</p>}

        {actionNote && (
          <div
            role="status"
            className="mb-3 flex items-center justify-between gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300"
          >
            <span>{actionNote}</span>
            <button
              type="button"
              onClick={() => setActionNote(null)}
              className="shrink-0 rounded p-0.5 text-emerald-300/70 hover:text-emerald-200 cursor-pointer"
              aria-label="Dismiss message"
            >
              <XIcon className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {!data ? (
          <Empty>Loading…</Empty>
        ) : data.alerts.length === 0 ? (
          <Empty>No contract, probation, document or review dates coming due.</Empty>
        ) : (
          <ul className="flex flex-col gap-2.5">
            {data.alerts.map((a) => {
              const sev = SEVERITY[a.severity];
              return (
                <li key={a.key} className="min-w-0">
                  <button
                    type="button"
                    onClick={() => {
                      setActionNote(null);
                      setActiveAlert(a);
                    }}
                    className={`group w-full text-left rounded-xl border bg-raised hover:bg-raised-hover px-3.5 py-2.5 transition-all cursor-pointer focus:outline-none focus:ring-2 focus:ring-indigo-500/50 ${sev.cardHover}`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                        <span className={`rounded-md border px-1.5 py-0.5 text-[10px] font-bold ${sev.tone}`}>
                          {sev.label}
                        </span>
                        <span className="rounded-md border border-line bg-surface px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-muted">
                          {TYPE_LABEL[a.type]}
                        </span>
                        {a.employeeNumber && (
                          <span className="rounded-md bg-indigo-500/15 px-1.5 py-0.5 font-mono text-[10px] font-bold text-indigo-400 border border-indigo-500/25">
                            {a.employeeNumber}
                          </span>
                        )}
                      </div>
                      <span className="shrink-0 inline-flex items-center gap-1 rounded-lg border border-line-strong bg-surface px-2 py-0.5 text-[11px] font-semibold text-text-secondary group-hover:border-indigo-400/50 group-hover:text-text transition-colors">
                        Manage
                        <span aria-hidden="true" className="transition-transform group-hover:translate-x-0.5">→</span>
                      </span>
                    </div>

                    <div className="mt-1.5 flex items-baseline justify-between gap-2 min-w-0">
                      <span className="truncate text-sm font-bold text-text">{a.employeeName}</span>
                      {a.employeeRole && (
                        <span className="truncate text-[11px] text-dim max-w-[45%]">{a.employeeRole}</span>
                      )}
                    </div>

                    <p className="mt-0.5 text-xs text-muted">
                      {a.detail} · <span className="font-medium text-text-secondary">{whenText(a.daysUntil)}</span>
                    </p>
                  </button>
                </li>
              );
            })}
          </ul>
        )}

        {activeAlert && (
          <HrAlertActionModal
            alert={activeAlert}
            onClose={() => setActiveAlert(null)}
            onCompleted={(msg) => {
              setActiveAlert(null);
              setActionNote(msg);
              void load();
            }}
            onRequestEndEmployment={(a) => {
              setActiveAlert(null);
              setEnding(a);
            }}
          />
        )}

        {ending && (
          <EmploymentStatusModal
            employeeId={ending.employeeId}
            employeeName={ending.employeeName}
            employeeNumber={ending.employeeNumber}
            startDate={ending.startDate}
            mode="FORMER"
            defaultFinalDate={/^\d{4}-\d{2}-\d{2}$/.test(String(ending.value || '')) ? String(ending.value) : null}
            onClose={() => setEnding(null)}
            onDone={(message) => {
              setEnding(null);
              setActionNote(`${ending.employeeName}: ${message}`);
              void load();
            }}
          />
        )}
      </Panel>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Clickable Notification Action Popup Modal
// ---------------------------------------------------------------------------

function HrAlertActionModal({
  alert,
  onClose,
  onCompleted,
  onRequestEndEmployment,
}: {
  alert: HrAlert;
  onClose: () => void;
  onCompleted: (message: string) => void;
  onRequestEndEmployment: (alert: HrAlert) => void;
}) {
  const [tab, setTab] = useState<ModalActionTab>(() => defaultTabFor(alert));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  // Probation Confirm state
  const [confirmType, setConfirmType] = useState<string>(
    alert.employmentType && alert.employmentType !== 'Probationary' ? alert.employmentType : 'Permanent',
  );
  const [noticeDays, setNoticeDays] = useState<string>(
    String(alert.noticePeriodDays && alert.noticePeriodDays >= 30 ? alert.noticePeriodDays : 30),
  );
  const [alsoUpdateContractOnConfirm, setAlsoUpdateContractOnConfirm] = useState(false);
  const [confirmOpenEnded, setConfirmOpenEnded] = useState(false);
  const [confirmContractEnd, setConfirmContractEnd] = useState<string>(() =>
    addMonthsToDate(alert.contractEndDate || alert.value, 12),
  );

  // Probation Extend state
  const probAnchor = alert.value && alert.value > todayKey() ? alert.value : todayKey();
  const [newProbationDate, setNewProbationDate] = useState<string>(() => addMonthsToDate(probAnchor, 1));
  const [alsoExtendContractOnProb, setAlsoExtendContractOnProb] = useState(false);
  const [probContractEnd, setProbContractEnd] = useState<string>(() =>
    addMonthsToDate(alert.contractEndDate || probAnchor, 3),
  );

  // Contract Renew / Extend state
  const contractAnchor = alert.value && alert.value > todayKey() ? alert.value : todayKey();
  const [renewEnd, setRenewEnd] = useState<string>(() => addMonthsToDate(contractAnchor, 12));
  const [openEnded, setOpenEnded] = useState(false);
  const [renewType, setRenewType] = useState<string>(alert.employmentType || 'Permanent');
  const [renewAddProbation, setRenewAddProbation] = useState(false);
  const [renewProbationDate, setRenewProbationDate] = useState<string>(() => addMonthsToDate(todayKey(), 3));

  // Document Expiry state
  const docAnchor = alert.value && alert.value > todayKey() ? alert.value : todayKey();
  const [newDocExpiry, setNewDocExpiry] = useState<string>(() => addMonthsToDate(docAnchor, 12));
  const [docNoExpiry, setDocNoExpiry] = useState(false);

  // Performance Review state
  const [reviewOutcome, setReviewOutcome] = useState<string>('Meets expectations');
  const [newReviewDue, setNewReviewDue] = useState<string>(() =>
    addMonthsToDate(alert.value && alert.value > todayKey() ? alert.value : todayKey(), 1),
  );

  // Shared attribution fields
  const [reason, setReason] = useState('');
  const [approvedBy, setApprovedBy] = useState('');
  const [dismissNote, setDismissNote] = useState('');

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  const switchTab = (next: ModalActionTab) => {
    setTab(next);
    setErr(null);
  };

  const sev = SEVERITY[alert.severity];
  const field =
    'mt-1 w-full rounded-xl border border-line bg-raised px-3 py-2 text-xs text-text placeholder:text-dim focus:border-indigo-500 focus:outline-none disabled:opacity-50';
  const chip = (active = false) =>
    `rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition cursor-pointer ${
      active
        ? 'border-indigo-500 bg-indigo-500/20 text-indigo-300'
        : 'border-line bg-raised text-text-secondary hover:border-indigo-400/50 hover:text-text'
    }`;

  const tabs: { id: ModalActionTab; label: string }[] = (() => {
    switch (alert.type) {
      case 'PROBATION_REVIEW':
        return [
          { id: 'PROBATION_CONFIRM', label: 'Confirm Employment' },
          { id: 'PROBATION_EXTEND', label: 'Extend Probation' },
          { id: 'END_EMPLOYMENT', label: 'End Employment' },
          { id: 'DISMISS', label: 'Dismiss' },
        ];
      case 'CONTRACT_EXPIRY':
        return [
          { id: 'CONTRACT_RENEW', label: 'Extend / Renew Contract' },
          { id: 'END_EMPLOYMENT', label: 'End Employment' },
          { id: 'DISMISS', label: 'Dismiss' },
        ];
      case 'DOCUMENT_EXPIRY':
        return [
          { id: 'DOCUMENT_EXTEND', label: 'Extend Expiry Date' },
          { id: 'DOCUMENT_ARCHIVE', label: 'Archive Document' },
          { id: 'DISMISS', label: 'Dismiss' },
        ];
      case 'PERFORMANCE_REVIEW':
        return [
          { id: 'REVIEW_COMPLETE', label: 'Complete Review' },
          { id: 'REVIEW_RESCHEDULE', label: 'Extend / Reschedule' },
          { id: 'DISMISS', label: 'Dismiss' },
        ];
    }
  })();

  const handleConfirmProbation = async () => {
    if (!reason.trim()) {
      setErr('Please enter a reason or review note (e.g. "Completed 6-month probation successfully").');
      return;
    }
    if (alsoUpdateContractOnConfirm && !confirmOpenEnded && !confirmContractEnd) {
      setErr('Choose a new contract end date or tick "No end date (open-ended)".');
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      const res = await api.decideProbation(alert.employeeId, {
        action: 'CONFIRM',
        employmentType: confirmType,
        noticePeriodDays: noticeDays ? parseInt(noticeDays, 10) : 30,
        updateContractEnd: alsoUpdateContractOnConfirm,
        contractEndDate: alsoUpdateContractOnConfirm ? (confirmOpenEnded ? null : confirmContractEnd) : null,
        reason: reason.trim(),
        approvedBy: approvedBy.trim() || null,
      });
      onCompleted(res.message || `${alert.employeeName}: Probation confirmed — now an Active employee.`);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not confirm probation.');
    } finally {
      setBusy(false);
    }
  };

  const handleExtendProbation = async () => {
    if (!newProbationDate) {
      setErr('Choose the new extended probation review date.');
      return;
    }
    if (alert.value && newProbationDate <= alert.value) {
      setErr(`The extended review date must be after ${alert.value}.`);
      return;
    }
    if (!reason.trim()) {
      setErr('Please enter a reason for extending the probation period.');
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      const res = await api.decideProbation(alert.employeeId, {
        action: 'EXTEND',
        newReviewDate: newProbationDate,
        updateContractEnd: alsoExtendContractOnProb,
        contractEndDate: alsoExtendContractOnProb ? probContractEnd : null,
        reason: reason.trim(),
        approvedBy: approvedBy.trim() || null,
      });
      onCompleted(res.message || `${alert.employeeName}: Probation extended to ${newProbationDate}.`);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not extend probation.');
    } finally {
      setBusy(false);
    }
  };

  const handleRenewContract = async () => {
    if (!openEnded && !renewEnd) {
      setErr('Choose a new contract end date, or tick "Open-ended / Permanent (No end date)".');
      return;
    }
    if (!openEnded && alert.value && renewEnd <= alert.value) {
      setErr(`The new contract end date must be after ${alert.value}.`);
      return;
    }
    if (renewAddProbation && !renewProbationDate) {
      setErr('Choose a probation review date for the new probation check.');
      return;
    }
    if (!reason.trim()) {
      setErr('Please enter a reason (e.g. "Extended employment contract for 1 year").');
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      await api.renewContract(alert.employeeId, openEnded ? null : renewEnd, reason.trim(), {
        employmentType: renewType || null,
        probationReviewDate: renewAddProbation ? renewProbationDate : undefined,
      });
      onCompleted(
        openEnded
          ? `${alert.employeeName}: Employment converted to open-ended (no expiry date).`
          : `${alert.employeeName}: Employment contract extended to ${renewEnd}.`,
      );
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not extend the contract.');
    } finally {
      setBusy(false);
    }
  };

  const handleUpdateDocument = async (action: 'EXTEND' | 'ARCHIVE') => {
    if (action === 'EXTEND' && !docNoExpiry && !newDocExpiry) {
      setErr('Choose the updated expiry date, or tick "No expiry date".');
      return;
    }
    if (!reason.trim()) {
      setErr(
        action === 'ARCHIVE'
          ? 'Enter a reason for archiving this document.'
          : 'Enter a note explaining the updated expiry date.',
      );
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      await api.manageDocumentExpiry(targetIdFromAlert(alert), {
        action,
        expiryDate: action === 'EXTEND' ? (docNoExpiry ? null : newDocExpiry) : null,
        note: reason.trim(),
      });
      onCompleted(
        action === 'ARCHIVE'
          ? `${alert.employeeName}: Archived ${alert.documentTitle || 'document'}.`
          : `${alert.employeeName}: Updated ${alert.documentTitle || 'document'} expiry${docNoExpiry ? ' (non-expiring)' : ` to ${newDocExpiry}`}.`,
      );
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not update document.');
    } finally {
      setBusy(false);
    }
  };

  const handleCompleteReview = async () => {
    if (!reviewOutcome.trim()) {
      setErr('Enter or select a review outcome.');
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      await api.completeHrReview(targetIdFromAlert(alert), {
        outcome: reviewOutcome.trim(),
        notes: reason.trim() || null,
      });
      onCompleted(`${alert.employeeName}: Performance review completed (${reviewOutcome.trim()}).`);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not complete review.');
    } finally {
      setBusy(false);
    }
  };

  const handleRescheduleReview = async () => {
    if (!newReviewDue) {
      setErr('Choose a new review due date.');
      return;
    }
    if (!reason.trim()) {
      setErr('Enter a reason for rescheduling this review.');
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      await api.rescheduleHrReview(targetIdFromAlert(alert), {
        dueDate: newReviewDue,
        notes: reason.trim(),
      });
      onCompleted(`${alert.employeeName}: Review rescheduled to ${newReviewDue}.`);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not reschedule review.');
    } finally {
      setBusy(false);
    }
  };

  const handleDismiss = async () => {
    setBusy(true);
    setErr(null);
    try {
      await api.dismissAlert(alert.key, alert.value, dismissNote.trim() || undefined);
      onCompleted(`${alert.employeeName}: Notification dismissed until ${alert.value} changes.`);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not dismiss notification.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[60] grid place-items-center bg-black/75 backdrop-blur-sm p-4 overflow-y-auto"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="hr-alert-modal-title"
        className="w-full max-w-xl rounded-2xl border border-line-strong bg-sheet shadow-2xl p-6 my-auto space-y-4"
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className={`rounded-md border px-2 py-0.5 text-[10px] font-bold ${sev.tone}`}>
                {sev.label}
              </span>
              <span className="rounded-md border border-line bg-raised px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-muted">
                {TYPE_LABEL[alert.type]}
              </span>
              {alert.employeeNumber && (
                <span className="rounded-md bg-indigo-500/15 px-2 py-0.5 font-mono text-[11px] font-bold text-indigo-400 border border-indigo-500/25">
                  {alert.employeeNumber}
                </span>
              )}
            </div>
            <h2 id="hr-alert-modal-title" className="mt-2 text-lg font-extrabold text-text">
              {alert.employeeName}
            </h2>
            <p className="text-xs text-muted">
              {alert.employeeRole ? `${alert.employeeRole} · ` : ''}
              {alert.detail} ({whenText(alert.daysUntil)})
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="p-1.5 rounded-lg text-muted hover:text-text hover:bg-raised cursor-pointer"
            aria-label="Close popup"
          >
            <XIcon className="h-4 w-4" />
          </button>
        </div>

        {/* Context Summary Strip */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 rounded-xl border border-line bg-raised p-3 text-xs">
          <div>
            <div className="text-[10px] uppercase tracking-wide text-dim">Joined</div>
            <div className="mt-0.5 font-mono font-semibold text-text">{alert.startDate || '—'}</div>
          </div>
          <div>
            <div className="text-[10px] uppercase tracking-wide text-dim">Terms / Status</div>
            <div className="mt-0.5 font-semibold text-text truncate">
              {alert.employmentType || alert.employmentStatus || 'Active'}
            </div>
          </div>
          <div>
            <div className="text-[10px] uppercase tracking-wide text-dim">
              {alert.type === 'PROBATION_REVIEW'
                ? 'Probation Due'
                : alert.type === 'CONTRACT_EXPIRY'
                ? 'Contract Ends'
                : alert.type === 'DOCUMENT_EXPIRY'
                ? 'Doc Expires'
                : 'Review Due'}
            </div>
            <div className="mt-0.5 font-mono font-semibold text-text">{alert.value}</div>
          </div>
          <div>
            <div className="text-[10px] uppercase tracking-wide text-dim">
              {alert.type === 'DOCUMENT_EXPIRY'
                ? 'Document'
                : alert.type === 'PERFORMANCE_REVIEW'
                ? 'Review Type'
                : 'Contract End'}
            </div>
            <div className="mt-0.5 font-mono font-semibold text-text truncate">
              {alert.type === 'DOCUMENT_EXPIRY'
                ? alert.documentType || 'Document'
                : alert.type === 'PERFORMANCE_REVIEW'
                ? alert.reviewType || 'GENERAL'
                : alert.contractEndDate || 'Open-ended'}
            </div>
          </div>
        </div>

        {/* Segmented Action Tabs */}
        <div className="flex flex-wrap gap-1.5 border-b border-line pb-3">
          {tabs.map((t) => {
            const active = tab === t.id;
            const isDanger = t.id === 'END_EMPLOYMENT';
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => switchTab(t.id)}
                disabled={busy}
                className={`rounded-xl px-3 py-1.5 text-xs font-bold transition cursor-pointer ${
                  active
                    ? isDanger
                      ? 'bg-danger text-on-accent shadow-sm'
                      : 'bg-accent-gradient text-on-accent shadow-accent'
                    : isDanger
                    ? 'border border-danger/30 bg-danger-dim text-danger hover:border-danger/60'
                    : 'border border-line bg-raised text-text-secondary hover:bg-raised-hover hover:text-text'
                }`}
              >
                {t.label}
              </button>
            );
          })}
        </div>

        {/* 1A. PROBATION: Confirm Permanent Employment */}
        {tab === 'PROBATION_CONFIRM' && (
          <div className="space-y-3 text-xs">
            <div className="rounded-xl border border-emerald-500/25 bg-emerald-500/10 p-3 text-emerald-300">
              Marks probation as <strong>Confirmed</strong>, sets status to <strong>Active</strong>, and closes this probation alert permanently.
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="block">
                <span className="font-semibold text-text">Confirmed Employment Type</span>
                <select value={confirmType} onChange={(e) => setConfirmType(e.target.value)} className={field}>
                  <option value="Permanent">Permanent</option>
                  <option value="Full-time">Full-time</option>
                  <option value="Part-time">Part-time</option>
                  <option value="Fixed-term">Fixed-term</option>
                </select>
              </label>
              <label className="block">
                <span className="font-semibold text-text">Notice Period (days)</span>
                <input
                  type="number"
                  min={0}
                  max={365}
                  value={noticeDays}
                  onChange={(e) => setNoticeDays(e.target.value)}
                  className={field}
                />
              </label>
            </div>

            <div className="rounded-xl border border-line bg-raised/60 p-3 space-y-2">
              <label className="flex items-center gap-2 font-semibold text-text cursor-pointer">
                <input
                  type="checkbox"
                  checked={alsoUpdateContractOnConfirm}
                  onChange={(e) => setAlsoUpdateContractOnConfirm(e.target.checked)}
                />
                Also extend or update contract end date (currently {alert.contractEndDate || 'open-ended'})
              </label>
              {alsoUpdateContractOnConfirm && (
                <div className="space-y-2 pt-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {[
                      { label: '+6 Months', m: 6 },
                      { label: '+1 Year', m: 12 },
                      { label: '+2 Years', m: 24 },
                    ].map((p) => {
                      const target = addMonthsToDate(alert.contractEndDate || todayKey(), p.m);
                      return (
                        <button
                          key={p.label}
                          type="button"
                          onClick={() => {
                            setConfirmOpenEnded(false);
                            setConfirmContractEnd(target);
                          }}
                          className={chip(!confirmOpenEnded && confirmContractEnd === target)}
                        >
                          {p.label}
                        </button>
                      );
                    })}
                    <button
                      type="button"
                      onClick={() => setConfirmOpenEnded((v) => !v)}
                      className={chip(confirmOpenEnded)}
                    >
                      Open-ended (No end date)
                    </button>
                  </div>
                  {!confirmOpenEnded && (
                    <input
                      type="date"
                      value={confirmContractEnd}
                      onChange={(e) => setConfirmContractEnd(e.target.value)}
                      className={field}
                    />
                  )}
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="block">
                <span className="font-semibold text-text">Approved by (optional)</span>
                <input
                  type="text"
                  value={approvedBy}
                  onChange={(e) => setApprovedBy(e.target.value)}
                  placeholder="HR / Manager name"
                  className={field}
                />
              </label>
              <label className="block">
                <span className="font-semibold text-text">Reason / Review Note *</span>
                <input
                  type="text"
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder="e.g. Passed 6-month probation review"
                  className={field}
                />
              </label>
            </div>

            {err && <p className="text-danger">{err}</p>}
            <div className="flex justify-end gap-2 pt-2 border-t border-line">
              <Button onClick={onClose} disabled={busy}>Cancel</Button>
              <Button variant="primary" onClick={handleConfirmProbation} disabled={busy}>
                {busy ? 'Confirming…' : 'Confirm Permanent Employment'}
              </Button>
            </div>
          </div>
        )}

        {/* 1B. PROBATION: Extend Probation Period */}
        {tab === 'PROBATION_EXTEND' && (
          <div className="space-y-3 text-xs">
            <div className="rounded-xl border border-amber-500/25 bg-amber-500/10 p-3 text-amber-300">
              Adds additional probation time and updates status to <strong>Probation extended</strong>. Advanced HR will automatically remind you 7 days before the new review date.
            </div>

            <div>
              <span className="font-semibold text-text block mb-1.5">Quick Extension Duration</span>
              <div className="flex flex-wrap gap-1.5">
                {[
                  { label: '+1 Month', d: addMonthsToDate(probAnchor, 1) },
                  { label: '+2 Months', d: addMonthsToDate(probAnchor, 2) },
                  { label: '+3 Months', d: addMonthsToDate(probAnchor, 3) },
                  { label: '+6 Months', d: addMonthsToDate(probAnchor, 6) },
                ].map((p) => (
                  <button
                    key={p.label}
                    type="button"
                    onClick={() => setNewProbationDate(p.d)}
                    className={chip(newProbationDate === p.d)}
                  >
                    {p.label} ({p.d})
                  </button>
                ))}
              </div>
            </div>

            <label className="block">
              <span className="font-semibold text-text">New Probation Review Date *</span>
              <input
                type="date"
                value={newProbationDate}
                min={alert.value}
                onChange={(e) => setNewProbationDate(e.target.value)}
                className={field}
              />
            </label>

            <div className="rounded-xl border border-line bg-raised/60 p-3 space-y-2">
              <label className="flex items-center gap-2 font-semibold text-text cursor-pointer">
                <input
                  type="checkbox"
                  checked={alsoExtendContractOnProb}
                  onChange={(e) => setAlsoExtendContractOnProb(e.target.checked)}
                />
                Also adjust contract end date (currently {alert.contractEndDate || 'open-ended'})
              </label>
              {alsoExtendContractOnProb && (
                <input
                  type="date"
                  value={probContractEnd}
                  onChange={(e) => setProbContractEnd(e.target.value)}
                  className={field}
                />
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="block">
                <span className="font-semibold text-text">Approved by (optional)</span>
                <input
                  type="text"
                  value={approvedBy}
                  onChange={(e) => setApprovedBy(e.target.value)}
                  placeholder="HR / Manager name"
                  className={field}
                />
              </label>
              <label className="block">
                <span className="font-semibold text-text">Reason for Extension *</span>
                <input
                  type="text"
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder="e.g. Extended probation by 2 months for KPI review"
                  className={field}
                />
              </label>
            </div>

            {err && <p className="text-danger">{err}</p>}
            <div className="flex justify-end gap-2 pt-2 border-t border-line">
              <Button onClick={onClose} disabled={busy}>Cancel</Button>
              <Button variant="primary" onClick={handleExtendProbation} disabled={busy}>
                {busy ? 'Saving…' : 'Save Probation Extension'}
              </Button>
            </div>
          </div>
        )}

        {/* 2. CONTRACT EXPIRY: Extend / Renew Employment */}
        {tab === 'CONTRACT_RENEW' && (
          <div className="space-y-3 text-xs">
            <div className="rounded-xl border border-indigo-500/25 bg-indigo-500/10 p-3 text-indigo-300">
              Payroll pays up to the contract end date. Extending the contract (or converting to open-ended) keeps the employee active on payroll seamlessly.
            </div>

            <div>
              <span className="font-semibold text-text block mb-1.5">Quick Extension Presets</span>
              <div className="flex flex-wrap gap-1.5">
                {[
                  { label: '+3 Months', d: addMonthsToDate(contractAnchor, 3) },
                  { label: '+6 Months', d: addMonthsToDate(contractAnchor, 6) },
                  { label: '+1 Year', d: addMonthsToDate(contractAnchor, 12) },
                  { label: '+2 Years', d: addMonthsToDate(contractAnchor, 24) },
                ].map((p) => (
                  <button
                    key={p.label}
                    type="button"
                    onClick={() => {
                      setOpenEnded(false);
                      setRenewEnd(p.d);
                    }}
                    className={chip(!openEnded && renewEnd === p.d)}
                  >
                    {p.label} ({p.d})
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => setOpenEnded((v) => !v)}
                  className={chip(openEnded)}
                >
                  Open-ended (No end date)
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="block">
                <span className="font-semibold text-text">New Contract End Date</span>
                <input
                  type="date"
                  value={renewEnd}
                  min={alert.value}
                  disabled={openEnded}
                  onChange={(e) => setRenewEnd(e.target.value)}
                  className={field}
                />
              </label>
              <label className="block">
                <span className="font-semibold text-text">Employment Type</span>
                <select value={renewType} onChange={(e) => setRenewType(e.target.value)} className={field}>
                  <option value="Permanent">Permanent</option>
                  <option value="Full-time">Full-time</option>
                  <option value="Fixed-term">Fixed-term</option>
                  <option value="Part-time">Part-time</option>
                  <option value="Contractor">Contractor</option>
                </select>
              </label>
            </div>

            <div className="rounded-xl border border-line bg-raised/60 p-3 space-y-2">
              <label className="flex items-center gap-2 font-semibold text-text cursor-pointer">
                <input
                  type="checkbox"
                  checked={renewAddProbation}
                  onChange={(e) => setRenewAddProbation(e.target.checked)}
                />
                Add a probation / review check period to this renewal
              </label>
              {renewAddProbation && (
                <div className="space-y-2 pt-1">
                  <div className="flex flex-wrap gap-1.5">
                    {[
                      { label: '1 Month', d: addMonthsToDate(todayKey(), 1) },
                      { label: '3 Months', d: addMonthsToDate(todayKey(), 3) },
                      { label: '6 Months', d: addMonthsToDate(todayKey(), 6) },
                    ].map((p) => (
                      <button
                        key={p.label}
                        type="button"
                        onClick={() => setRenewProbationDate(p.d)}
                        className={chip(renewProbationDate === p.d)}
                      >
                        {p.label} ({p.d})
                      </button>
                    ))}
                  </div>
                  <input
                    type="date"
                    value={renewProbationDate}
                    onChange={(e) => setRenewProbationDate(e.target.value)}
                    className={field}
                  />
                </div>
              )}
            </div>

            <label className="block">
              <span className="font-semibold text-text">Reason *</span>
              <input
                type="text"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="e.g. Renewed employment contract for 1 year"
                className={field}
              />
            </label>

            {err && <p className="text-danger">{err}</p>}
            <div className="flex justify-end gap-2 pt-2 border-t border-line">
              <Button onClick={onClose} disabled={busy}>Cancel</Button>
              <Button variant="primary" onClick={handleRenewContract} disabled={busy}>
                {busy ? 'Saving…' : 'Save Contract Extension'}
              </Button>
            </div>
          </div>
        )}

        {/* 3A. DOCUMENT EXPIRY: Extend Expiry Date */}
        {tab === 'DOCUMENT_EXTEND' && (
          <div className="space-y-3 text-xs">
            <div className="rounded-xl border border-line bg-raised p-3 text-muted">
              Update the expiry date for <strong className="text-text">{alert.documentTitle || alert.title}</strong> ({alert.documentType || 'KYC Document'}).
            </div>

            <div className="flex flex-wrap gap-1.5">
              {[
                { label: '+6 Months', d: addMonthsToDate(docAnchor, 6) },
                { label: '+1 Year', d: addMonthsToDate(docAnchor, 12) },
                { label: '+2 Years', d: addMonthsToDate(docAnchor, 24) },
                { label: '+5 Years', d: addMonthsToDate(docAnchor, 60) },
              ].map((p) => (
                <button
                  key={p.label}
                  type="button"
                  onClick={() => {
                    setDocNoExpiry(false);
                    setNewDocExpiry(p.d);
                  }}
                  className={chip(!docNoExpiry && newDocExpiry === p.d)}
                >
                  {p.label} ({p.d})
                </button>
              ))}
              <button type="button" onClick={() => setDocNoExpiry((v) => !v)} className={chip(docNoExpiry)}>
                No expiry date
              </button>
            </div>

            {!docNoExpiry && (
              <label className="block">
                <span className="font-semibold text-text">New Expiry Date *</span>
                <input
                  type="date"
                  value={newDocExpiry}
                  onChange={(e) => setNewDocExpiry(e.target.value)}
                  className={field}
                />
              </label>
            )}

            <label className="block">
              <span className="font-semibold text-text">Note / Reason *</span>
              <input
                type="text"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="e.g. Verified renewed ID document"
                className={field}
              />
            </label>

            {err && <p className="text-danger">{err}</p>}
            <div className="flex justify-end gap-2 pt-2 border-t border-line">
              <Button onClick={onClose} disabled={busy}>Cancel</Button>
              <Button variant="primary" onClick={() => handleUpdateDocument('EXTEND')} disabled={busy}>
                {busy ? 'Saving…' : 'Save Updated Expiry'}
              </Button>
            </div>
          </div>
        )}

        {/* 3B. DOCUMENT EXPIRY: Archive Document */}
        {tab === 'DOCUMENT_ARCHIVE' && (
          <div className="space-y-3 text-xs">
            <div className="rounded-xl border border-amber-500/25 bg-amber-500/10 p-3 text-amber-300">
              Archives <strong className="text-text">{alert.documentTitle || 'this document'}</strong> if it has been superseded by a newly uploaded document or is no longer required.
            </div>
            <label className="block">
              <span className="font-semibold text-text">Reason for Archiving *</span>
              <input
                type="text"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="e.g. Superseded by renewed CNIC uploaded to Document Vault"
                className={field}
              />
            </label>
            {err && <p className="text-danger">{err}</p>}
            <div className="flex justify-end gap-2 pt-2 border-t border-line">
              <Button onClick={onClose} disabled={busy}>Cancel</Button>
              <Button variant="primary" onClick={() => handleUpdateDocument('ARCHIVE')} disabled={busy}>
                {busy ? 'Archiving…' : 'Archive Document'}
              </Button>
            </div>
          </div>
        )}

        {/* 4A. PERFORMANCE REVIEW: Complete Review */}
        {tab === 'REVIEW_COMPLETE' && (
          <div className="space-y-3 text-xs">
            <div className="flex flex-wrap gap-1.5">
              {['Exceeds expectations', 'Meets expectations', 'Satisfactory', 'Needs improvement'].map((o) => (
                <button
                  key={o}
                  type="button"
                  onClick={() => setReviewOutcome(o)}
                  className={chip(reviewOutcome === o)}
                >
                  {o}
                </button>
              ))}
            </div>
            <label className="block">
              <span className="font-semibold text-text">Outcome *</span>
              <input
                type="text"
                value={reviewOutcome}
                onChange={(e) => setReviewOutcome(e.target.value)}
                className={field}
              />
            </label>
            <label className="block">
              <span className="font-semibold text-text">Review Notes</span>
              <textarea
                rows={2}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="Summary of review discussion and next goals"
                className={field}
              />
            </label>
            {err && <p className="text-danger">{err}</p>}
            <div className="flex justify-end gap-2 pt-2 border-t border-line">
              <Button onClick={onClose} disabled={busy}>Cancel</Button>
              <Button variant="primary" onClick={handleCompleteReview} disabled={busy}>
                {busy ? 'Completing…' : 'Complete Review'}
              </Button>
            </div>
          </div>
        )}

        {/* 4B. PERFORMANCE REVIEW: Reschedule / Extend Due Date */}
        {tab === 'REVIEW_RESCHEDULE' && (
          <div className="space-y-3 text-xs">
            <div className="flex flex-wrap gap-1.5">
              {[
                { label: '+1 Week', d: addDaysToDate(todayKey(), 7) },
                { label: '+2 Weeks', d: addDaysToDate(todayKey(), 14) },
                { label: '+1 Month', d: addMonthsToDate(todayKey(), 1) },
                { label: '+3 Months', d: addMonthsToDate(todayKey(), 3) },
              ].map((p) => (
                <button
                  key={p.label}
                  type="button"
                  onClick={() => setNewReviewDue(p.d)}
                  className={chip(newReviewDue === p.d)}
                >
                  {p.label} ({p.d})
                </button>
              ))}
            </div>
            <label className="block">
              <span className="font-semibold text-text">New Due Date *</span>
              <input
                type="date"
                value={newReviewDue}
                onChange={(e) => setNewReviewDue(e.target.value)}
                className={field}
              />
            </label>
            <label className="block">
              <span className="font-semibold text-text">Reason *</span>
              <input
                type="text"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="e.g. Rescheduled after project delivery"
                className={field}
              />
            </label>
            {err && <p className="text-danger">{err}</p>}
            <div className="flex justify-end gap-2 pt-2 border-t border-line">
              <Button onClick={onClose} disabled={busy}>Cancel</Button>
              <Button variant="primary" onClick={handleRescheduleReview} disabled={busy}>
                {busy ? 'Saving…' : 'Save New Due Date'}
              </Button>
            </div>
          </div>
        )}

        {/* SHARED: End Employment Handoff */}
        {tab === 'END_EMPLOYMENT' && (
          <div className="space-y-3 text-xs">
            <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3.5 text-rose-300 space-y-1">
              <div className="font-bold">Move {alert.employeeName} to Former Employees</div>
              <p className="text-[11px] text-rose-200/90">
                Opens the two-step <strong>Review &amp; Confirm</strong> departure flow where you set their confirmed final working day ({alert.value}), reason, and approver. All historical attendance, payroll, and leave records are preserved permanently.
              </p>
            </div>
            <div className="flex justify-end gap-2 pt-2 border-t border-line">
              <Button onClick={onClose}>Cancel</Button>
              <Button variant="danger" onClick={() => onRequestEndEmployment(alert)}>
                Continue to End Employment…
              </Button>
            </div>
          </div>
        )}

        {/* SHARED: Snooze / Dismiss */}
        {tab === 'DISMISS' && (
          <div className="space-y-3 text-xs">
            <div className="rounded-xl border border-line bg-raised p-3 text-muted">
              Hides this notification from the Advanced HR board while its date (<strong className="font-mono text-text">{alert.value}</strong>) remains unchanged. Note: dismissing does <em>not</em> confirm probation or renew a contract.
            </div>
            <label className="block">
              <span className="font-semibold text-text">Optional Note</span>
              <input
                type="text"
                value={dismissNote}
                onChange={(e) => setDismissNote(e.target.value)}
                placeholder="e.g. Under discussion with line manager"
                className={field}
              />
            </label>
            {err && <p className="text-danger">{err}</p>}
            <div className="flex justify-end gap-2 pt-2 border-t border-line">
              <Button onClick={onClose} disabled={busy}>Cancel</Button>
              <Button onClick={handleDismiss} disabled={busy}>
                {busy ? 'Dismissing…' : 'Dismiss Notification'}
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
