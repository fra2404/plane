/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useEffect, useMemo, useState } from "react";
import { observer } from "mobx-react";
import { useParams } from "next/navigation";
// plane imports
import { EUserPermissions, EUserPermissionsLevel } from "@plane/constants";
import { useTranslation } from "@plane/i18n";
import { TOAST_TYPE, setToast } from "@plane/propel/toast";
import type {
  TWorkspaceWorklogLogEntry,
  TWorkspaceWorklogLogParams,
  TWorkspaceWorklogMonthProjectUserTotal,
  TWorkspaceWorklogSummary,
  TWorkspaceWorklogUserTotal,
  TWorklogPayment,
  TWorklogPaymentKind,
} from "@plane/types";
import { formatWorklogDuration } from "@plane/utils";
// components
import { NotAuthorizedView } from "@/components/auth-screens/not-authorized-view";
import { PageHead } from "@/components/core/page-title";
// services
import { IntranetService } from "@/services/intranet.service";
import { IssueService } from "@/services/issue";
import { WorkspaceService } from "@/services/workspace.service";
// hooks
import { useUserPermissions } from "@/hooks/store/user";
import { useProject } from "@/hooks/store/use-project";
import { useWorkspace } from "@/hooks/store/use-workspace";

const issueService = new IssueService();
const intranetService = new IntranetService();
const workspaceService = new WorkspaceService();

const monthEnd = (month: string) => {
  const [year, monthNumber] = month.split("-").map(Number);
  const lastDay = new Date(year, monthNumber, 0).getDate();
  return `${month}-${String(lastDay).padStart(2, "0")}`;
};

const formatMonth = (month: string) => {
  const date = new Date(`${month}-01T12:00:00`);
  if (Number.isNaN(date.getTime())) return month;
  return date.toLocaleDateString(undefined, { year: "numeric", month: "long" });
};

const hours = (seconds: number) => (seconds / 3600).toFixed(1);

// Sub-tenth residuals would render as "0.0" decimal hours; show them in
// minutes/seconds so a still-due group never looks fully paid.
const formatResidual = (seconds: number) => {
  if (seconds > 0 && seconds < 360) return formatWorklogDuration(seconds);
  return hours(seconds);
};

// Residuals under one minute come from decimal-hour rounding (e.g. 2.33h
// instead of 2h20m) and should not keep a group in "Da pagare".
const RESIDUAL_TOLERANCE_SECONDS = 60;

const paymentKey = (month: string, projectId: string, actorId: string) => `${month}|${projectId}|${actorId}`;

type TPaymentDraft = {
  paid_at?: string;
  hours?: string;
  durationSeconds?: number;
  kind?: TWorklogPaymentKind;
  amount?: string;
  note?: string;
};

const hoursToInput = (seconds: number) => {
  const value = Number((seconds / 3600).toFixed(2));
  return value ? String(value) : "";
};

const inputToSeconds = (value: string | undefined) => Math.round((Number(value) || 0) * 3600);

type TMemberMultiSelectOption = { id: string; label: string };

function MemberMultiSelect({
  options,
  value,
  onChange,
}: {
  options: TMemberMultiSelectOption[];
  value: string[];
  onChange: (value: string[]) => void;
}) {
  const label =
    value.length === 0
      ? "Tutti i membri"
      : value.length === 1
        ? (options.find((option) => option.id === value[0])?.label ?? "1 membro selezionato")
        : `${value.length} membri selezionati`;

  return (
    <details className="relative">
      <summary className="flex cursor-pointer list-none items-center gap-1 rounded-md border border-subtle bg-surface-1 px-2.5 py-1.5 text-body-sm-regular text-primary outline-none [&::-webkit-details-marker]:hidden">
        {label}
        <span className="text-10 text-tertiary">▾</span>
      </summary>
      <div className="shadow-lg absolute left-0 z-30 mt-1 max-h-64 w-64 overflow-y-auto rounded-md border border-subtle bg-surface-1 p-2">
        <label className="flex cursor-pointer items-center gap-2 rounded px-1 py-1 text-body-sm-regular text-primary hover:bg-surface-2">
          <input type="checkbox" checked={value.length === 0} onChange={() => onChange([])} />
          Tutti i membri
        </label>
        <div className="my-1 border-t border-subtle" />
        {options.map((option) => {
          const checked = value.includes(option.id);
          return (
            <label
              key={option.id}
              className="flex cursor-pointer items-center gap-2 rounded px-1 py-1 text-body-sm-regular text-primary hover:bg-surface-2"
            >
              <input
                type="checkbox"
                checked={checked}
                onChange={() => onChange(checked ? value.filter((id) => id !== option.id) : [...value, option.id])}
              />
              <span className="truncate">{option.label}</span>
            </label>
          );
        })}
      </div>
    </details>
  );
}

export const WorkspaceWorklogsRecap = observer(function WorkspaceWorklogsRecap() {
  const { workspaceSlug } = useParams();
  const { t } = useTranslation();
  const { currentWorkspace } = useWorkspace();
  const { workspaceUserInfo, allowPermissions } = useUserPermissions();
  const { updateProject, getProjectById } = useProject();

  const [overview, setOverview] = useState<TWorkspaceWorklogSummary | null>(null);
  const [summary, setSummary] = useState<TWorkspaceWorklogSummary | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [hasError, setHasError] = useState(false);
  const [selectedMonth, setSelectedMonth] = useState<string>("all");
  const [budgetDraft, setBudgetDraft] = useState<Record<string, { general?: string; month?: string }>>({});
  const [savingBudget, setSavingBudget] = useState<string | null>(null);
  const [paymentEditDraft, setPaymentEditDraft] = useState<Record<string, TPaymentDraft>>({});
  const [paymentNewDraft, setPaymentNewDraft] = useState<Record<string, TPaymentDraft>>({});
  const [savingPayment, setSavingPayment] = useState<string | null>(null);
  const [savingSettlementFlag, setSavingSettlementFlag] = useState<string | null>(null);
  const [logEntries, setLogEntries] = useState<TWorkspaceWorklogLogEntry[]>([]);
  const [logMeta, setLogMeta] = useState<{ total: number; duration: number }>({ total: 0, duration: 0 });
  const [logLoading, setLogLoading] = useState(false);
  const [logFilters, setLogFilters] = useState<{
    actor_ids: string[];
    project_id: string;
    date_from: string;
    date_to: string;
  }>({ actor_ids: [], project_id: "", date_from: "", date_to: "" });
  const [clients, setClients] = useState<{ id: string; name: string }[]>([]);
  const [activeTab, setActiveTab] = useState<"summary" | "payments" | "log" | "projects" | "members" | "workitems">(
    "payments"
  );
  const [paymentFilter, setPaymentFilter] = useState<"all" | "due" | "paid">("due");
  const [paymentActorIds, setPaymentActorIds] = useState<string[]>([]);
  const [paymentProjectId, setPaymentProjectId] = useState("");
  const [logSort, setLogSort] = useState<{
    key: "logged_at" | "actor" | "project" | "issue" | "duration";
    dir: "asc" | "desc";
  }>({ key: "logged_at", dir: "desc" });

  const canAdmin = allowPermissions([EUserPermissions.ADMIN], EUserPermissionsLevel.WORKSPACE);

  const projectTotals = summary?.project_totals ?? overview?.project_totals ?? [];

  const setDraft = (projectId: string, key: "general" | "month", value: string) =>
    setBudgetDraft((prev) => ({ ...prev, [projectId]: { ...prev[projectId], [key]: value } }));

  const fetchSummary = async () => {
    if (!workspaceSlug || !canAdmin) return;
    setIsLoading(true);
    setHasError(false);
    const params =
      selectedMonth === "all" ? undefined : { date_from: `${selectedMonth}-01`, date_to: monthEnd(selectedMonth) };
    try {
      const response = await issueService.fetchWorkspaceWorklogSummary(workspaceSlug, params);
      setSummary(response);
    } catch {
      setHasError(true);
    } finally {
      setIsLoading(false);
    }
  };

  const refreshSummaries = async () => {
    if (!workspaceSlug || !canAdmin) return;
    const params =
      selectedMonth === "all" ? undefined : { date_from: `${selectedMonth}-01`, date_to: monthEnd(selectedMonth) };
    try {
      const [filtered, full] = await Promise.all([
        issueService.fetchWorkspaceWorklogSummary(workspaceSlug, params),
        issueService.fetchWorkspaceWorklogSummary(workspaceSlug),
      ]);
      setSummary(filtered);
      setOverview(full);
    } catch {
      setHasError(true);
    }
  };

  const toggleProjectUnpaid = async (projectId: string, isUnpaid: boolean) => {
    if (!workspaceSlug) return;
    setSavingSettlementFlag(`project:${projectId}`);
    try {
      await updateProject(workspaceSlug, projectId, { is_unpaid: isUnpaid });
      await refreshSummaries();
    } catch {
      setToast({ type: TOAST_TYPE.ERROR, title: "Errore", message: "Flag non retribuito non salvato." });
    } finally {
      setSavingSettlementFlag(null);
    }
  };

  const toggleMemberUnpaid = async (item: TWorkspaceWorklogUserTotal, isUnpaid: boolean) => {
    if (!workspaceSlug || !item.workspace_member_id) return;
    setSavingSettlementFlag(`member:${item.workspace_member_id}`);
    try {
      await workspaceService.updateWorkspaceMember(workspaceSlug, item.workspace_member_id, { is_unpaid: isUnpaid });
      await refreshSummaries();
    } catch {
      setToast({ type: TOAST_TYPE.ERROR, title: "Errore", message: "Flag non retribuito non salvato." });
    } finally {
      setSavingSettlementFlag(null);
    }
  };

  const saveBudget = async (projectId: string, budgetMonths: Record<string, number> | null | undefined) => {
    if (!workspaceSlug) return;
    const draft = budgetDraft[projectId] ?? {};
    const payload: { budget_hours?: number | null; budget_months?: Record<string, number> } = {};

    if (draft.general !== undefined) {
      const trimmed = draft.general.trim();
      const value = trimmed === "" ? null : Number(trimmed);
      if (value !== null && Number.isNaN(value)) return;
      payload.budget_hours = value;
    }

    if (selectedMonth !== "all" && draft.month !== undefined) {
      const nextMonths = { ...budgetMonths };
      const trimmed = draft.month.trim();
      if (trimmed === "") {
        delete nextMonths[selectedMonth];
      } else {
        const value = Number(trimmed);
        if (Number.isNaN(value)) return;
        nextMonths[selectedMonth] = value;
      }
      payload.budget_months = nextMonths;
    }

    setSavingBudget(projectId);
    try {
      await updateProject(workspaceSlug, projectId, payload);
      setBudgetDraft((prev) => {
        const next = { ...prev };
        delete next[projectId];
        return next;
      });
      await fetchSummary();
    } catch {
      // ignore; input keeps the value
    } finally {
      setSavingBudget(null);
    }
  };

  const startNewPayment = (group: { key: string; residual: number }, kind: TWorklogPaymentKind = "payment") => {
    const today = new Date().toISOString().slice(0, 10);
    setPaymentNewDraft((prev) => ({
      ...prev,
      [group.key]: {
        paid_at: today,
        hours: hoursToInput(group.residual),
        // Keep the exact residual in seconds so saving without touching the
        // hours field does not lose the rounding of the displayed value.
        durationSeconds: group.residual,
        kind,
        amount: "",
        note: "",
      },
    }));
  };

  const cancelNewPayment = (key: string) =>
    setPaymentNewDraft((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });

  const saveNewPayment = async (group: { key: string; row: TWorkspaceWorklogMonthProjectUserTotal }) => {
    if (!workspaceSlug || !group.row.project_id || !group.row.actor_id) return;
    const draft = paymentNewDraft[group.key];
    if (!draft) return;
    setSavingPayment(group.key);
    try {
      const duration = draft.durationSeconds ?? inputToSeconds(draft.hours);
      const kind = draft.kind ?? "payment";
      const isUnpaid = kind === "unpaid";
      await issueService.createWorkspaceWorklogPayment(workspaceSlug, {
        project: group.row.project_id,
        actor: group.row.actor_id,
        month: group.row.month,
        kind,
        duration,
        paid_at: draft.paid_at ? draft.paid_at : null,
        amount: isUnpaid || draft.amount === undefined || draft.amount === "" ? null : draft.amount,
        note: draft.note ?? "",
      });
      cancelNewPayment(group.key);
      await fetchSummary();
    } catch {
      // keep the draft so the value is not lost
    } finally {
      setSavingPayment(null);
    }
  };

  const savePaymentEdit = async (payment: TWorklogPayment) => {
    if (!workspaceSlug) return;
    const draft = paymentEditDraft[payment.id];
    if (!draft) return;
    setSavingPayment(payment.id);
    try {
      // Only recompute the duration when the hours field was actually edited;
      // editing date/amount/note must not reset the payment duration.
      const duration =
        draft.durationSeconds ?? (draft.hours !== undefined ? inputToSeconds(draft.hours) : payment.duration);
      const paidAt = draft.paid_at === undefined ? payment.paid_at : draft.paid_at || null;
      const amount = draft.amount === undefined ? payment.amount : draft.amount === "" ? null : draft.amount;
      const note = draft.note === undefined ? payment.note : draft.note;
      await issueService.updateWorkspaceWorklogPayment(workspaceSlug, payment.id, {
        duration,
        paid_at: paidAt,
        amount,
        note,
      });
      setPaymentEditDraft((prev) => {
        const next = { ...prev };
        delete next[payment.id];
        return next;
      });
      await fetchSummary();
    } catch {
      // keep the draft so the value is not lost
    } finally {
      setSavingPayment(null);
    }
  };

  const deletePayment = async (payment: TWorklogPayment) => {
    if (!workspaceSlug) return;
    setSavingPayment(payment.id);
    try {
      await issueService.deleteWorkspaceWorklogPayment(workspaceSlug, payment.id);
      await fetchSummary();
    } catch {
      // ignore
    } finally {
      setSavingPayment(null);
    }
  };

  // Full (unfiltered) overview: keeps the month list and per-month totals stable.
  useEffect(() => {
    if (!workspaceSlug || !canAdmin) return;
    let isActive = true;
    const load = async () => {
      try {
        const response = await issueService.fetchWorkspaceWorklogSummary(workspaceSlug);
        if (isActive) setOverview(response);
        try {
          const clientData = await intranetService.listClients(workspaceSlug);
          if (isActive) setClients((clientData ?? []).map((c) => ({ id: c.id, name: c.name })));
        } catch {
          // clients are best-effort
        }
      } catch {
        // overview is best-effort
      }
    };
    void load();
    return () => {
      isActive = false;
    };
  }, [workspaceSlug, canAdmin]);

  // Filtered detail for the selected month.
  useEffect(() => {
    if (!workspaceSlug || !canAdmin) return;
    let isActive = true;
    setIsLoading(true);
    setHasError(false);
    const params =
      selectedMonth === "all" ? undefined : { date_from: `${selectedMonth}-01`, date_to: monthEnd(selectedMonth) };
    const load = async () => {
      try {
        const response = await issueService.fetchWorkspaceWorklogSummary(workspaceSlug, params);
        if (isActive) setSummary(response);
      } catch {
        if (isActive) setHasError(true);
      } finally {
        if (isActive) setIsLoading(false);
      }
    };
    void load();
    return () => {
      isActive = false;
    };
  }, [workspaceSlug, canAdmin, selectedMonth]);

  // Flat worklog registry (all members), filterable.
  useEffect(() => {
    if (!workspaceSlug || !canAdmin) return;
    let isActive = true;
    setLogLoading(true);
    const params: TWorkspaceWorklogLogParams = { limit: 1000 };
    if (logFilters.actor_ids.length > 0) params.actor_ids = logFilters.actor_ids.join(",");
    if (logFilters.project_id) params.project_id = logFilters.project_id;
    if (logFilters.date_from) params.date_from = logFilters.date_from;
    if (logFilters.date_to) params.date_to = logFilters.date_to;
    const load = async () => {
      try {
        const response = await issueService.fetchWorkspaceWorklogLog(workspaceSlug, params);
        if (!isActive) return;
        setLogEntries(response?.results ?? []);
        setLogMeta({ total: response?.total ?? 0, duration: response?.total_duration ?? 0 });
      } catch {
        if (isActive) setLogEntries([]);
      } finally {
        if (isActive) setLogLoading(false);
      }
    };
    void load();
    return () => {
      isActive = false;
    };
  }, [workspaceSlug, canAdmin, logFilters]);

  if (workspaceUserInfo && !canAdmin) {
    return <NotAuthorizedView section="settings" className="h-auto" />;
  }

  const pageTitle = currentWorkspace?.name ? `${currentWorkspace.name} - Worklogs` : undefined;
  const userTotals = summary?.user_totals ?? [];
  const memberOptions = Array.from(
    new Map(
      userTotals
        .filter((item) => item.actor_id)
        .map((item) => [
          item.actor_id as string,
          { id: item.actor_id as string, label: item.actor_detail?.display_name ?? t("unknown_user") },
        ])
    ).values()
  );
  const rows = summary?.results ?? [];
  const months = overview?.monthly_totals ?? summary?.monthly_totals ?? [];
  const projectClientId = (projectId: string) => getProjectById(projectId)?.client ?? "";

  const assignClient = async (projectId: string, clientId: string) => {
    if (!workspaceSlug) return;
    try {
      await updateProject(workspaceSlug, projectId, { client: clientId || null });
      setToast({
        type: TOAST_TYPE.SUCCESS,
        title: "Salvato",
        message: clientId ? "Cliente associato al progetto." : "Cliente rimosso dal progetto.",
      });
      const refreshed = await issueService.fetchWorkspaceWorklogSummary(workspaceSlug);
      setOverview(refreshed);
    } catch {
      setToast({ type: TOAST_TYPE.ERROR, title: "Errore", message: "Associazione non riuscita." });
    }
  };

  const sortedLogEntries = useMemo(() => {
    // oxlint-disable-next-line unicorn/no-array-sort
    return [...logEntries].sort((a, b) => {
      const dir = logSort.dir === "asc" ? 1 : -1;
      switch (logSort.key) {
        case "actor":
          return (a.actor_detail?.display_name ?? "").localeCompare(b.actor_detail?.display_name ?? "") * dir;
        case "project":
          return a.project_name.localeCompare(b.project_name) * dir;
        case "issue":
          return a.issue_name.localeCompare(b.issue_name) * dir;
        case "duration":
          return (a.duration - b.duration) * dir;
        default:
          return a.logged_at.localeCompare(b.logged_at) * dir;
      }
    });
  }, [logEntries, logSort]);

  const toggleLogSort = (key: "logged_at" | "actor" | "project" | "issue" | "duration") =>
    setLogSort((prev) => (prev.key === key ? { key, dir: prev.dir === "asc" ? "desc" : "asc" } : { key, dir: "asc" }));

  const paymentGroups = useMemo(() => {
    const projectUserRows = summary?.monthly_project_user_totals ?? [];
    const byKey = new Map<string, TWorklogPayment[]>();
    (summary?.payments ?? []).forEach((payment) => {
      if (!payment.project_id || !payment.actor_id) return;
      const key = paymentKey(payment.month, payment.project_id, payment.actor_id);
      const list = byKey.get(key) ?? [];
      list.push(payment);
      byKey.set(key, list);
    });
    return projectUserRows
      .filter((row) => row.project_id && row.actor_id)
      .map((row) => {
        const key = paymentKey(row.month, row.project_id ?? "", row.actor_id ?? "");
        const payments = (byKey.get(key) ?? [])
          .slice()
          // oxlint-disable-next-line unicorn/no-array-sort
          .sort((a, b) => (a.paid_at ?? "").localeCompare(b.paid_at ?? ""));
        const paidDuration = row.paid_duration ?? 0;
        const isUnpaid = Boolean(row.project_is_unpaid || row.actor_is_unpaid);
        const rawResidual = isUnpaid ? 0 : Math.max(0, row.duration - paidDuration);
        const residual = rawResidual <= RESIDUAL_TOLERANCE_SECONDS ? 0 : rawResidual;
        return { key, row, payments, paidDuration, residual, isUnpaid };
      });
  }, [summary?.monthly_project_user_totals, summary?.payments]);

  const filteredPaymentGroups = useMemo(() => {
    return paymentGroups.filter((group) => {
      if (paymentFilter === "due" && group.residual <= 0) return false;
      if (paymentFilter === "paid" && group.residual > 0) return false;
      if (paymentActorIds.length > 0 && !paymentActorIds.includes(group.row.actor_id ?? "")) return false;
      if (paymentProjectId && group.row.project_id !== paymentProjectId) return false;
      return true;
    });
  }, [paymentGroups, paymentFilter, paymentActorIds, paymentProjectId]);

  return (
    <>
      <PageHead title={pageTitle} />
      <section className="size-full">
        <div className="flex flex-wrap items-center justify-between gap-4 pb-3.5">
          <h4 className="text-h3-medium">{t("common.worklogs")}</h4>
          <div className="flex items-center gap-3">
            <label className="text-body-sm-regular text-tertiary" htmlFor="worklog-month">
              {selectedMonth === "all" ? "All months" : formatMonth(selectedMonth)}
            </label>
            <select
              id="worklog-month"
              value={selectedMonth}
              onChange={(event) => setSelectedMonth(event.target.value)}
              className="rounded-md border border-subtle bg-surface-1 px-2.5 py-1.5 text-body-sm-regular text-primary outline-none"
            >
              <option value="all">All months</option>
              {months.map((item) => (
                <option key={item.month} value={item.month}>
                  {formatMonth(item.month)}
                </option>
              ))}
            </select>
            <span className="text-body-sm-regular text-tertiary">
              Total:{" "}
              <span className="font-medium text-primary">{formatWorklogDuration(summary?.total_logged_time ?? 0)}</span>
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1 border-b border-subtle pb-3">
          {(
            [
              { key: "payments", label: "Ore pagate" },
              { key: "summary", label: "Riepilogo" },
              { key: "log", label: "Registro ore" },
              { key: "projects", label: "Progetti" },
              { key: "members", label: "Membri" },
              { key: "workitems", label: "Work item" },
            ] as const
          ).map((tabItem) => (
            <button
              key={tabItem.key}
              type="button"
              onClick={() => setActiveTab(tabItem.key)}
              className={`rounded-md px-3 py-1.5 text-body-sm-medium transition ${
                activeTab === tabItem.key ? "bg-surface-2 text-primary" : "text-tertiary hover:text-primary"
              }`}
            >
              {tabItem.label}
            </button>
          ))}
        </div>

        {isLoading && <p className="py-3 text-body-sm-regular text-tertiary">{t("loading")}...</p>}

        {!isLoading && hasError && (
          <p className="py-3 text-body-sm-regular text-danger-primary">{t("something_went_wrong_please_try_again")}</p>
        )}

        {!isLoading && !hasError && (
          <div className="space-y-8">
            <div className={activeTab === "summary" ? "" : "hidden"}>
              <h5 className="pb-2 text-body-sm-medium text-secondary">By month</h5>
              {months.length === 0 ? (
                <p className="py-2 text-body-sm-regular text-tertiary">{t("activity_empty_state.no_worklogs")}</p>
              ) : (
                <div className="overflow-hidden rounded-md border border-subtle">
                  <table className="w-full table-auto text-left text-body-sm-regular">
                    <thead className="bg-surface-2 text-tertiary">
                      <tr>
                        <th className="px-3 py-2 font-medium">Month</th>
                        <th className="px-3 py-2 font-medium">{t("common.worklogs")}</th>
                        <th className="px-3 py-2 text-right font-medium">{t("common.duration")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {months.map((item) => (
                        <tr
                          key={item.month}
                          className="cursor-pointer border-t border-subtle hover:bg-surface-2"
                          onClick={() => setSelectedMonth((current) => (current === item.month ? "all" : item.month))}
                        >
                          <td className="px-3 py-2 text-primary">{formatMonth(item.month)}</td>
                          <td className="px-3 py-2 text-secondary">{item.worklog_count}</td>
                          <td className="px-3 py-2 text-right font-medium text-primary">
                            {formatWorklogDuration(item.duration)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className={activeTab === "payments" ? "" : "hidden"}>
              <h5 className="pb-2 text-body-sm-medium text-secondary">Ore pagate</h5>
              <p className="pb-3 text-body-xs-regular text-tertiary">
                Storico pagamenti per membro, progetto e mese. Puoi aggiungere più pagamenti nello stesso mese (es.
                acconto a metà mese e saldo a fine mese): il residuo &quot;da pagare&quot; si calcola automaticamente.
                {selectedMonth !== "all" && ` Mese selezionato: ${formatMonth(selectedMonth)}.`}
              </p>
              <div className="flex flex-wrap items-center gap-2 pb-3">
                {(
                  [
                    { key: "due", label: "Da pagare" },
                    { key: "paid", label: "Pagati" },
                    { key: "all", label: "Tutti" },
                  ] as const
                ).map((option) => (
                  <button
                    key={option.key}
                    type="button"
                    onClick={() => setPaymentFilter(option.key)}
                    className={`rounded-md border px-2.5 py-1 text-body-sm-regular transition ${
                      paymentFilter === option.key
                        ? "border-accent-strong bg-accent-primary text-on-color"
                        : "border-subtle text-secondary hover:bg-layer-1"
                    }`}
                  >
                    {option.label}
                  </button>
                ))}
                <MemberMultiSelect options={memberOptions} value={paymentActorIds} onChange={setPaymentActorIds} />
                <select
                  value={paymentProjectId}
                  onChange={(event) => setPaymentProjectId(event.target.value)}
                  className="rounded-md border border-subtle bg-surface-1 px-2.5 py-1.5 text-body-sm-regular text-primary outline-none"
                >
                  <option value="">Tutti i progetti</option>
                  {(summary?.project_totals ?? []).map((item) => (
                    <option key={item.project_id ?? ""} value={item.project_id ?? ""}>
                      {item.project_name}
                    </option>
                  ))}
                </select>
              </div>
              {filteredPaymentGroups.length === 0 ? (
                <p className="py-2 text-body-sm-regular text-tertiary">
                  {paymentFilter === "due"
                    ? "Nessuna ora da pagare con questi filtri."
                    : t("activity_empty_state.no_worklogs")}
                </p>
              ) : (
                <div className="space-y-3">
                  {filteredPaymentGroups.map((group) => {
                    const newDraft = paymentNewDraft[group.key];
                    return (
                      <div key={group.key} className="rounded-md border border-subtle p-3">
                        <div className="flex flex-wrap items-center justify-between gap-2 pb-2">
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-body-sm-regular">
                            <span className="font-medium text-primary">
                              {group.row.actor_detail?.display_name ?? t("unknown_user")}
                            </span>
                            <span className="text-tertiary">{group.row.project_name}</span>
                            <span className="text-tertiary">{formatMonth(group.row.month)}</span>
                          </div>
                          <div className="flex flex-wrap items-center gap-4 text-body-sm-regular">
                            <span className="text-tertiary">
                              Ore: <span className="text-primary">{hours(group.row.duration)}</span>
                            </span>
                            <span className="text-tertiary">
                              {group.isUnpaid ? "Non retribuite" : "Pagate"}:{" "}
                              <span className="text-primary">
                                {hours(group.isUnpaid ? group.row.duration : group.paidDuration)}
                              </span>
                            </span>
                            <span className={group.residual > 1 ? "font-medium text-danger-primary" : "text-tertiary"}>
                              Da pagare: {formatResidual(group.residual)}
                            </span>
                            {!group.isUnpaid && (
                              <>
                                <button
                                  type="button"
                                  onClick={() => startNewPayment(group)}
                                  className="rounded bg-accent-primary px-2 py-1 text-11 text-white"
                                >
                                  + Pagamento
                                </button>
                                <button
                                  type="button"
                                  onClick={() => startNewPayment(group, "unpaid")}
                                  className="rounded border border-subtle px-2 py-1 text-11 text-secondary"
                                >
                                  + Non retribuito
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                        <div className="overflow-hidden rounded border border-subtle">
                          <table className="w-full table-auto text-left text-body-sm-regular">
                            <thead className="bg-surface-2 text-tertiary">
                              <tr>
                                <th className="px-3 py-1.5 font-medium">Data</th>
                                <th className="px-3 py-1.5 font-medium">Ore</th>
                                <th className="px-3 py-1.5 font-medium">Importo €</th>
                                <th className="px-3 py-1.5 font-medium">Nota</th>
                                <th className="px-3 py-1.5" />
                              </tr>
                            </thead>
                            <tbody>
                              {group.payments.map((payment) => {
                                const draft = paymentEditDraft[payment.id] ?? {};
                                const paidAt = draft.paid_at ?? payment.paid_at ?? "";
                                const hoursValue = draft.hours ?? hoursToInput(payment.duration);
                                const amountValue = draft.amount ?? payment.amount ?? "";
                                const noteValue = draft.note ?? payment.note ?? "";
                                const dirty = Object.keys(draft).length > 0;
                                const isUnpaidEntry = (payment.kind ?? "payment") === "unpaid";
                                return (
                                  <tr key={payment.id} className="border-t border-subtle">
                                    <td className="px-3 py-1.5">
                                      <input
                                        type="date"
                                        value={paidAt}
                                        onChange={(event) =>
                                          setPaymentEditDraft((prev) => ({
                                            ...prev,
                                            [payment.id]: { ...prev[payment.id], paid_at: event.target.value },
                                          }))
                                        }
                                        className="rounded border border-subtle bg-surface-1 px-2 py-1 text-body-sm-regular text-primary outline-none"
                                      />
                                    </td>
                                    <td className="px-3 py-1.5">
                                      <input
                                        type="number"
                                        step="0.25"
                                        min="0"
                                        value={hoursValue}
                                        onChange={(event) =>
                                          setPaymentEditDraft((prev) => ({
                                            ...prev,
                                            [payment.id]: { ...prev[payment.id], hours: event.target.value },
                                          }))
                                        }
                                        className="w-20 rounded border border-subtle bg-surface-1 px-2 py-1 text-right text-body-sm-regular text-primary outline-none"
                                      />
                                    </td>
                                    <td className="px-3 py-1.5">
                                      {isUnpaidEntry ? (
                                        <span className="text-body-xs-regular text-tertiary">Non retribuito</span>
                                      ) : (
                                        <input
                                          type="number"
                                          step="0.01"
                                          min="0"
                                          placeholder="—"
                                          value={amountValue}
                                          onChange={(event) =>
                                            setPaymentEditDraft((prev) => ({
                                              ...prev,
                                              [payment.id]: { ...prev[payment.id], amount: event.target.value },
                                            }))
                                          }
                                          className="w-24 rounded border border-subtle bg-surface-1 px-2 py-1 text-right text-body-sm-regular text-primary outline-none"
                                        />
                                      )}
                                    </td>
                                    <td className="px-3 py-1.5">
                                      <input
                                        type="text"
                                        placeholder="—"
                                        value={noteValue}
                                        onChange={(event) =>
                                          setPaymentEditDraft((prev) => ({
                                            ...prev,
                                            [payment.id]: { ...prev[payment.id], note: event.target.value },
                                          }))
                                        }
                                        className="w-full rounded border border-subtle bg-surface-1 px-2 py-1 text-body-sm-regular text-primary outline-none"
                                      />
                                    </td>
                                    <td className="px-3 py-1.5 text-right">
                                      <div className="flex items-center justify-end gap-2">
                                        {dirty && (
                                          <button
                                            type="button"
                                            disabled={savingPayment === payment.id}
                                            onClick={() => void savePaymentEdit(payment)}
                                            className="rounded bg-accent-primary px-2 py-1 text-11 text-white disabled:opacity-50"
                                          >
                                            Salva
                                          </button>
                                        )}
                                        <button
                                          type="button"
                                          disabled={savingPayment === payment.id}
                                          onClick={() => void deletePayment(payment)}
                                          className="rounded border border-subtle px-2 py-1 text-11 text-danger-primary disabled:opacity-50"
                                        >
                                          Elimina
                                        </button>
                                      </div>
                                    </td>
                                  </tr>
                                );
                              })}

                              {newDraft && (
                                <tr className="border-t border-subtle bg-surface-2">
                                  <td className="px-3 py-1.5">
                                    <input
                                      type="date"
                                      value={newDraft.paid_at ?? ""}
                                      onChange={(event) =>
                                        setPaymentNewDraft((prev) => ({
                                          ...prev,
                                          [group.key]: { ...prev[group.key], paid_at: event.target.value },
                                        }))
                                      }
                                      className="rounded border border-subtle bg-surface-1 px-2 py-1 text-body-sm-regular text-primary outline-none"
                                    />
                                  </td>
                                  <td className="px-3 py-1.5">
                                    <input
                                      type="number"
                                      step="0.25"
                                      min="0"
                                      value={newDraft.hours ?? ""}
                                      onChange={(event) =>
                                        setPaymentNewDraft((prev) => ({
                                          ...prev,
                                          [group.key]: {
                                            ...prev[group.key],
                                            hours: event.target.value,
                                            durationSeconds: undefined,
                                          },
                                        }))
                                      }
                                      className="w-20 rounded border border-subtle bg-surface-1 px-2 py-1 text-right text-body-sm-regular text-primary outline-none"
                                    />
                                  </td>
                                  <td className="px-3 py-1.5">
                                    {newDraft.kind === "unpaid" ? (
                                      <span className="text-body-xs-regular text-tertiary">Non retribuito</span>
                                    ) : (
                                      <input
                                        type="number"
                                        step="0.01"
                                        min="0"
                                        placeholder="—"
                                        value={newDraft.amount ?? ""}
                                        onChange={(event) =>
                                          setPaymentNewDraft((prev) => ({
                                            ...prev,
                                            [group.key]: { ...prev[group.key], amount: event.target.value },
                                          }))
                                        }
                                        className="w-24 rounded border border-subtle bg-surface-1 px-2 py-1 text-right text-body-sm-regular text-primary outline-none"
                                      />
                                    )}
                                  </td>
                                  <td className="px-3 py-1.5">
                                    <input
                                      type="text"
                                      placeholder="Nota"
                                      value={newDraft.note ?? ""}
                                      onChange={(event) =>
                                        setPaymentNewDraft((prev) => ({
                                          ...prev,
                                          [group.key]: { ...prev[group.key], note: event.target.value },
                                        }))
                                      }
                                      className="w-full rounded border border-subtle bg-surface-1 px-2 py-1 text-body-sm-regular text-primary outline-none"
                                    />
                                  </td>
                                  <td className="px-3 py-1.5 text-right">
                                    <div className="flex items-center justify-end gap-2">
                                      <button
                                        type="button"
                                        disabled={savingPayment === group.key}
                                        onClick={() => void saveNewPayment(group)}
                                        className="rounded bg-accent-primary px-2 py-1 text-11 text-white disabled:opacity-50"
                                      >
                                        Salva
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => cancelNewPayment(group.key)}
                                        className="rounded border border-subtle px-2 py-1 text-11 text-secondary"
                                      >
                                        Annulla
                                      </button>
                                    </div>
                                  </td>
                                </tr>
                              )}

                              {group.payments.length === 0 && !newDraft && (
                                <tr className="border-t border-subtle">
                                  <td colSpan={5} className="px-3 py-2 text-tertiary">
                                    Nessun pagamento registrato.
                                  </td>
                                </tr>
                              )}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className={activeTab === "log" ? "" : "hidden"}>
              <div className="flex flex-wrap items-center justify-between gap-2 pb-2">
                <div>
                  <h5 className="text-body-sm-medium text-secondary">Registro ore</h5>
                  <p className="text-body-xs-regular text-tertiary">
                    Tutte le registrazioni di ore del workspace. Clicca le intestazioni per ordinare.
                  </p>
                </div>
                <span className="text-body-sm-regular text-tertiary">
                  {logMeta.total} voci ·{" "}
                  <span className="font-medium text-primary">{formatWorklogDuration(logMeta.duration)}</span>
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2 pb-3">
                <MemberMultiSelect
                  options={memberOptions}
                  value={logFilters.actor_ids}
                  onChange={(actor_ids) => setLogFilters((prev) => ({ ...prev, actor_ids }))}
                />
                <select
                  value={logFilters.project_id}
                  onChange={(event) => setLogFilters((prev) => ({ ...prev, project_id: event.target.value }))}
                  className="rounded-md border border-subtle bg-surface-1 px-2.5 py-1.5 text-body-sm-regular text-primary outline-none"
                >
                  <option value="">Tutti i progetti</option>
                  {(summary?.project_totals ?? []).map((item) => (
                    <option key={item.project_id ?? ""} value={item.project_id ?? ""}>
                      {item.project_name}
                    </option>
                  ))}
                </select>
                <input
                  type="date"
                  value={logFilters.date_from}
                  onChange={(event) => setLogFilters((prev) => ({ ...prev, date_from: event.target.value }))}
                  className="rounded-md border border-subtle bg-surface-1 px-2.5 py-1.5 text-body-sm-regular text-primary outline-none"
                />
                <input
                  type="date"
                  value={logFilters.date_to}
                  onChange={(event) => setLogFilters((prev) => ({ ...prev, date_to: event.target.value }))}
                  className="rounded-md border border-subtle bg-surface-1 px-2.5 py-1.5 text-body-sm-regular text-primary outline-none"
                />
                {(logFilters.actor_ids.length > 0 ||
                  logFilters.project_id ||
                  logFilters.date_from ||
                  logFilters.date_to) && (
                  <button
                    type="button"
                    onClick={() => setLogFilters({ actor_ids: [], project_id: "", date_from: "", date_to: "" })}
                    className="rounded border border-subtle px-2 py-1 text-11 text-secondary"
                  >
                    Azzera filtri
                  </button>
                )}
              </div>
              {logLoading ? (
                <p className="py-2 text-body-sm-regular text-tertiary">{t("loading")}...</p>
              ) : sortedLogEntries.length === 0 ? (
                <p className="py-2 text-body-sm-regular text-tertiary">{t("activity_empty_state.no_worklogs")}</p>
              ) : (
                <div className="overflow-x-auto rounded-md border border-subtle">
                  <table className="w-full table-auto text-left text-body-sm-regular">
                    <thead className="bg-surface-2 text-tertiary">
                      <tr>
                        {(
                          [
                            { key: "logged_at", label: "Data" },
                            { key: "actor", label: "Membro" },
                            { key: "project", label: "Progetto" },
                            { key: "issue", label: "Work item" },
                            { key: "duration", label: "Ore" },
                          ] as const
                        ).map((column) => (
                          <th key={column.key} className="px-3 py-2 font-medium">
                            <button
                              type="button"
                              className="flex items-center gap-1 hover:text-primary"
                              onClick={() => toggleLogSort(column.key)}
                            >
                              {column.label}
                              {logSort.key === column.key && <span>{logSort.dir === "asc" ? "▲" : "▼"}</span>}
                            </button>
                          </th>
                        ))}
                        <th className="px-3 py-2 font-medium">Descrizione</th>
                      </tr>
                    </thead>
                    <tbody>
                      {sortedLogEntries.map((entry) => (
                        <tr key={entry.id} className="border-t border-subtle">
                          <td className="px-3 py-2 whitespace-nowrap text-secondary">
                            {new Date(entry.logged_at).toLocaleDateString()}
                          </td>
                          <td className="px-3 py-2 text-primary">
                            {entry.actor_detail?.display_name ?? t("unknown_user")}
                          </td>
                          <td className="px-3 py-2 text-secondary">{entry.project_name}</td>
                          <td className="max-w-64 truncate px-3 py-2 text-secondary" title={entry.issue_name}>
                            {entry.issue_sequence_id ? `${entry.issue_sequence_id}-` : ""}
                            {entry.issue_name}
                          </td>
                          <td className="px-3 py-2 text-right font-medium text-primary">
                            {formatWorklogDuration(entry.duration)}
                          </td>
                          <td className="max-w-80 truncate px-3 py-2 text-tertiary" title={entry.description}>
                            {entry.description || "—"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className={activeTab === "projects" ? "" : "hidden"}>
              <h5 className="pb-2 text-body-sm-medium text-secondary">Per progetto (budget ore)</h5>
              <p className="pb-2 text-body-xs-regular text-tertiary">
                Budget generale del progetto; selezionando un mese puoi impostare un budget specifico che ha priorità su
                quello generale. Spunta &quot;Non retribuito&quot; per i progetti interni: le ore non risultano da
                pagare.
              </p>
              {projectTotals.length === 0 ? (
                <p className="py-2 text-body-sm-regular text-tertiary">{t("activity_empty_state.no_worklogs")}</p>
              ) : (
                <div className="overflow-hidden rounded-md border border-subtle">
                  <table className="w-full table-auto text-left text-body-sm-regular">
                    <thead className="bg-surface-2 text-tertiary">
                      <tr>
                        <th className="px-3 py-2 font-medium">Progetto</th>
                        <th className="px-3 py-2 font-medium">Cliente</th>
                        <th className="px-3 py-2 text-center font-medium">Non retribuito</th>
                        <th className="px-3 py-2 text-right font-medium">Budget gen. (h)</th>
                        {selectedMonth !== "all" && (
                          <th className="px-3 py-2 text-right font-medium">Budget mese (h)</th>
                        )}
                        <th className="px-3 py-2 text-right font-medium">Registrate (h)</th>
                        <th className="px-3 py-2 text-right font-medium">Residuo (h)</th>
                        <th className="px-3 py-2" />
                      </tr>
                    </thead>
                    <tbody>
                      {projectTotals.map((item) => {
                        if (!item.project_id) return null;
                        const projectId = item.project_id;
                        const logged = item.duration / 3600;
                        const generalBudget = item.budget_hours;
                        const monthBudget =
                          selectedMonth === "all" ? null : (item.budget_months?.[selectedMonth] ?? null);
                        const effective = monthBudget ?? generalBudget;
                        const remaining = effective != null ? effective - logged : null;
                        const draft = budgetDraft[projectId] ?? {};
                        const dirty = draft.general !== undefined || draft.month !== undefined;
                        return (
                          <tr key={projectId} className="border-t border-subtle">
                            <td className="px-3 py-2 text-primary">{item.project_name}</td>
                            <td className="px-3 py-2">
                              <select
                                value={projectClientId(projectId)}
                                onChange={(event) => void assignClient(projectId, event.target.value)}
                                className="rounded border border-subtle bg-surface-1 px-2 py-1 text-body-sm-regular text-primary outline-none"
                              >
                                <option value="">—</option>
                                {clients.map((client) => (
                                  <option key={client.id} value={client.id}>
                                    {client.name}
                                  </option>
                                ))}
                              </select>
                            </td>
                            <td className="px-3 py-2 text-center">
                              <input
                                type="checkbox"
                                checked={Boolean(item.is_unpaid)}
                                disabled={savingSettlementFlag === `project:${projectId}`}
                                onChange={(event) => void toggleProjectUnpaid(projectId, event.target.checked)}
                                aria-label={`Progetto ${item.project_name} non retribuito`}
                              />
                            </td>
                            <td className="px-3 py-2 text-right">
                              <input
                                type="number"
                                step="0.5"
                                min="0"
                                placeholder="—"
                                value={draft.general ?? (generalBudget != null ? String(generalBudget) : "")}
                                onChange={(event) => setDraft(projectId, "general", event.target.value)}
                                className="w-20 rounded border border-subtle bg-surface-1 px-2 py-1 text-right text-body-sm-regular text-primary outline-none"
                              />
                            </td>
                            {selectedMonth !== "all" && (
                              <td className="px-3 py-2 text-right">
                                <input
                                  type="number"
                                  step="0.5"
                                  min="0"
                                  placeholder="—"
                                  value={draft.month ?? (monthBudget != null ? String(monthBudget) : "")}
                                  onChange={(event) => setDraft(projectId, "month", event.target.value)}
                                  className="w-20 rounded border border-subtle bg-surface-1 px-2 py-1 text-right text-body-sm-regular text-primary outline-none"
                                />
                              </td>
                            )}
                            <td className="px-3 py-2 text-right text-secondary">{hours(item.duration)}</td>
                            <td
                              className={`px-3 py-2 text-right font-medium ${
                                remaining != null && remaining < 0 ? "text-danger-primary" : "text-primary"
                              }`}
                            >
                              {remaining != null ? remaining.toFixed(1) : "—"}
                            </td>
                            <td className="px-3 py-2 text-right">
                              {dirty && (
                                <button
                                  type="button"
                                  disabled={savingBudget === projectId}
                                  onClick={() => void saveBudget(projectId, item.budget_months)}
                                  className="rounded bg-accent-primary px-2 py-1 text-11 text-white disabled:opacity-50"
                                >
                                  Salva
                                </button>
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

            <div className={activeTab === "members" ? "" : "hidden"}>
              <h5 className="pb-2 text-body-sm-medium text-secondary">{t("common.members")}</h5>
              <p className="pb-2 text-body-xs-regular text-tertiary">
                Spunta &quot;Non retribuito&quot; per i soci o i membri che non percepiscono compensi: le loro ore non
                risultano da pagare.
              </p>
              {userTotals.length === 0 ? (
                <p className="py-2 text-body-sm-regular text-tertiary">{t("activity_empty_state.no_worklogs")}</p>
              ) : (
                <div className="overflow-hidden rounded-md border border-subtle">
                  <table className="w-full table-auto text-left text-body-sm-regular">
                    <thead className="bg-surface-2 text-tertiary">
                      <tr>
                        <th className="px-3 py-2 font-medium">{t("common.members")}</th>
                        <th className="px-3 py-2 font-medium">{t("common.worklogs")}</th>
                        <th className="px-3 py-2 text-right font-medium">{t("common.duration")}</th>
                        <th className="px-3 py-2 text-center font-medium">Non retribuito</th>
                      </tr>
                    </thead>
                    <tbody>
                      {userTotals.map((item) => (
                        <tr key={item.actor_id ?? "unknown"} className="border-t border-subtle">
                          <td className="px-3 py-2 text-primary">
                            {item.actor_detail?.display_name ?? t("unknown_user")}
                          </td>
                          <td className="px-3 py-2 text-secondary">{item.worklog_count}</td>
                          <td className="px-3 py-2 text-right font-medium text-primary">
                            {formatWorklogDuration(item.duration)}
                          </td>
                          <td className="px-3 py-2 text-center">
                            <input
                              type="checkbox"
                              checked={Boolean(item.is_unpaid)}
                              disabled={
                                !item.workspace_member_id ||
                                savingSettlementFlag === `member:${item.workspace_member_id}`
                              }
                              onChange={(event) => void toggleMemberUnpaid(item, event.target.checked)}
                              aria-label={`Membro ${item.actor_detail?.display_name ?? ""} non retribuito`}
                            />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className={activeTab === "workitems" ? "" : "hidden"}>
              <h5 className="pb-2 text-body-sm-medium text-secondary">{t("common.work_item")}</h5>
              {rows.length === 0 ? (
                <p className="py-2 text-body-sm-regular text-tertiary">{t("activity_empty_state.no_worklogs")}</p>
              ) : (
                <div className="overflow-hidden rounded-md border border-subtle">
                  <table className="w-full table-auto text-left text-body-sm-regular">
                    <thead className="bg-surface-2 text-tertiary">
                      <tr>
                        <th className="px-3 py-2 font-medium">{t("common.work_item")}</th>
                        <th className="px-3 py-2 font-medium">{t("common.project")}</th>
                        <th className="px-3 py-2 font-medium">{t("common.members")}</th>
                        <th className="px-3 py-2 text-right font-medium">{t("common.duration")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((row) => (
                        <tr key={`${row.issue_id}-${row.actor_id ?? "unknown"}`} className="border-t border-subtle">
                          <td className="px-3 py-2 text-primary">{row.issue_name}</td>
                          <td className="px-3 py-2 text-secondary">{row.project_name}</td>
                          <td className="px-3 py-2 text-secondary">
                            {row.actor_detail?.display_name ?? t("unknown_user")}
                          </td>
                          <td className="px-3 py-2 text-right font-medium text-primary">
                            {formatWorklogDuration(row.duration)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )}
      </section>
    </>
  );
});
