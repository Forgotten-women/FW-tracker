'use client';

import React, { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import type { DayBreaksInfo } from '@/lib/types';
import { CalendarIcon, CheckIcon, CoffeeIcon, PlusIcon, TimerIcon, TrashIcon, XIcon } from './icons';

interface ManualTimeModalProps {
  isOpen: boolean;
  onClose: () => void;
  employees: Array<{ id: string; name: string; role?: string }>;
  defaultEmployeeId?: string;
  defaultDate?: string;
  defaultMode?: 'TIME' | 'BREAK' | 'PERIOD_CREDIT' | 'DEFICIT_FIX';
  onSuccess?: () => void;
}

export function ManualTimeModal({
  isOpen,
  onClose,
  employees,
  defaultEmployeeId = '',
  defaultDate = new Date().toISOString().slice(0, 10),
  defaultMode = 'TIME',
  onSuccess,
}: ManualTimeModalProps) {
  const [mode, setMode] = useState<'TIME' | 'BREAK' | 'PERIOD_CREDIT' | 'DEFICIT_FIX'>(defaultMode);
  const [employeeId, setEmployeeId] = useState(defaultEmployeeId || (employees[0]?.id || ''));
  const [dateKey, setDateKey] = useState(defaultDate);
  const [minutes, setMinutes] = useState('15');
  const [breakAction, setBreakAction] = useState<'SET' | 'ADD'>('SET');
  const [breakMinutes, setBreakMinutes] = useState('30');
  const [useBreakWindow, setUseBreakWindow] = useState(false);
  const [breakStartTime, setBreakStartTime] = useState('13:00');
  const [breakEndTime, setBreakEndTime] = useState('13:30');
  const [creditReducedAsWorked, setCreditReducedAsWorked] = useState(true);
  const [dayBreakInfo, setDayBreakInfo] = useState<DayBreaksInfo | null>(null);
  const [loadingBreaks, setLoadingBreaks] = useState(false);

  const [periodStartDate, setPeriodStartDate] = useState(() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
  });
  const [periodEndDate, setPeriodEndDate] = useState(() => defaultDate);
  const [periodCreditMinutes, setPeriodCreditMinutes] = useState('60');
  const [reason, setReason] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Sync defaults whenever the modal opens for a specific employee / date / tab
  useEffect(() => {
    if (!isOpen) return;
    setMode(defaultMode);
    if (defaultEmployeeId) setEmployeeId(defaultEmployeeId);
    if (defaultDate) setDateKey(defaultDate);
    setError(null);
  }, [isOpen, defaultMode, defaultEmployeeId, defaultDate]);

  // Fetch existing break taken for the selected employee & date whenever in BREAK mode
  const activeEmpId = employeeId || defaultEmployeeId || employees[0]?.id || '';
  useEffect(() => {
    if (!isOpen || mode !== 'BREAK' || !activeEmpId || !dateKey) return;
    let cancelled = false;
    setLoadingBreaks(true);
    api
      .fetchEmployeeBreaksOnDate(activeEmpId, dateKey)
      .then((res) => {
        if (cancelled) return;
        setDayBreakInfo(res);
        setBreakAction('SET');
        if (res.breaks && res.breaks.length > 0) {
          setBreakMinutes(String(res.totalActualMinutes));
        } else {
          setBreakMinutes(String(res.permittedMinutes || 30));
        }
      })
      .catch(() => {
        if (!cancelled) setDayBreakInfo(null);
      })
      .finally(() => {
        if (!cancelled) setLoadingBreaks(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, mode, activeEmpId, dateKey]);

  if (!isOpen) return null;

  const isPeriod = mode === 'PERIOD_CREDIT' || mode === 'DEFICIT_FIX';
  const currentRecordedBreak = dayBreakInfo?.totalActualMinutes ?? 0;
  const parsedTargetBreak = parseInt(breakMinutes, 10);
  const isReducingBreak =
    mode === 'BREAK' &&
    breakAction === 'SET' &&
    !useBreakWindow &&
    !isNaN(parsedTargetBreak) &&
    currentRecordedBreak > 0 &&
    parsedTargetBreak < currentRecordedBreak;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const empTarget = activeEmpId;
    if (!empTarget) {
      setError('Please select an employee.');
      return;
    }

    if (!reason.trim()) {
      setError('An explanation / reason is required.');
      return;
    }

    setLoading(true);
    setError(null);

    try {
      if (mode === 'TIME') {
        const numMins = parseInt(minutes, 10);
        if (isNaN(numMins) || numMins === 0) {
          setError('Minutes must be a non-zero number.');
          setLoading(false);
          return;
        }
        await api.addManualAttendanceTime(empTarget, numMins, reason.trim(), dateKey);
      } else if (mode === 'BREAK') {
        if (useBreakWindow) {
          if (!breakStartTime || !breakEndTime) {
            setError('Please provide both break start and end times.');
            setLoading(false);
            return;
          }
          await api.addManualBreak({
            employeeId: empTarget,
            dateKey,
            startTime: breakStartTime,
            endTime: breakEndTime,
            action: breakAction,
            creditReducedAsWorked,
            reason: reason.trim(),
          });
        } else {
          const numBreakMins = parseInt(breakMinutes, 10);
          if (isNaN(numBreakMins) || numBreakMins < 0 || numBreakMins > 480) {
            setError('Break duration must be between 0 and 480 minutes.');
            setLoading(false);
            return;
          }
          if (breakAction === 'ADD' && numBreakMins <= 0) {
            setError('When adding an extra break, duration must be at least 1 minute (use "Set / Adjust Total Break" with 0 to clear a break).');
            setLoading(false);
            return;
          }
          await api.addManualBreak({
            employeeId: empTarget,
            dateKey,
            breakMinutes: numBreakMins,
            action: numBreakMins === 0 ? 'CLEAR' : breakAction,
            creditReducedAsWorked,
            reason: reason.trim(),
          });
        }
      } else {
        const numCreditMins = parseInt(periodCreditMinutes, 10);
        if (isNaN(numCreditMins) || numCreditMins <= 0) {
          setError(mode === 'DEFICIT_FIX' ? 'Deficit minutes must be a positive number.' : 'Credit minutes must be a positive number.');
          setLoading(false);
          return;
        }
        if (!periodStartDate || !periodEndDate) {
          setError('Please provide both period start and end dates.');
          setLoading(false);
          return;
        }
        if (periodStartDate > periodEndDate) {
          setError('Period start date must be before or equal to end date.');
          setLoading(false);
          return;
        }
        await api.addPeriodAdjustment({
          employeeId: empTarget,
          periodStart: periodStartDate,
          periodEnd: periodEndDate,
          creditMinutes: numCreditMins,
          reason: reason.trim(),
          kind: mode === 'DEFICIT_FIX' ? 'DEFICIT_FIX' : 'EXTRA_TIME',
        });
      }

      setLoading(false);
      onClose();
      if (onSuccess) onSuccess();
    } catch (err: any) {
      setLoading(false);
      setError(err?.message || 'Failed to apply manual entry.');
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 backdrop-blur-md p-4 animate-in fade-in duration-200">
      <div className="w-full max-w-lg rounded-2xl border border-indigo-500/30 bg-slate-900/95 p-6 shadow-2xl shadow-indigo-950/50">
        <div className="flex items-center justify-between border-b border-white/10 pb-4 mb-3">
          <div className="flex items-center gap-2">
            {mode === 'TIME' ? (
              <TimerIcon className="h-5 w-5 text-indigo-400 shrink-0" />
            ) : mode === 'BREAK' ? (
              <CoffeeIcon className="h-5 w-5 text-amber-400 shrink-0" />
            ) : mode === 'DEFICIT_FIX' ? (
              <CheckIcon className="h-5 w-5 text-rose-300 shrink-0" />
            ) : (
              <CalendarIcon className="h-5 w-5 text-emerald-400 shrink-0" />
            )}
            <div>
              <h3 className="text-sm font-extrabold text-white">
                {mode === 'TIME'
                  ? 'HR Daily Time Adjustment'
                  : mode === 'BREAK'
                  ? 'HR Edit / Adjust Daily Break'
                  : mode === 'DEFICIT_FIX'
                  ? 'HR Deficit Fix'
                  : 'HR Period Extra Time Credit'}
              </h3>
              <p className="text-[11px] text-slate-400">
                {mode === 'TIME'
                  ? 'Directly credit or adjust worked minutes for an employee on a single day'
                  : mode === 'BREAK'
                  ? 'Set, reduce, clear (0m), or record break time for today or any past date'
                  : mode === 'DEFICIT_FIX'
                  ? 'Cancel deficit minutes for a period; they never count as extra time'
                  : 'Add extra time credit (regardless of date) to adjust monthly deficit / surplus'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-white transition cursor-pointer"
          >
            <XIcon className="h-4 w-4" />
          </button>
        </div>

        {/* Tab Switcher */}
        <div className="flex gap-1.5 p-1 bg-slate-950/90 rounded-xl border border-white/10 mb-4 text-xs font-bold">
          <button
            type="button"
            onClick={() => {
              setMode('TIME');
              setError(null);
            }}
            className={`flex-1 py-1.5 px-2.5 rounded-lg flex items-center justify-center gap-1.5 transition cursor-pointer ${
              mode === 'TIME'
                ? 'bg-indigo-600 text-white shadow-md shadow-indigo-950/40'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <TimerIcon className="h-3.5 w-3.5" />
            <span>Daily Time</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setMode('BREAK');
              setError(null);
            }}
            className={`flex-1 py-1.5 px-2.5 rounded-lg flex items-center justify-center gap-1.5 transition cursor-pointer ${
              mode === 'BREAK'
                ? 'bg-amber-500 text-slate-950 shadow-md shadow-amber-500/20'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <CoffeeIcon className="h-3.5 w-3.5" />
            <span>Daily Break</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setMode('PERIOD_CREDIT');
              setError(null);
            }}
            className={`flex-1 py-1.5 px-2.5 rounded-lg flex items-center justify-center gap-1.5 transition cursor-pointer ${
              mode === 'PERIOD_CREDIT'
                ? 'bg-emerald-600 text-white shadow-md shadow-emerald-950/40'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <CalendarIcon className="h-3.5 w-3.5" />
            <span>Period Extra Time</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setMode('DEFICIT_FIX');
              setError(null);
            }}
            className={`flex-1 py-1.5 px-2.5 rounded-lg flex items-center justify-center gap-1.5 transition cursor-pointer ${
              mode === 'DEFICIT_FIX'
                ? 'bg-rose-600 text-white shadow-md shadow-rose-950/40'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <CheckIcon className="h-3.5 w-3.5" />
            <span>Deficit Fix</span>
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4 text-xs">
          {/* Employee Selection */}
          <div>
            <label className="block text-[11px] font-semibold text-slate-300 mb-1">
              EMPLOYEE
            </label>
            <select
              value={activeEmpId}
              onChange={(e) => setEmployeeId(e.target.value)}
              className="w-full rounded-xl border border-white/15 bg-slate-950 px-3 py-2 text-xs text-white focus:border-indigo-500 focus:outline-none"
            >
              {employees.map((emp) => (
                <option key={emp.id} value={emp.id}>
                  {emp.name} {emp.role ? `(${emp.role})` : ''}
                </option>
              ))}
            </select>
          </div>

          {/* Date / Period Selection */}
          {isPeriod ? (
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[11px] font-semibold text-slate-300 mb-1">
                  PERIOD START
                </label>
                <input
                  type="date"
                  value={periodStartDate}
                  onChange={(e) => setPeriodStartDate(e.target.value)}
                  className="w-full rounded-xl border border-white/15 bg-slate-950 px-3 py-2 text-xs text-white focus:border-emerald-500 focus:outline-none"
                />
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-slate-300 mb-1">
                  PERIOD END
                </label>
                <input
                  type="date"
                  value={periodEndDate}
                  onChange={(e) => setPeriodEndDate(e.target.value)}
                  className="w-full rounded-xl border border-white/15 bg-slate-950 px-3 py-2 text-xs text-white focus:border-emerald-500 focus:outline-none"
                />
              </div>
            </div>
          ) : (
            <div>
              <label className="block text-[11px] font-semibold text-slate-300 mb-1">
                DATE
              </label>
              <input
                type="date"
                value={dateKey}
                onChange={(e) => setDateKey(e.target.value)}
                className="w-full rounded-xl border border-white/15 bg-slate-950 px-3 py-2 text-xs text-white focus:border-indigo-500 focus:outline-none"
              />
            </div>
          )}

          {isPeriod ? (
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="block text-[11px] font-semibold text-slate-300">
                  {mode === 'DEFICIT_FIX' ? 'DEFICIT MINUTES TO FIX' : 'EXTRA TIME CREDIT (MINUTES)'}
                </label>
                <span className="text-[10px] text-emerald-400 font-mono">
                  {parseInt(periodCreditMinutes, 10) > 0
                    ? `${(parseInt(periodCreditMinutes, 10) / 60).toFixed(1)} hrs`
                    : ''}
                </span>
              </div>
              <input
                type="number"
                min="1"
                value={periodCreditMinutes}
                onChange={(e) => setPeriodCreditMinutes(e.target.value)}
                placeholder="e.g. 60"
                className="w-full rounded-xl border border-white/15 bg-slate-950 px-3 py-2 text-xs font-mono font-bold text-emerald-400 focus:border-emerald-500 focus:outline-none"
              />
              <div className="flex items-center gap-1.5 mt-2">
                <span className="text-[10px] text-slate-400">Quick set:</span>
                {['30', '60', '120', '240', '480'].map((mins) => (
                  <button
                    key={mins}
                    type="button"
                    onClick={() => setPeriodCreditMinutes(mins)}
                    className="rounded-md bg-slate-800 px-2 py-0.5 text-[10px] font-medium text-slate-300 hover:bg-emerald-600 hover:text-white transition cursor-pointer"
                  >
                    +{mins === '30' ? '30m' : `${parseInt(mins) / 60}h`}
                  </button>
                ))}
              </div>
              <p className="text-[10px] text-slate-400 mt-2 bg-slate-950/60 p-2 rounded-lg border border-white/5">
                {mode === 'DEFICIT_FIX'
                  ? 'ℹ️ Cancels this many minutes of the employee\'s deficit in the period, so they no longer count towards the whole-day penalty. Never adds extra time.'
                  : 'ℹ️ Offsets the employee\'s deficit in the period first; anything beyond the deficit becomes extra time / overtime.'}
              </p>
            </div>
          ) : mode === 'TIME' ? (
            <div>
              <label className="block text-[11px] font-semibold text-slate-300 mb-1">
                MINUTES TO ADD (e.g. 15 for +15 mins, -15 for deduction)
              </label>
              <input
                type="number"
                value={minutes}
                onChange={(e) => setMinutes(e.target.value)}
                placeholder="e.g. 15"
                className="w-full rounded-xl border border-white/15 bg-slate-950 px-3 py-2 text-xs font-mono font-bold text-emerald-400 focus:border-indigo-500 focus:outline-none"
              />
            </div>
          ) : (
            /* Mode BREAK: View, Set/Reduce/Clear, or Add Break */
            <div className="space-y-3">
              {/* Current recorded break summary on dateKey */}
              <div className="rounded-xl border border-amber-500/25 bg-amber-500/5 p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold text-amber-200">
                    Recorded Break on {dateKey}
                  </span>
                  {loadingBreaks ? (
                    <span className="text-[11px] text-slate-400">Loading…</span>
                  ) : dayBreakInfo && dayBreakInfo.breaks.length > 0 ? (
                    <span className="font-mono font-bold text-amber-300">
                      {dayBreakInfo.totalActualMinutes}m taken
                      <span className="text-slate-400 font-normal"> / {dayBreakInfo.permittedMinutes}m allowed</span>
                      {dayBreakInfo.totalExcessMinutes > 0 && (
                        <span className="ml-1.5 rounded bg-rose-500/20 px-1.5 py-0.5 text-[10px] text-rose-300">
                          +{dayBreakInfo.totalExcessMinutes}m excess
                        </span>
                      )}
                    </span>
                  ) : (
                    <span className="font-mono text-[11px] text-slate-400">0m (none recorded)</span>
                  )}
                </div>
                {dayBreakInfo && dayBreakInfo.breaks.length > 0 && (
                  <div className="mt-1.5 space-y-1 text-[11px] text-slate-300 font-mono">
                    {dayBreakInfo.breaks.map((b) => (
                      <div key={b.id} className="flex items-center justify-between text-[11px]">
                        <span>
                          {b.start} → {b.open ? <span className="text-amber-300 font-bold">LIVE (open)</span> : b.end}
                        </span>
                        <span>{b.actualMinutes}m</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Action selector: Set / Adjust Total vs Append Additional */}
              <div className="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-slate-950 border border-white/10 text-[11px] font-semibold">
                <button
                  type="button"
                  onClick={() => setBreakAction('SET')}
                  className={`py-1.5 px-2 rounded-lg transition cursor-pointer ${
                    breakAction === 'SET'
                      ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Set / Adjust Total Break
                </button>
                <button
                  type="button"
                  onClick={() => setBreakAction('ADD')}
                  className={`py-1.5 px-2 rounded-lg transition cursor-pointer ${
                    breakAction === 'ADD'
                      ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  + Add Extra Break Row
                </button>
              </div>

              <div className="flex items-center justify-between">
                <label className="block text-[11px] font-semibold text-slate-300">
                  {breakAction === 'SET' ? 'NEW BREAK DURATION (MINUTES)' : 'ADDITIONAL BREAK MINUTES'}
                </label>
                <button
                  type="button"
                  onClick={() => setUseBreakWindow(!useBreakWindow)}
                  className="text-[10px] text-amber-400 hover:underline cursor-pointer"
                >
                  {useBreakWindow ? 'Switch to duration in minutes' : 'Specify exact start & end times'}
                </button>
              </div>

              {!useBreakWindow ? (
                <div>
                  <input
                    type="number"
                    min={breakAction === 'SET' ? '0' : '1'}
                    max="480"
                    value={breakMinutes}
                    onChange={(e) => setBreakMinutes(e.target.value)}
                    placeholder="e.g. 30 (or 0 to clear break)"
                    className="w-full rounded-xl border border-white/15 bg-slate-950 px-3 py-2 text-xs font-mono font-bold text-amber-300 focus:border-amber-500 focus:outline-none"
                  />
                  {breakAction === 'SET' && (
                    <div className="flex flex-wrap items-center gap-1.5 mt-2">
                      <span className="text-[10px] text-slate-400">Quick set:</span>
                      {[
                        { label: 'Clear (0m)', val: '0', danger: true },
                        { label: '15m', val: '15', danger: false },
                        { label: '20m', val: '20', danger: false },
                        { label: `${dayBreakInfo?.permittedMinutes || 30}m (Allowed)`, val: String(dayBreakInfo?.permittedMinutes || 30), danger: false },
                        { label: '45m', val: '45', danger: false },
                        { label: '60m', val: '60', danger: false },
                      ].map((opt) => (
                        <button
                          key={opt.val}
                          type="button"
                          onClick={() => setBreakMinutes(opt.val)}
                          className={`rounded-md px-2 py-0.5 text-[10px] font-semibold transition cursor-pointer ${
                            opt.danger
                              ? 'bg-rose-500/15 text-rose-300 border border-rose-500/30 hover:bg-rose-500/30'
                              : 'bg-slate-800 text-slate-300 hover:bg-amber-500 hover:text-slate-950'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  )}
                  <p className="text-[10px] text-slate-400 mt-1.5">
                    {breakAction === 'SET'
                      ? 'Replaces the recorded break duration for this date (e.g. reduce 55m → 30m to remove excess-break deficit, or set 0 to clear an accidental break).'
                      : 'Appends an additional separate break entry on this date.'}
                  </p>
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="block text-[10px] text-slate-400 mb-1">Start Time</label>
                    <input
                      type="time"
                      value={breakStartTime}
                      onChange={(e) => setBreakStartTime(e.target.value)}
                      className="w-full rounded-xl border border-white/15 bg-slate-950 px-3 py-1.5 text-xs font-mono font-bold text-white focus:border-amber-500 focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] text-slate-400 mb-1">End Time</label>
                    <input
                      type="time"
                      value={breakEndTime}
                      onChange={(e) => setBreakEndTime(e.target.value)}
                      className="w-full rounded-xl border border-white/15 bg-slate-950 px-3 py-1.5 text-xs font-mono font-bold text-white focus:border-amber-500 focus:outline-none"
                    />
                  </div>
                </div>
              )}

              {isReducingBreak && (
                <label className="flex items-start gap-2 rounded-xl border border-emerald-500/25 bg-emerald-500/10 p-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={creditReducedAsWorked}
                    onChange={(e) => setCreditReducedAsWorked(e.target.checked)}
                    className="mt-0.5 rounded border-slate-600"
                  />
                  <span className="text-[11px] text-emerald-200 leading-snug">
                    <strong>Credit reduced {currentRecordedBreak - parsedTargetBreak}m back as worked time</strong> (recommended when the employee returned to work on time but forgot to click &ldquo;Resume Work&rdquo; on the break screen).
                  </span>
                </label>
              )}
            </div>
          )}

          {/* Reason */}
          <div>
            <label className="block text-[11px] font-semibold text-slate-300 mb-1">
              EXPLANATION / REASON (Visible to Employee & Audits)
            </label>
            <textarea
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder={
                mode === 'PERIOD_CREDIT'
                  ? 'e.g. Approved project extra hours.'
                  : mode === 'DEFICIT_FIX'
                  ? 'e.g. October deficit waived as agreed with management.'
                  : mode === 'TIME'
                  ? 'e.g. Employee arrived at 11:09 AM; Wi-Fi connection recorded at 11:20 AM.'
                  : 'e.g. Employee returned from break after 30 mins at 1:30 PM; forgot to press Resume on desktop widget.'
              }
              className="w-full rounded-xl border border-white/15 bg-slate-950 px-3 py-2 text-xs text-slate-200 placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
            />
          </div>

          {error && (
            <div className="rounded-xl bg-rose-500/15 border border-rose-500/30 p-2.5 text-[11px] text-rose-300">
              {error}
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-2 border-t border-white/10">
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl border border-white/10 px-4 py-2 text-xs font-semibold text-slate-300 hover:bg-slate-800 transition cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={loading}
              className={`rounded-xl px-4 py-2 text-xs font-bold transition shadow-lg disabled:opacity-50 flex items-center gap-1.5 cursor-pointer ${
                mode === 'TIME'
                  ? 'bg-indigo-600 hover:bg-indigo-500 text-white shadow-indigo-950/40'
                  : mode === 'BREAK'
                  ? !useBreakWindow && parsedTargetBreak === 0 && breakAction === 'SET'
                    ? 'bg-rose-600 hover:bg-rose-500 text-white shadow-rose-950/40'
                    : 'bg-amber-500 hover:bg-amber-400 text-slate-950 shadow-amber-950/40'
                  : mode === 'DEFICIT_FIX'
                  ? 'bg-rose-600 hover:bg-rose-500 text-white shadow-rose-950/40'
                  : 'bg-emerald-600 hover:bg-emerald-500 text-white shadow-emerald-950/40'
              }`}
            >
              {loading ? (
                'Applying...'
              ) : mode === 'TIME' ? (
                <>
                  <PlusIcon className="h-3.5 w-3.5" /> Credit Daily Time
                </>
              ) : mode === 'BREAK' ? (
                !useBreakWindow && parsedTargetBreak === 0 && breakAction === 'SET' ? (
                  <>
                    <TrashIcon className="h-3.5 w-3.5" /> Clear Break (0m)
                  </>
                ) : breakAction === 'SET' ? (
                  <>
                    <CoffeeIcon className="h-3.5 w-3.5" /> Save Break Duration
                  </>
                ) : (
                  <>
                    <PlusIcon className="h-3.5 w-3.5" /> Add Extra Break
                  </>
                )
              ) : mode === 'DEFICIT_FIX' ? (
                <>
                  <CheckIcon className="h-3.5 w-3.5" /> Fix Deficit
                </>
              ) : (
                <>
                  <PlusIcon className="h-3.5 w-3.5" /> Apply Period Extra Time
                </>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
