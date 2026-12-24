// API client.
//
// Requests go to /api/* on this origin and are proxied to the backend by the
// rewrite in next.config.ts, so the browser never makes a cross-origin request
// and the backend's CORS stays locked down.

import type {
  SessionUser,
  AccessTab,
  AccessProfile,
  AccessAccount,
  DomainUsageItem,
  AbsenceRecord,
  FormerEmployee,
  AbsenceReviewPreview,
  DeficitPeriodView,
  DeficitSettlementPreview,
  DeficitPenaltyPreview,
  LeaveOutstandingAdjustment,
  AdminEmployee,
  AttendanceCorrection,
  DashboardSummary,
  DocumentTypeOption,
  EmployeeHistoryDayResponse,
  EmployeeHistoryDaysResponse,
  EmployeeDocumentItem,
  EmployeeDeviceItem,
  EmployeeLeaveOverview,
  EnrollmentCode,
  FormalWarningItem,
  HrAlerts,
  KycChecklistResponse,
  LeaverCalculation,
  AppReleaseItem,
  OtaConfig,
  LeaveRequestItem,
  LeaveTypeItem,
  NotificationItem,
  NotificationsResponse,
  PayrollAdjustment,
  PayrollApproveRunRequest,
  PayrollApproveRunResult,
  PayrollGenerateResult,
  PayrollMarkPaidResult,
  PayrollPayslipsResponse,
  PayrollPeriod,
  PayrollPrepareSheet,
  PayrollPreflightResponse,
  PayrollReviewSheet,
  PendingVerificationDoc,
  PresenceStatus,
  SalaryRecord,
  SalaryBlocked,
  StarterCalculation,
  TeamCalendarLeave,
  WarningBoardSummary,
  EmployeeLatenessStatus,
  WarningTrigger,
  WorkstationItem,
  ProcessAnomalyItem,
  AppUsageItem,
  LeaveBalanceDetails,
  ApproachingAnniversaryEmployee,
  HistoricalLeaveCycle,
  EmployeeAppBacklog,
  MonthlyLeaveReport,
  BankHolidayItem,
  ComplaintRecord,
  ComplaintStatus,
  LiveFrameResponse,
  LiveStreamRequestResponse,
  DownloadedFile,
  InvoiceStatement,
  InvoiceTemplateResponse,
  InvoiceTemplateUploadResult,
} from './types';


// sessionStorage, not localStorage: the session is gone when the tab closes
// rather than sitting on a shared machine indefinitely.
const SESSION_STORAGE = 'office_tracker_session';

export class UnauthorizedError extends Error {}
export class NotConfiguredError extends Error {}

/**
 * Any other refused request. Still an Error with the server's message, so
 * existing callers are unchanged; it also keeps the HTTP status and the parsed
 * body, since some routes (the payroll run) put a machine-readable `code` and
 * details such as the lines still undecided next to the message.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly body: Record<string, unknown> | null;

  constructor(message: string, status: number, body: Record<string, unknown> | null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
    this.code = body && typeof body.code === 'string' ? body.code : null;
  }
}

interface StoredSession {
  token: string;
  user: SessionUser;
}

function readSession(): StoredSession | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = sessionStorage.getItem(SESSION_STORAGE);
    return raw ? (JSON.parse(raw) as StoredSession) : null;
  } catch {
    return null;
  }
}

/** The raw stored session; a stable string, so it is safe as a store snapshot. */
export function getSessionSnapshot(): string {
  if (typeof window === 'undefined') return '';
  return sessionStorage.getItem(SESSION_STORAGE) ?? '';
}

export function getKey(): string {
  return readSession()?.token ?? '';
}

export function getSessionUser(): SessionUser | null {
  return readSession()?.user ?? null;
}

export function setSession(token: string, user: SessionUser) {
  sessionStorage.setItem(SESSION_STORAGE, JSON.stringify({ token, user }));
  notifyKeyChanged();
}

export function clearKey() {
  sessionStorage.removeItem(SESSION_STORAGE);
  notifyKeyChanged();
}

// sessionStorage is an external store, so components read it through
// useSyncExternalStore rather than mirroring it into React state. That needs a
// way to tell subscribers it changed, because storage events only fire in OTHER
// tabs, never the one that made the write.
const keyListeners = new Set<() => void>();

export function subscribeToKey(listener: () => void): () => void {
  keyListeners.add(listener);
  return () => {
    keyListeners.delete(listener);
  };
}

export function notifyKeyChanged() {
  for (const listener of keyListeners) listener();
}

async function request<T>(
  path: string,
  init: RequestInit = {},
  key = getKey(),
): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      'X-Session-Token': key,
      ...(init.headers ?? {}),
    },
  });

  if (res.status === 401) {
    throw new UnauthorizedError('Your session has ended. Please sign in again.');
  }
  if (res.status === 503) {
    const body = await res.json().catch(() => null);
    throw new NotConfiguredError(
      body?.message ?? 'The server has no admin key configured.',
    );
  }

  const body = await res.json().catch(() => null);
  if (!res.ok) {
    throw new ApiError(
      body?.message ?? `Request failed (HTTP ${res.status})`,
      res.status,
      body && typeof body === 'object' ? body : null,
    );
  }
  return body as T;
}

/** The file name from a Content-Disposition header, if it carries one. */
function fileNameFrom(header: string | null, fallback: string): string {
  if (!header) return fallback;
  const star = /filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i.exec(header);
  if (star) {
    try {
      return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ''));
    } catch {
      // Malformed encoding: fall through to the plain form.
    }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(header);
  return plain ? plain[1].trim() : fallback;
}

/**
 * A binary GET with the session token. Refusals come back as JSON, so they throw
 * the same errors request() does (ApiError keeps the machine-readable code).
 */
async function download(path: string, fallbackName: string, key = getKey()): Promise<DownloadedFile> {
  const res = await fetch(path, { headers: { 'X-Session-Token': key } });
  if (res.status === 401) throw new UnauthorizedError('Your session has ended. Please sign in again.');
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    if (res.status === 503) {
      throw new NotConfiguredError(body?.message ?? 'The server has no admin key configured.');
    }
    throw new ApiError(
      body?.message ?? `Download failed (HTTP ${res.status})`,
      res.status,
      body && typeof body === 'object' ? body : null,
    );
  }
  return {
    blob: await res.blob(),
    fileName: fileNameFrom(res.headers.get('Content-Disposition'), fallbackName),
    headers: res.headers,
  };
}

/** Multipart POST with the session token; the browser sets the boundary itself. */
async function upload<T>(path: string, form: FormData, key = getKey()): Promise<T> {
  const res = await fetch(path, { method: 'POST', headers: { 'X-Session-Token': key }, body: form });
  if (res.status === 401) throw new UnauthorizedError('Your session has ended. Please sign in again.');
  const body = await res.json().catch(() => null);
  if (res.status === 413) {
    throw new ApiError('The file is too large for the server to accept.', 413, body && typeof body === 'object' ? body : null);
  }
  if (!res.ok) {
    throw new ApiError(
      body?.message ?? `Upload failed (HTTP ${res.status})`,
      res.status,
      body && typeof body === 'object' ? body : null,
    );
  }
  return body as T;
}

export const api = {
  summary: () => request<DashboardSummary>('/api/dashboard/summary'),

  employees: () =>
    request<{ employees: AdminEmployee[] }>('/api/admin/employees'),

  createEmployee: (
    name: string,
    role: string,
    options?: { baseSalary?: number; currency?: string; startDate?: string; reason?: string }
  ) =>
    request<{ employee: AdminEmployee }>('/api/admin/employees', {
      method: 'POST',
      body: JSON.stringify({ name, role, ...options }),
    }),

  enrollmentCode: (employeeId: string) =>
    request<EnrollmentCode>(
      `/api/admin/employees/${encodeURIComponent(employeeId)}/enrollment-code`,
      { method: 'POST' },
    ),

  deleteEmployee: (employeeId: string) =>
    request<{ status: string; message: string }>(
      `/api/admin/employees/${encodeURIComponent(employeeId)}`,
      { method: 'DELETE' },
    ),

  updateEmployee: (
    employeeId: string,
    data: { name?: string; role?: string; active?: boolean; workEmail?: string | null; personalEmail?: string | null }
  ) =>
    request<{ status: string; employee: AdminEmployee }>(
      `/api/admin/employees/${encodeURIComponent(employeeId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(data),
      }
    ),

  setEmployeeStatus: (
    employeeId: string,
    data: { status: string; effectiveDate?: string; finalEmploymentDate?: string; reason?: string; approvedBy?: string }
  ) =>
    request<{ status: string; effectiveDate: string; message?: string; scheduled?: boolean; rehired?: boolean }>(
      `/api/admin/employees/${encodeURIComponent(employeeId)}/status`,
      {
        method: 'POST',
        body: JSON.stringify(data),
      },
    ),

  // Former employees (HR update 2026-11-17): kept apart from the live workforce.
  formerEmployees: (q?: string) =>
    request<{ status: string; count: number; employees: FormerEmployee[] }>(
      `/api/admin/former-employees${q ? `?q=${encodeURIComponent(q)}` : ''}`,
    ),

  unpairEmployeeDevices: (employeeId: string) =>
    request<{ status: string; count: number; message: string }>(
      `/api/admin/employees/${encodeURIComponent(employeeId)}/unpair-devices`,
      { method: 'POST' },
    ),

  getEmployeeDevices: (employeeId: string) =>
    request<{
      status: string;
      employee: { id: string; name: string; employeeNumber?: string | null };
      devices: EmployeeDeviceItem[];
    }>(`/api/admin/employees/${encodeURIComponent(employeeId)}/devices`),

  revokeDevice: (deviceId: string) =>
    request<{ status: string; message: string }>(
      `/api/admin/devices/${encodeURIComponent(deviceId)}`,
      { method: 'DELETE' },
    ),

  toggleAppTracking: (employeeId: string, enabled: boolean) =>
    request<{ status: string; employeeId: string; appTrackingEnabled: boolean; message: string }>(
      `/api/admin/employees/${encodeURIComponent(employeeId)}/app-tracking`,
      {
        method: 'PATCH',
        body: JSON.stringify({ enabled }),
      },
    ),

  getEmployeeProfile: (employeeId: string) =>
    request<{ status: string; profile: any }>(
      `/api/people/mine/profile?employeeId=${encodeURIComponent(employeeId)}`,
    ),

  updateStartDate: (employeeId: string, startDate: string, reason?: string) =>
    request<{ status: string; message: string; record: any }>(
      `/api/admin/employees/${encodeURIComponent(employeeId)}/employment`,
      {
        method: 'PATCH',
        body: JSON.stringify({ startDate, reason }),
      },
    ),

  /**
   * EventSource cannot send headers, so the session token is exchanged for a
   * single-use, short-lived ticket. That keeps the token out of the URL, the
   * server access log and browser history.
   */
  sseTicket: () =>
    request<{ ticket: string }>('/api/admin/sse-ticket', { method: 'POST' }),

  /** Signs in with an account. Returns the session; the caller stores it. */
  login: async (email: string, password: string) => {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      throw new ApiError(
        body?.message ?? `Sign-in failed (HTTP ${res.status})`,
        res.status,
        body && typeof body === 'object' ? body : null,
      );
    }
    return body as { status: string; token: string; expiresAt: number; user: SessionUser };
  },

  logout: async () => {
    try {
      await request<{ status: string }>('/api/auth/logout', { method: 'POST' });
    } catch {
      // The session may already be gone; signing out locally is what matters.
    }
  },

  me: () => request<{ status: string; user: SessionUser }>('/api/auth/me'),

  changePassword: async (token: string, currentPassword: string, newPassword: string) => {
    const res = await fetch('/api/auth/change-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': token },
      body: JSON.stringify({ currentPassword, newPassword }),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      throw new ApiError(
        body?.message ?? `Could not change the password (HTTP ${res.status})`,
        res.status,
        body && typeof body === 'object' ? body : null,
      );
    }
  },

  // --- account and access administration (super admin) ----------------------
  accessTabs: () =>
    request<{ status: string; tabs: AccessTab[]; profiles: AccessProfile[] }>('/api/access/tabs'),

  accessUsers: () =>
    request<{ status: string; users: AccessAccount[] }>('/api/access/users'),

  accessCreate: (data: {
    email: string;
    displayName: string;
    profile: AccessProfile;
    tabs: { tab: string; level: 'view' | 'edit' }[];
  }) =>
    request<{ status: string; account: { id: string; email: string; displayName: string; profile: AccessProfile; tempPassword: string } }>(
      '/api/access/users',
      { method: 'POST', body: JSON.stringify(data) },
    ),

  accessSetAccess: (
    userId: string,
    data: { profile: AccessProfile; tabs: { tab: string; level: 'view' | 'edit' }[] },
  ) =>
    request<{ status: string }>(`/api/access/users/${encodeURIComponent(userId)}/access`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),

  accessResetPassword: (userId: string) =>
    request<{ status: string; tempPassword: string }>(
      `/api/access/users/${encodeURIComponent(userId)}/reset-password`,
      { method: 'POST' },
    ),

  accessSetActive: (userId: string, active: boolean) =>
    request<{ status: string }>(`/api/access/users/${encodeURIComponent(userId)}/active`, {
      method: 'POST',
      body: JSON.stringify({ active }),
    }),

  accessRevokeSessions: (userId: string) =>
    request<{ status: string; revoked: number }>(
      `/api/access/users/${encodeURIComponent(userId)}/revoke-sessions`,
      { method: 'POST' },
    ),

  hrAlerts: () => request<HrAlerts>('/api/hr/alerts'),

  dismissAlert: (key: string, value: string, note?: string) =>
    request<{ status: string }>('/api/hr/alerts/dismiss', {
      method: 'POST',
      body: JSON.stringify({ key, value, note }),
    }),

  // Renew the current contract; contractEndDate null = open-ended (no end date).
  renewContract: (
    employeeId: string,
    contractEndDate: string | null,
    reason: string,
    extra?: {
      employmentType?: string | null;
      noticePeriodDays?: number | null;
      probationReviewDate?: string | null;
    },
  ) =>
    request<{
      status: string;
      contract: {
        contractStartDate: string;
        contractEndDate: string | null;
        employmentType?: string | null;
        noticePeriodDays?: number | null;
        probationReviewDate?: string | null;
      };
    }>(
      `/api/people/employee/${encodeURIComponent(employeeId)}/renew-contract`,
      {
        method: 'POST',
        body: JSON.stringify({ contractEndDate, reason, ...(extra || {}) }),
      },
    ),

  decideProbation: (
    employeeId: string,
    payload: {
      action: 'CONFIRM' | 'EXTEND';
      newReviewDate?: string | null;
      employmentType?: string;
      noticePeriodDays?: number | null;
      updateContractEnd?: boolean;
      contractEndDate?: string | null;
      reason: string;
      approvedBy?: string | null;
    },
  ) =>
    request<{
      status: string;
      action: 'CONFIRM' | 'EXTEND';
      message: string;
      probationReviewDate?: string | null;
      probationOutcome?: string | null;
      employmentStatus?: string;
      employmentType?: string;
    }>(
      `/api/people/employee/${encodeURIComponent(employeeId)}/probation`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),

  completeHrReview: (reviewId: string, payload: { outcome: string; notes?: string | null }) =>
    request<{ status: string; reviewId: string }>(
      `/api/hr/reviews/${encodeURIComponent(reviewId)}/complete`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),

  rescheduleHrReview: (reviewId: string, payload: { dueDate: string; notes?: string | null }) =>
    request<{ status: string; reviewId: string; dueDate: string }>(
      `/api/hr/reviews/${encodeURIComponent(reviewId)}/reschedule`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),

  manageDocumentExpiry: (
    documentId: string,
    payload: { action: 'EXTEND' | 'ARCHIVE'; expiryDate?: string | null; note: string },
  ) =>
    request<{ status: string; documentId: string; expiryDate?: string | null; archived?: boolean }>(
      `/api/hr/documents/${encodeURIComponent(documentId)}/expiry`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),

  exportCsv: async (from: string, to: string) => {
    const res = await fetch(
      `/api/admin/export?from=${from}&to=${to}`,
      { headers: { 'X-Session-Token': getKey() } },
    );
    if (!res.ok) throw new Error('Export failed');
    return res.blob();
  },

  history: (from: string, to: string) =>
    request<{
      status: string;
      from: string;
      to: string;
      days: Array<{
        date: string;
        employeeId: string;
        employeeName: string;
        role: string;
        firstCheckIn: string;
        lastActive: string;
        timeWorked: string;
        totalMinutes: number;
        adjustmentMinutes: number;
        adjustmentNote: string | null;
        status: PresenceStatus;
        sessions: Array<{
          from: string;
          to: string;
          duration: string;
        }>;
      }>;
    }>(`/api/dashboard/history?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`),

  /** One employee, one entry per day in [from, to]: at most 62 days a call; the future is clamped to today. */
  employeeHistoryDays: (employeeId: string, from: string, to: string) =>
    request<EmployeeHistoryDaysResponse>(
      `/api/dashboard/employees/${encodeURIComponent(employeeId)}/days?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
    ),

  /** Everything about one day, including the HR-only movements log and top applications. */
  employeeHistoryDay: (employeeId: string, dateKey: string) =>
    request<EmployeeHistoryDayResponse>(
      `/api/dashboard/employees/${encodeURIComponent(employeeId)}/day/${encodeURIComponent(dateKey)}`,
    ),

  attendanceCorrections: (status = 'PENDING') =>
    request<{ status: string; corrections: AttendanceCorrection[] }>(
      `/api/attendance/corrections?status=${encodeURIComponent(status)}`,
    ),

  decideCorrection: (
    id: string,
    decision: 'APPROVED' | 'REJECTED' | 'AMENDED' | 'INFO_REQUESTED',
    notes: string,
    adjustmentMinutes?: number,
  ) =>
    request<{ status: string; decision: string }>(
      `/api/attendance/corrections/${encodeURIComponent(id)}/decide`,
      {
        method: 'POST',
        body: JSON.stringify({
          decision,
          notes,
          adjustmentMinutes,
        }),
      },
    ),

  addManualAttendanceTime: (
    employeeId: string,
    minutes: number,
    reason: string,
    dateKey?: string,
  ) =>
    request<{ status: string; message: string; balance?: number }>(
      `/api/attendance/employee/${encodeURIComponent(employeeId)}/adjust`,
      {
        method: 'POST',
        body: JSON.stringify({ minutes, reason, dateKey }),
      },
    ),

  /** HR reopens today's working day after any clock-out. creditGap counts the time since the clock-out. */
  resumeEmployeeShift: (employeeId: string, creditGap: boolean, reason?: string) =>
    request<{ status: string; message: string }>(
      `/api/attendance/employee/${encodeURIComponent(employeeId)}/resume`,
      {
        method: 'POST',
        body: JSON.stringify({ creditGap, reason }),
      },
    ),

  warningBoard: (date?: string) =>
    request<WarningBoardSummary>(
      `/api/warnings/board${date ? `?date=${encodeURIComponent(date)}` : ''}`,
    ),

  employeeWarningView: (employeeId: string, date?: string) =>
    request<{
      status: string;
      band: 'GREEN' | 'AMBER' | 'RED' | 'UNKNOWN';
      bandLabel: string;
      lateness: EmployeeLatenessStatus;
      standing: any;
      pendingReview: boolean;
      warnings: FormalWarningItem[];
    }>(
      `/api/warnings/employee/${encodeURIComponent(employeeId)}${date ? `?date=${encodeURIComponent(date)}` : ''}`,
    ),

  warningTriggers: (status = 'PENDING_REVIEW') =>
    request<{ status: string; triggers: WarningTrigger[] }>(
      `/api/warnings/triggers?status=${encodeURIComponent(status)}`,
    ),

  reviewWarningTrigger: (
    id: string,
    decision: 'CONFIRMED' | 'WAIVED' | 'CORRECTED',
    notes: string,
    explanation?: string,
  ) =>
    request<{ status: string; decision: string; warning?: FormalWarningItem }>(
      `/api/warnings/triggers/${encodeURIComponent(id)}/review`,
      {
        method: 'POST',
        body: JSON.stringify({ decision, notes, explanation }),
      },
    ),

  formalWarnings: () =>
    request<{ status: string; warnings: FormalWarningItem[] }>(
      '/api/warnings/formal',
    ),

  issueFormalWarning: (
    employeeId: string,
    level: string,
    explanation: string,
    warningType = 'OTHER',
  ) =>
    request<{ status: string; warning: FormalWarningItem }>(
      `/api/warnings/employee/${encodeURIComponent(employeeId)}/issue`,
      {
        method: 'POST',
        body: JSON.stringify({ level, explanation, warningType }),
      },
    ),

  withdrawFormalWarning: (id: string, reason: string) =>
    request<{ status: string; message: string }>(
      `/api/warnings/${encodeURIComponent(id)}/withdraw`,
      {
        method: 'POST',
        body: JSON.stringify({ reason }),
      },
    ),

  absences: (status = 'ALL', from?: string, to?: string) => {
    const params = new URLSearchParams();
    if (status && status !== 'ALL') params.append('status', status);
    if (from) params.append('from', from);
    if (to) params.append('to', to);
    const qs = params.toString();
    return request<{
      status: string;
      absences: AbsenceRecord[];
      counts: { pending: number; confirmed: number; dismissed: number };
    }>(`/api/warnings/absences${qs ? `?${qs}` : ''}`);
  },

  reviewAbsence: (
    id: string,
    payload: {
      status: 'CONFIRMED' | 'DISMISSED' | 'RECLASSIFIED';
      deductAnnualLeave?: boolean;
      treatAsUnpaid?: boolean;
      createWarningTrigger?: boolean;
      notes: string;
      // Unauthorised absence review (HR requirements 2026-11-12)
      notificationStatus?: 'NO_NOTICE' | 'SHORT_NOTICE' | 'NORMAL_NOTICE' | null;
      emergencyException?: boolean | null;
      treatment?: 'UNPAID' | 'PAID_ANNUAL_LEAVE' | null;
      applyPenalty?: boolean | null;
      approvedBy?: string | null;
      allowOutstanding?: boolean;
      leaveTypeId?: string | null;
      isPaid?: boolean | null;
    },
  ) =>
    request<{ status: string; message: string; treatment?: string; leaveRequestId?: string }>(
      `/api/warnings/absences/${encodeURIComponent(id)}/review`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),

  absenceReviewPreview: (id: string, payload: { treatment: 'UNPAID' | 'PAID_ANNUAL_LEAVE' | null; applyPenalty: boolean | null }) =>
    request<{ status: string; preview: AbsenceReviewPreview }>(
      `/api/warnings/absences/${encodeURIComponent(id)}/review-preview`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),

  recordAbsences: (payload: { employeeId: string; startDate: string; endDate?: string; reason?: string }) =>
    request<{ status: string; ids: string[]; skipped: { date: string; reason: string }[] }>(
      '/api/warnings/absences/record',
      { method: 'POST', body: JSON.stringify(payload) },
    ),

  scanAbsences: (dateKey?: string) =>
    request<{
      status: string;
      dateKey: string;
      scannedCount: number;
      detectedCount: number;
      detected: Array<{ employeeId: string; employeeName: string; dateKey: string; absenceId: string }>;
      message: string;
    }>('/api/warnings/absences/scan', {
      method: 'POST',
      body: JSON.stringify({ dateKey }),
    }),

  pendingLeaveRequests: () =>
    request<{ status: string; requests: LeaveRequestItem[] }>(
      '/api/leave/pending',
    ),

  leaveRequests: (status = 'ALL') =>
    request<{ status: string; requests: LeaveRequestItem[] }>(
      `/api/leave/requests${status !== 'ALL' ? `?status=${encodeURIComponent(status)}` : ''}`,
    ),

  decideLeaveRequest: (
    id: string,
    decision: 'APPROVED' | 'REJECTED',
    notes: string,
    overdraftReason?: string,
    isPaid?: boolean,
  ) =>
    request<{ status: string; decision: string }>(
      `/api/leave/request/${encodeURIComponent(id)}/decide`,
      {
        method: 'POST',
        body: JSON.stringify({ decision, notes, overdraftReason, isPaid }),
      },
    ),

  editLeaveRequest: (
    id: string,
    data: {
      leaveTypeId?: string;
      startDate?: string;
      endDate?: string;
      dayPortion?: string;
      isPaid?: boolean;
      status?: string;
      reason?: string;
      notes?: string;
    },
  ) =>
    request<{ status: string; message: string }>(
      `/api/leave/request/${encodeURIComponent(id)}/edit`,
      {
        method: 'POST',
        body: JSON.stringify(data),
      },
    ),

  // HR: the employee wasn't on leave that day (shrinks, splits or cancels it).
  removeLeaveDay: (id: string, dateKey: string, reason?: string) =>
    request<{ status: string; message: string; action: 'CANCELLED' | 'SHORTENED' | 'SPLIT' }>(
      `/api/leave/request/${encodeURIComponent(id)}/remove-day`,
      {
        method: 'POST',
        body: JSON.stringify({ dateKey, reason }),
      },
    ),

  cancelLeaveRequest: (id: string, reason?: string) =>
    request<{ status: string; message: string }>(
      `/api/leave/request/${encodeURIComponent(id)}/cancel`,
      {
        method: 'POST',
        body: JSON.stringify({ reason }),
      },
    ),

  deleteLeaveRequest: (id: string, reason?: string) =>
    request<{ status: string; message: string }>(
      `/api/leave/request/${encodeURIComponent(id)}`,
      {
        method: 'DELETE',
        body: JSON.stringify({ reason }),
      },
    ),

  leaveBalances: () =>
    request<{ status: string; employees: EmployeeLeaveOverview[] }>(
      '/api/leave/balances',
    ),

  recordEmployeeLeave: (
    employeeId: string,
    data: {
      leaveTypeId: string;
      startDate: string;
      endDate?: string;
      dayPortion?: string;
      startTime?: string;
      endTime?: string;
      customDays?: number;
      reason?: string;
      isPaid?: boolean;
      overdraftReason?: string;
      notes?: string;
    },
  ) =>
    request<{ status: string; requestId: string; message?: string }>(
      `/api/leave/employee/${encodeURIComponent(employeeId)}/request`,
      {
        method: 'POST',
        body: JSON.stringify(data),
      },
    ),

  teamLeaveCalendar: (from?: string, to?: string) =>
    request<{ status: string; from: string; to: string; leaves: TeamCalendarLeave[]; bankHolidays?: BankHolidayItem[] }>(
      `/api/leave/calendar${from && to ? `?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}` : ''}`,
    ),

  fetchBankHolidays: (year?: number) =>
    request<{ status: string; year: number; count: number; holidays: BankHolidayItem[] }>(
      `/api/leave/bank-holidays${year ? `?year=${year}` : ''}`,
    ),

  saveYearBankHolidays: (year: number, holidays: Array<{ id?: string; date: string; name: string; notes?: string | null }>) =>
    request<{ status: string; message: string; holidays: BankHolidayItem[] }>(
      `/api/leave/bank-holidays/year/${year}`,
      {
        method: 'POST',
        body: JSON.stringify({ holidays }),
      },
    ),

  saveBankHoliday: (holiday: { id?: string; year?: number; date: string; name: string; notes?: string | null; isActive?: number }) =>
    request<{ status: string; holiday: BankHolidayItem }>(
      '/api/leave/bank-holidays',
      {
        method: 'POST',
        body: JSON.stringify(holiday),
      },
    ),

  deleteBankHoliday: (id: string) =>
    request<{ status: string; id: string; deleted: boolean }>(
      `/api/leave/bank-holidays/${encodeURIComponent(id)}`,
      {
        method: 'DELETE',
      },
    ),

  adjustLeaveBalance: (
    employeeId: string,
    days: number,
    reason: string,
    onDate?: string,
  ) =>
    request<{ status: string; balance: unknown }>(
      `/api/leave/employee/${encodeURIComponent(employeeId)}/adjust`,
      {
        method: 'POST',
        body: JSON.stringify({ days, reason, onDate }),
      },
    ),

  // Deficit card (HR requirements 2026-11-12): monthly settlement and the
  // separate penalty, each previewed, then confirmed.
  deficitPeriod: (employeeId: string, period?: string | null) =>
    request<DeficitPeriodView & { status: string }>(
      `/api/attendance/employee/${encodeURIComponent(employeeId)}/deficit-period${period ? `?period=${encodeURIComponent(period)}` : ''}`,
    ),
  deficitSettlePreview: (employeeId: string, data: { period: string; alDays: number; unpaidDays: number; unpaidMinutes: number }) =>
    request<{ status: string; preview: DeficitSettlementPreview }>(
      `/api/attendance/employee/${encodeURIComponent(employeeId)}/deficit-period/settle/preview`,
      { method: 'POST', body: JSON.stringify(data) },
    ),
  deficitSettle: (employeeId: string, data: { period: string; alDays: number; unpaidDays: number; unpaidMinutes: number; reason: string; approvedBy: string; allowOutstanding?: boolean }) =>
    request<{ status: string; message: string; id: string; outstandingId: string | null; view: DeficitPeriodView }>(
      `/api/attendance/employee/${encodeURIComponent(employeeId)}/deficit-period/settle`,
      { method: 'POST', body: JSON.stringify(data) },
    ),
  deficitPenaltyPreview: (employeeId: string, data: { period: string; option: 'NONE' | 'OPTION_1' | 'OPTION_2' }) =>
    request<{ status: string; preview: DeficitPenaltyPreview }>(
      `/api/attendance/employee/${encodeURIComponent(employeeId)}/deficit-period/penalty/preview`,
      { method: 'POST', body: JSON.stringify(data) },
    ),
  deficitPenalty: (employeeId: string, data: { period: string; option: 'NONE' | 'OPTION_1' | 'OPTION_2'; reason: string; approvedBy: string; allowOutstanding?: boolean }) =>
    request<{ status: string; message: string; id: string; outstandingId: string | null; view: DeficitPeriodView }>(
      `/api/attendance/employee/${encodeURIComponent(employeeId)}/deficit-period/penalty`,
      { method: 'POST', body: JSON.stringify(data) },
    ),
  leaveOutstandingAdjustments: (employeeId: string) =>
    request<{ status: string; outstandingDays: number; adjustments: LeaveOutstandingAdjustment[] }>(
      `/api/leave/employee/${encodeURIComponent(employeeId)}/outstanding-adjustments`,
    ),

  fetchApproachingAnniversaries: (date?: string) =>
    request<{ status: string; employees: ApproachingAnniversaryEmployee[] }>(
      `/api/leave/carry-forward/approaching${date ? `?date=${encodeURIComponent(date)}` : ''}`
    ),

  recordCarryForward: (data: { employeeId: string; approvedDays: number; notes?: string }) =>
    request<{ status: string; message: string; record: unknown; balance: LeaveBalanceDetails }>(
      '/api/leave/carry-forward/record',
      {
        method: 'POST',
        body: JSON.stringify(data),
      }
    ),

  fetchEmployeeLeaveCycles: (employeeId: string) =>
    request<{ status: string; employeeId: string; currentBalance: LeaveBalanceDetails; cycles: HistoricalLeaveCycle[] }>(
      `/api/leave/employee/${encodeURIComponent(employeeId)}/cycles`
    ),

  fetchEmployeeMonthlyLeaveReport: (employeeId: string, month?: string) =>
    request<{ status: string; report: MonthlyLeaveReport }>(
      `/api/leave/employee/${encodeURIComponent(employeeId)}/monthly-report${month ? `?month=${encodeURIComponent(month)}` : ''}`
    ),

  leaveTypes: () =>
    request<{ status: string; types: LeaveTypeItem[] }>(
      '/api/leave/types',
    ),

  documentTypes: () =>
    request<{ status: string; types: DocumentTypeOption[] }>(
      '/api/documents/types',
    ),

  pendingDocuments: () =>
    request<{ status: string; pendingDocuments: PendingVerificationDoc[] }>(
      '/api/documents/pending-verification',
    ),

  verifyDocument: (documentId: string) =>
    request<{ status: string; documentId: string; verificationStatus: string }>(
      `/api/documents/${encodeURIComponent(documentId)}/verify`,
      {
        method: 'POST',
      },
    ),

  rejectDocument: (documentId: string, reason: string) =>
    request<{ status: string; documentId: string; verificationStatus: string }>(
      `/api/documents/${encodeURIComponent(documentId)}/reject`,
      {
        method: 'POST',
        body: JSON.stringify({ reason }),
      },
    ),

  employeeKycChecklist: (employeeId: string) =>
    request<KycChecklistResponse & { status: string }>(
      `/api/documents/employee/${encodeURIComponent(employeeId)}/kyc-checklist`,
    ),

  employeeDocuments: (employeeId: string) =>
    request<{ status: string; documents: EmployeeDocumentItem[] }>(
      `/api/documents/employee/${encodeURIComponent(employeeId)}`,
    ),

  uploadDocument: (employeeId: string, formData: FormData) => {
    const key = getKey();
    return fetch(`/api/documents/employee/${encodeURIComponent(employeeId)}`, {
      method: 'POST',
      headers: {
        ...(key ? { 'X-Session-Token': key } : {}),
      },
      body: formData,
    }).then(async (res) => {
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || 'Upload failed');
      return data;
    });
  },

  documentDownloadToken: (documentId: string) =>
    request<{ status: string; token: string; expiresInMs: number }>(
      `/api/documents/${encodeURIComponent(documentId)}/download-token`,
      {
        method: 'POST',
      },
    ),

  archiveDocument: (documentId: string, reason?: string) =>
    request<{ status: string }>(
      `/api/documents/${encodeURIComponent(documentId)}/archive`,
      {
        method: 'POST',
        body: JSON.stringify({ reason }),
      },
    ),

  deleteDocument: (documentId: string) =>
    request<{ status: string; deleted: boolean }>(
      `/api/documents/${encodeURIComponent(documentId)}`,
      {
        method: 'DELETE',
      },
    ),

  notifications: (all = false) =>
    request<NotificationsResponse>(
      `/api/notifications${all ? '?all=true' : ''}`,
    ),

  markNotificationRead: (id?: string) =>
    request<{ status: string }>('/api/notifications/read', {
      method: 'POST',
      body: JSON.stringify({ id: id || null }),
    }),

  dismissNotification: (id: string) =>
    request<{ status: string }>(
      `/api/notifications/${encodeURIComponent(id)}/dismiss`,
      {
        method: 'POST',
      },
    ),

  // -------------------------------------------------------------------------
  // Payroll (2.13)
  // -------------------------------------------------------------------------

  payrollPeriods: () =>
    request<{ status: string; periods: PayrollPeriod[] }>('/api/payroll/periods'),

  // cutoffDate and payDate are optional on a manual period: without a
  // cut-off its deductions run to its end date.
  createPayrollPeriod: (
    name: string,
    startDate: string,
    endDate: string,
    exchangeRate?: number,
    options: {
      cutoffDate?: string | null;
      payDate?: string | null;
      processingFee?: number;
      processingFeeType?: 'DEDUCTION' | 'ADDITION';
    } = {},
  ) =>
    request<{ status: string; period: PayrollPeriod }>('/api/payroll/periods', {
      method: 'POST',
      body: JSON.stringify({
        name, startDate, endDate, exchangeRate,
        cutoffDate: options.cutoffDate ?? null,
        payDate: options.payDate ?? null,
        processingFee: options.processingFee ?? 0,
        processingFeeType: options.processingFeeType ?? 'DEDUCTION',
      }),
    }),

  updatePeriodExchangeRate: (periodId: string, exchangeRate: number) =>
    request<{ status: string; exchangeRate: number }>(
      `/api/payroll/periods/${encodeURIComponent(periodId)}/exchange-rate`,
      {
        method: 'POST',
        body: JSON.stringify({ exchangeRate }),
      },
    ),

  // A % of each employee's gross pay; 0 removes it. Undecided fee lines are
  // recalculated, decided ones are left as decided.
  updatePeriodProcessingFee: (periodId: string, processingFee: number, processingFeeType: 'DEDUCTION' | 'ADDITION') =>
    request<{
      status: string; processingFee: number; processingFeeType: 'DEDUCTION' | 'ADDITION';
      processingFeeBasis: 'PERCENT'; lines: number; removed: number; decidedUnchanged: number; message: string;
    }>(
      `/api/payroll/periods/${encodeURIComponent(periodId)}/processing-fee`,
      { method: 'POST', body: JSON.stringify({ processingFee, processingFeeType }) },
    ),

  payrollPrepare: (periodId: string, basis?: string) =>
    request<{ status: string } & PayrollPrepareSheet>(
      `/api/payroll/periods/${encodeURIComponent(periodId)}/prepare${basis ? `?basis=${encodeURIComponent(basis)}` : ''}`,
    ),

  closePayrollPeriod: (periodId: string) =>
    request<{ status: string; period: PayrollPeriod }>(
      `/api/payroll/periods/${encodeURIComponent(periodId)}/close`,
      { method: 'POST' },
    ),

  getDailyRateBasis: () =>
    request<{ status: string; basis: string }>('/api/payroll/settings/daily-rate-basis'),

  setDailyRateBasis: (basis: string) =>
    request<{ status: string; basis: string }>(
      '/api/payroll/settings/daily-rate-basis',
      { method: 'POST', body: JSON.stringify({ basis }) },
    ),

  addPayrollException: (
    periodId: string,
    data: {
      employeeId: string;
      amount: number;
      type: string;
      explanation: string;
      autoApprove?: boolean;
    },
  ) =>
    request<{ status: string; exception: unknown }>(
      `/api/payroll/periods/${encodeURIComponent(periodId)}/exception`,
      { method: 'POST', body: JSON.stringify(data) },
    ),

  // ---- The monthly run: review, approve, pay ------------------------------
  // Refusals throw ApiError; its `body` is a PayrollRunErrorBody.

  /** Read-only: rows, ROUTINE/ATTENTION lines, employee flags, totals and the preflight. */
  payrollReview: (periodId: string, basis?: string, forceSync?: boolean) => {
    const params = new URLSearchParams();
    if (basis) params.set('basis', basis);
    if (forceSync) params.set('forceSync', 'true');
    const qs = params.toString();
    return request<{ status: string } & PayrollReviewSheet>(
      `/api/payroll/periods/${encodeURIComponent(periodId)}/review${qs ? `?${qs}` : ''}`,
    );
  },

  /** Read-only: what would make approving this run wrong right now. */
  payrollPreflight: (periodId: string) =>
    request<{ status: string } & PayrollPreflightResponse>(
      `/api/payroll/periods/${encodeURIComponent(periodId)}/preflight`,
    ),

  /** Creates PROPOSED lines for anything new; safe to repeat. Needs payroll.approve. */
  generatePayrollDeductions: (periodId: string) =>
    request<{ status: string } & PayrollGenerateResult>(
      `/api/payroll/periods/${encodeURIComponent(periodId)}/generate-deductions`,
      { method: 'POST' },
    ),

  /** IN_REVIEW (or OPEN, generated first) -> PUBLISHED, writing every payslip. */
  approvePayrollRun: (periodId: string, body: PayrollApproveRunRequest) =>
    request<{ status: string } & PayrollApproveRunResult>(
      `/api/payroll/periods/${encodeURIComponent(periodId)}/approve-run`,
      { method: 'POST', body: JSON.stringify(body) },
    ),

  /** PUBLISHED -> PAID, once the money has gone out. */
  markPayrollPaid: (periodId: string, note: string | null) =>
    request<{ status: string } & PayrollMarkPaidResult>(
      `/api/payroll/periods/${encodeURIComponent(periodId)}/mark-paid`,
      { method: 'POST', body: JSON.stringify({ note }) },
    ),

  payrollPayslips: (periodId: string) =>
    request<{ status: string } & PayrollPayslipsResponse>(
      `/api/payroll/periods/${encodeURIComponent(periodId)}/payslips`,
    ),

  payrollAdjustments: (periodId: string) =>
    request<{ status: string; adjustments: PayrollAdjustment[] }>(
      `/api/payroll/periods/${encodeURIComponent(periodId)}/adjustments`,
    ),

  proposePayrollAdjustment: (
    periodId: string,
    employeeId: string,
    adjustmentType: string,
    calculatedDays: number | null,
    calculatedAmount: number,
    explanation: string,
  ) =>
    request<{ status: string; adjustment: PayrollAdjustment }>(
      `/api/payroll/periods/${encodeURIComponent(periodId)}/adjustments`,
      {
        method: 'POST',
        body: JSON.stringify({ employeeId, adjustmentType, calculatedDays, calculatedAmount, explanation }),
      },
    ),

  decidePayrollAdjustment: (
    adjId: string,
    decision: 'APPROVED' | 'REJECTED',
    notes: string,
    approvedDays?: number | null,
    approvedAmount?: number | null,
  ) =>
    request<{ status: string }>(
      `/api/payroll/adjustments/${encodeURIComponent(adjId)}/decide`,
      {
        method: 'POST',
        body: JSON.stringify({ decision, notes, approvedDays: approvedDays ?? null, approvedAmount: approvedAmount ?? null }),
      },
    ),

  starterPreview: (employeeId: string, from: string, to: string) =>
    request<{ status: string; calculation: StarterCalculation }>(
      `/api/payroll/employee/${encodeURIComponent(employeeId)}/starter?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
    ),

  leaverPreview: (employeeId: string, lastWorkingDate: string) =>
    request<{ status: string; calculation: LeaverCalculation }>(
      `/api/payroll/employee/${encodeURIComponent(employeeId)}/leaver?lastWorkingDate=${encodeURIComponent(lastWorkingDate)}`,
    ),

  employeeSalary: (employeeId: string) =>
    request<{ status: string; onDate: string; current: SalaryRecord | SalaryBlocked; history: (SalaryRecord & { from: string; to: string | null; reason: string; setBy: string; setAt: string })[] }>(
      `/api/payroll/employee/${encodeURIComponent(employeeId)}/salary`,
    ),

  setEmployeeSalary: (
    employeeId: string,
    data: {
      amount: number;
      effectiveFrom: string;
      reason: string;
      currency?: string;
      payFrequency?: string;
    },
  ) =>
    request<{ status: string; salary: SalaryRecord; message: string }>(
      `/api/payroll/employee/${encodeURIComponent(employeeId)}/salary`,
      {
        method: 'POST',
        body: JSON.stringify(data),
      },
    ),

  // ---- Monthly invoices ----------------------------------------------------
  // Built on request from the stored template; nothing but the template is
  // stored. Refusals throw ApiError with an InvoiceErrorCode in `code`.

  /** Final for a published / paid month, a live draft for an open one. */
  payrollInvoice: (periodId: string, employeeId: string) =>
    request<{ status: string; invoice: InvoiceStatement }>(
      `/api/payroll/periods/${encodeURIComponent(periodId)}/invoices/${encodeURIComponent(employeeId)}`,
    ),

  /** The invoice filled into its Word template. NO_TEMPLATE (409) until one is uploaded. */
  payrollInvoiceDocx: (periodId: string, employeeId: string) =>
    download(
      `/api/payroll/periods/${encodeURIComponent(periodId)}/invoices/${encodeURIComponent(employeeId)}/docx`,
      'invoice.docx',
    ),

  /** Every published invoice of an approved month; NOT_FINAL (409) otherwise. */
  payrollInvoicesZip: (periodId: string) =>
    download(`/api/payroll/periods/${encodeURIComponent(periodId)}/invoices.zip`, 'invoices.zip'),

  /** Combined multi-tab Excel workbook containing all employee invoices and a summary sheet. */
  payrollInvoicesExcel: (periodId: string) =>
    download(`/api/payroll/periods/${encodeURIComponent(periodId)}/invoices.xlsx`, 'payroll_invoices.xlsx'),

  invoiceTemplate: () =>
    request<{ status: string } & InvoiceTemplateResponse>('/api/payroll/invoice-template'),

  /** A .docx (max 4 MB). The new version becomes active; 400 names what is wrong with it. */
  uploadInvoiceTemplate: (file: File, name?: string) => {
    const form = new FormData();
    form.append('file', file);
    if (name && name.trim()) form.append('name', name.trim());
    return upload<{ status: string } & InvoiceTemplateUploadResult>('/api/payroll/invoice-template', form);
  },

  invoiceTemplateFile: (templateId: string) =>
    download(
      `/api/payroll/invoice-template/${encodeURIComponent(templateId)}/file`,
      'invoice_template.docx',
    ),

  // -------------------------------------------------------------------------
  // Settings & Configuration
  // -------------------------------------------------------------------------

  getSettings: () =>
    request<{ status: string; settings: Record<string, string> }>('/api/admin/settings'),

  updateSetting: (key: string, value: string) =>
    request<{ status: string; key: string; value: string }>('/api/admin/settings', {
      method: 'POST',
      body: JSON.stringify({ key, value }),
    }),

  updateSettingsBatch: (settings: Record<string, string>) =>
    request<{ status: string; settings: Record<string, string> }>('/api/admin/settings/batch', {
      method: 'POST',
      body: JSON.stringify({ settings }),
    }),

  testEmailConnection: (data: {
    to: string;
    deliveryMethod?: string;
    smtpHost?: string;
    smtpPort?: string | number;
    smtpSecure?: string | boolean;
    smtpUser?: string;
    smtpPass?: string;
    fromName?: string;
    fromAddress?: string;
  }) =>
    request<{ status: string; message: string; messageId?: string }>('/api/admin/email/test', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  getMicrosoftAuthUrl: (redirectUri?: string) =>
    request<{ status: string; url: string; redirectUri: string }>(
      `/api/admin/email/microsoft/auth-url${redirectUri ? `?redirectUri=${encodeURIComponent(redirectUri)}` : ''}`,
    ),

  disconnectMicrosoftOAuth: () =>
    request<{ status: string }>('/api/admin/email/microsoft/disconnect', {
      method: 'POST',
    }),

  // -------------------------------------------------------------------------
  // App Releases & OTA Manager
  // -------------------------------------------------------------------------

  getReleases: () =>
    request<{ status: string; releases: AppReleaseItem[]; config: OtaConfig }>('/api/admin/releases'),

  createRelease: (data: {
    versionName: string;
    versionCode: number;
    platform?: string;
    fileName?: string;
    fileSize?: number;
    downloadUrl: string;
    sha256?: string;
    releaseNotes?: string;
    mandatory?: boolean;
  }) =>
    request<{ status: string; release: AppReleaseItem }>('/api/admin/releases', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  updateRelease: (
    id: string,
    data: { active?: boolean; mandatory?: boolean; releaseNotes?: string; sha256?: string }
  ) =>
    request<{ status: string; release: AppReleaseItem }>(
      `/api/admin/releases/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(data),
      }
    ),

  deleteRelease: (id: string) =>
    request<{ status: string; success: boolean }>(
      `/api/admin/releases/${encodeURIComponent(id)}`,
      { method: 'DELETE' }
    ),

  updateOtaConfig: (data: Partial<OtaConfig>) =>
    request<{ status: string; message: string }>('/api/admin/releases/config', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  fetchWorkstations: () =>
    request<{ status: string; dateKey: string; workstations: WorkstationItem[] }>('/api/admin/workstations'),

  requestLiveStream: (deviceId: string) =>
    request<LiveStreamRequestResponse>(`/api/admin/workstations/${encodeURIComponent(deviceId)}/request-stream`, {
      method: 'POST',
    }),

  /** `since` = timestamp of the frame already on screen; the image is omitted if nothing newer exists. */
  fetchLiveFrame: (deviceId: string, since?: number | null) =>
    request<LiveFrameResponse>(
      `/api/admin/workstations/${encodeURIComponent(deviceId)}/live-frame${since ? `?since=${since}` : ''}`,
    ),

  stopLiveStream: (deviceId: string) =>
    request<{ status: string; message: string }>(`/api/admin/workstations/${encodeURIComponent(deviceId)}/stop-stream`, {
      method: 'POST',
    }),

  fetchAnomalies: () =>
    request<{ status: string; anomalies: ProcessAnomalyItem[] }>('/api/admin/anomalies'),

  fetchAppUsage: (date?: string) =>
    request<{ status: string; dateKey: string; appUsage: AppUsageItem[]; domainUsage?: DomainUsageItem[] }>(`/api/admin/app-usage${date ? `?date=${encodeURIComponent(date)}` : ''}`),

  fetchEmployeeAppBacklog: (employeeId: string, startDate?: string, endDate?: string) => {
    const params = new URLSearchParams();
    if (startDate) params.set('startDate', startDate);
    if (endDate) params.set('endDate', endDate);
    const qs = params.toString();
    return request<EmployeeAppBacklog>(
      `/api/admin/employees/${encodeURIComponent(employeeId)}/app-backlog${qs ? `?${qs}` : ''}`
    );
  },

  resolveAnomaly: (id: string) =>
    request<{ status: string }>(`/api/admin/anomalies/${encodeURIComponent(id)}/resolve`, {
      method: 'POST',
    }),

  fetchComplaints: (params?: { status?: string; category?: string; search?: string }) => {
    const q = new URLSearchParams();
    if (params?.status && params.status !== 'ALL') q.set('status', params.status);
    if (params?.category && params.category !== 'ALL') q.set('category', params.category);
    if (params?.search) q.set('search', params.search);
    const qs = q.toString();
    return request<{ status: string; count: number; complaints: ComplaintRecord[] }>(
      `/api/complaints${qs ? `?${qs}` : ''}`
    );
  },

  fetchComplaintDetails: (id: string) =>
    request<{ status: string; complaint: ComplaintRecord }>(
      `/api/complaints/${encodeURIComponent(id)}`
    ),

  updateComplaintStatus: (
    id: string,
    data: { status?: ComplaintStatus; hrNotes?: string; resolutionNotes?: string }
  ) =>
    request<{
      status: string;
      id: string;
      referenceNumber: string;
      complaintStatus: ComplaintStatus;
      hrNotes?: string;
      resolutionNotes?: string;
      resolvedAt?: number | null;
      resolvedAtFormatted?: string | null;
      resolvedBy?: string | null;
    }>(`/api/complaints/${encodeURIComponent(id)}/status`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  fetchComplaintCategories: () =>
    request<{ status: string; categories: string[]; statuses: ComplaintStatus[] }>(
      '/api/complaints/categories'
    ),

  fetchScreenshotStats: () =>
    request<import('./types').ScreenshotStorageStats>('/api/admin/screenshots/storage-stats'),

  fetchEmployeeScreenshots: (employeeId: string, dateKey?: string) => {
    const qs = dateKey ? `?dateKey=${encodeURIComponent(dateKey)}` : '';
    return request<import('./types').EmployeeScreenshotsResponse>(
      `/api/admin/screenshots/employee/${encodeURIComponent(employeeId)}${qs}`
    );
  },

  updateScreenshotConfig: (
    employeeId: string,
    data: { enabled: boolean; intervalMinutes: number; mode: 'ACTIVE_ONLY' | 'CONTINUOUS' }
  ) =>
    request<{
      status: string;
      message: string;
      config: { enabled: boolean; intervalMinutes: number; mode: string };
    }>(`/api/admin/screenshots/employee/${encodeURIComponent(employeeId)}/config`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),

  deleteScreenshots: (shotIds: string[]) =>
    request<{ status: string; deletedCount: number; freedBytes: number }>(
      '/api/admin/screenshots',
      {
        method: 'DELETE',
        body: JSON.stringify({ shotIds }),
      }
    ),

  bulkPurgeScreenshots: (data: { employeeId?: string; dateKey?: string; olderThanDays?: number }) =>
    request<{ status: string; purgedCount: number; freedBytes: number }>(
      '/api/admin/screenshots/bulk-purge',
      {
        method: 'DELETE',
        body: JSON.stringify(data),
      }
    ),

  updateAutoRetention: (data: { retentionDays: number; quotaGb?: number; runPurgeNow?: boolean }) =>
    request<{ status: string; retentionDays: number; quotaGb: number; purgedCount: number; freedBytes: number }>(
      '/api/admin/screenshots/auto-retention',
      {
        method: 'POST',
        body: JSON.stringify(data),
      }
    ),

  fetchShifts: () =>
    request<{
      status: string;
      shifts: import('./types').ShiftPattern[];
    }>('/api/shifts'),

  createShift: (data: {
    name: string;
    startTime: string;
    endTime: string;
    workingDays?: string;
    permittedBreakMinutes?: number;
    dayEquivalentMinutes?: number;
    graceMinutes?: number;
  }) =>
    request<{ status: string; message: string; shift: import('./types').ShiftPattern }>('/api/shifts', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  updateShift: (id: string, data: Partial<import('./types').ShiftPattern>) =>
    request<{ status: string; message: string }>(`/api/shifts/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),

  getEmployeeShiftAssignment: (employeeId: string) =>
    request<{
      status: string;
      employee: {
        id: string;
        name: string;
        workMode: 'IN_OFFICE' | 'REMOTE' | 'HYBRID';
        remoteAllowed: boolean;
        overtimeCounted: boolean;
        flexibleHours?: boolean;
        flexibleTargetMinutes?: number | null;
        schedule: {
          patternId: string;
          patternName: string;
          startTime: string;
          endTime: string;
          graceMinutes: number;
          permittedBreakMinutes: number;
          dayEquivalentMinutes: number;
          workingDays: string;
          overtimeCounted: boolean;
          flexibleHours?: boolean;
          flexibleTargetMinutes?: number | null;
        };
      };
    }>(`/api/shifts/assign/${encodeURIComponent(employeeId)}`),

  assignEmployeeShift: (
    employeeId: string,
    data: {
      workingPatternId?: string | null;
      customShift?: import('./types').CustomShiftInput;
      workMode?: 'IN_OFFICE' | 'REMOTE' | 'HYBRID';
      remoteAllowed?: boolean;
      overtimeCounted?: boolean;
      flexibleHours?: boolean;
      flexibleTargetMinutes?: number | null;
    }
  ) =>
    request<{
      status: string;
      message: string;
      employee: {
        id: string;
        workMode: 'IN_OFFICE' | 'REMOTE' | 'HYBRID';
        remoteAllowed: boolean;
        overtimeCounted: boolean;
        flexibleHours?: boolean;
        flexibleTargetMinutes?: number | null;
        schedule: any;
      };
    }>(`/api/shifts/assign/${encodeURIComponent(employeeId)}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),

  fetchEmployeeBreaksOnDate: (employeeId: string, dateKey: string) =>
    request<import('./types').DayBreaksInfo>(
      `/api/shifts/breaks/${encodeURIComponent(employeeId)}/${encodeURIComponent(dateKey)}`
    ),

  addManualBreak: (data: import('./types').ManualBreakInput) =>
    request<{
      status: string;
      message: string;
      previousBreakMinutes?: number;
      breakRecord?: any;
      record?: any;
      dayView: any;
    }>('/api/shifts/manual-break', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  downloadReport: async (params: {
    from?: string;
    to?: string;
    employeeId?: string;
    workStatus?: string;
    format?: 'xlsx' | 'csv';
  }): Promise<DownloadedFile> => {
    const qs = new URLSearchParams();
    if (params.from) qs.set('from', params.from);
    if (params.to) qs.set('to', params.to);
    if (params.employeeId) qs.set('employeeId', params.employeeId);
    if (params.workStatus) qs.set('workStatus', params.workStatus);
    if (params.format) qs.set('format', params.format);
    const fallbackName = `workforce_report_${params.from || ''}_${params.to || ''}.${params.format === 'csv' ? 'csv' : 'xlsx'}`;
    return download(`/api/reports/export?${qs.toString()}`, fallbackName);
  },

  previewReport: (params: {
    from?: string;
    to?: string;
    employeeId?: string;
    workStatus?: string;
  }) => {
    const qs = new URLSearchParams();
    if (params.from) qs.set('from', params.from);
    if (params.to) qs.set('to', params.to);
    if (params.employeeId) qs.set('employeeId', params.employeeId);
    if (params.workStatus) qs.set('workStatus', params.workStatus);
    return request<{
      status: string;
      meta: any;
      overallSummary: any[];
      employees: any[];
    }>(`/api/reports/preview?${qs.toString()}`);
  },

  addPeriodAdjustment: (data: {
    employeeId: string;
    periodStart: string;
    periodEnd: string;
    creditMinutes: number;
    reason: string;
    kind?: 'EXTRA_TIME' | 'DEFICIT_FIX';
  }) =>
    request<{
      status: string;
      message: string;
      adjustment: any;
    }>('/api/reports/period-adjustment', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  getPeriodAdjustments: (employeeId: string, periodStart?: string, periodEnd?: string) => {
    const qs = new URLSearchParams();
    if (periodStart) qs.set('periodStart', periodStart);
    if (periodEnd) qs.set('periodEnd', periodEnd);
    return request<{
      status: string;
      adjustments: any[];
    }>(`/api/reports/period-adjustments/${encodeURIComponent(employeeId)}?${qs.toString()}`);
  },

  deletePeriodAdjustment: (id: string) =>
    request<{
      status: string;
      message: string;
    }>(`/api/reports/period-adjustments/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
};



