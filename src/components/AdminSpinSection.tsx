import React, { useEffect, useMemo, useState } from 'react';
import { collection, doc, onSnapshot, query, where } from 'firebase/firestore';
import {
  AlertTriangle,
  BarChart3,
  CheckCircle2,
  Clock,
  Download,
  Gift,
  History,
  Power,
  RotateCcw,
  Search,
  Settings2,
  Sparkles,
  Trophy,
  Users,
  Wallet,
} from 'lucide-react';
import { db, OperationType, handleFirestoreError } from '../lib/firebase';
import { apiRequest, formatBdt, formatDateTime, toMillis } from '../lib/api';
import {
  DEFAULT_FRIDAY_POOL,
  DEFAULT_MONDAY_POOL,
  DEFAULT_NORMAL_POOL,
  SPIN_MAX_DAILY_BUDGET_BDT,
  SPIN_MAX_DAILY_PARTICIPANTS,
  aggregateSpinReports,
  buildSpinCsvReport,
  computePoolStats,
  createDefaultSpinConfig,
  getDhakaSpinDateParts,
  getSpinPrizeLabelBn,
  toBengaliDigits,
} from '../lib/spin';
import { AvatarDisplay } from './MediaView';
import type {
  SpinAuditLog,
  SpinConfig,
  SpinPoolCounts,
  SpinPrizeAmount,
  SpinRecord,
  SpinSession,
} from '../types';

type SpinAdminSubTab = 'live' | 'records' | 'config';
type ReportPeriodKey = 'today' | 'weekly' | 'monthly' | 'allTime';

const POOL_FIELDS: { key: keyof SpinPoolCounts; label: string; amount: number }[] = [
  { key: 'p0', label: 'Thanks (৳0)', amount: 0 },
  { key: 'p5', label: '৳5', amount: 5 },
  { key: 'p10', label: '৳10', amount: 10 },
  { key: 'p20', label: '৳20', amount: 20 },
  { key: 'p50', label: '৳50', amount: 50 },
  { key: 'p100', label: '৳100', amount: 100 },
];

export function AdminSpinSection({
  onBanner,
}: {
  onBanner: (banner: { type: 'error' | 'success'; text: string } | null) => void;
}) {
  const [subTab, setSubTab] = useState<SpinAdminSubTab>('live');
  const [reportPeriod, setReportPeriod] = useState<ReportPeriodKey>('today');

  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const dhaka = useMemo(() => getDhakaSpinDateParts(nowMs), [nowMs]);

  const [spinConfig, setSpinConfig] = useState<SpinConfig | null>(null);
  const [sessions, setSessions] = useState<SpinSession[]>([]);
  const [records, setRecords] = useState<SpinRecord[]>([]);
  const [auditLogs, setAuditLogs] = useState<SpinAuditLog[]>([]);

  // Config drafts
  const [draftEnabled, setDraftEnabled] = useState(true);
  const [draftNormal, setDraftNormal] = useState<SpinPoolCounts>({ ...DEFAULT_NORMAL_POOL });
  const [draftMonday, setDraftMonday] = useState<SpinPoolCounts>({ ...DEFAULT_MONDAY_POOL });
  const [draftFriday, setDraftFriday] = useState<SpinPoolCounts>({ ...DEFAULT_FRIDAY_POOL });
  const [savingConfig, setSavingConfig] = useState(false);

  // Filters for records explorer
  const [searchQuery, setSearchQuery] = useState('');
  const [dateFilter, setDateFilter] = useState<string>('all');
  const [outcomeFilter, setOutcomeFilter] = useState<'all' | 'winners' | 'thanks'>('winners');
  const [prizeFilter, setPrizeFilter] = useState<'all' | SpinPrizeAmount>('all');

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 15000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    const unsubs = [
      onSnapshot(
        doc(db, 'spinConfig', 'global'),
        (snap) => {
          if (snap.exists()) {
            const cfg = snap.data() as SpinConfig;
            setSpinConfig(cfg);
            setDraftEnabled(cfg.isEnabled !== false);
            setDraftNormal({ ...DEFAULT_NORMAL_POOL, ...(cfg.normalPool || {}) });
            setDraftMonday({ ...DEFAULT_MONDAY_POOL, ...(cfg.mondayPool || {}) });
            setDraftFriday({ ...DEFAULT_FRIDAY_POOL, ...(cfg.fridayPool || {}) });
          } else {
            const def = createDefaultSpinConfig();
            setSpinConfig(def);
            setDraftEnabled(def.isEnabled);
            setDraftNormal({ ...def.normalPool });
            setDraftMonday({ ...def.mondayPool });
            setDraftFriday({ ...def.fridayPool });
          }
        },
        (err) => handleFirestoreError(err, OperationType.GET, 'spinConfig/global')
      ),
      onSnapshot(
        query(collection(db, 'spinSessions'), where('sessionDate', '>=', '2000-01-01')),
        (snap) => {
          const list = snap.docs.map((d) => d.data() as SpinSession);
          list.sort((a, b) => b.sessionDate.localeCompare(a.sessionDate));
          setSessions(list);
        },
        (err) => handleFirestoreError(err, OperationType.LIST, 'spinSessions')
      ),
      onSnapshot(
        collection(db, 'spinRecords'),
        (snap) => {
          const list = snap.docs.map((d) => d.data() as SpinRecord);
          list.sort((a, b) => {
            const dateCmp = b.sessionDate.localeCompare(a.sessionDate);
            if (dateCmp !== 0) return dateCmp;
            return toMillis(b.createdAt) - toMillis(a.createdAt);
          });
          setRecords(list);
        },
        (err) => handleFirestoreError(err, OperationType.LIST, 'spinRecords')
      ),
      onSnapshot(
        collection(db, 'spinAuditLogs'),
        (snap) => {
          const list = snap.docs.map((d) => d.data() as SpinAuditLog);
          list.sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
          setAuditLogs(list.slice(0, 40));
        },
        (err) => handleFirestoreError(err, OperationType.LIST, 'spinAuditLogs')
      ),
    ];

    return () => unsubs.forEach((u) => u());
  }, []);

  const effectiveConfig = useMemo(
    () => spinConfig ?? createDefaultSpinConfig(),
    [spinConfig]
  );

  const todaySession = useMemo(
    () => sessions.find((s) => s.sessionDate === dhaka.sessionDate) || null,
    [sessions, dhaka.sessionDate]
  );

  const todayRecords = useMemo(
    () => records.filter((r) => r.sessionDate === dhaka.sessionDate),
    [records, dhaka.sessionDate]
  );

  const todayWinners = useMemo(
    () => todayRecords.filter((r) => r.isWinner),
    [todayRecords]
  );

  const todayParticipants = todaySession?.participantsCount ?? todayRecords.length;
  const todayMaxSlots = todaySession?.maxSlots ?? SPIN_MAX_DAILY_PARTICIPANTS;
  const todayRemainingSlots = Math.max(0, todayMaxSlots - todayParticipants);
  const todayPayout =
    todaySession?.totalPayoutBdt ??
    todayWinners.reduce((sum, r) => sum + Number(r.prizeAmount || 0), 0);

  const reports = useMemo(
    () => aggregateSpinReports(records, nowMs),
    [records, nowMs]
  );

  const activeReport = reports[reportPeriod];

  const availableDates = useMemo(() => {
    const dateSet = new Set<string>([dhaka.sessionDate]);
    for (const s of sessions) {
      if (s.sessionDate) dateSet.add(s.sessionDate);
    }
    for (const r of records) {
      if (r.sessionDate) dateSet.add(r.sessionDate);
    }
    return Array.from(dateSet).sort((a, b) => b.localeCompare(a));
  }, [sessions, records, dhaka.sessionDate]);

  const filteredRecords = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return records.filter((r) => {
      if (dateFilter !== 'all' && r.sessionDate !== dateFilter) return false;
      if (outcomeFilter === 'winners' && !r.isWinner) return false;
      if (outcomeFilter === 'thanks' && r.isWinner) return false;
      if (prizeFilter !== 'all' && r.prizeAmount !== prizeFilter) return false;
      if (
        q &&
        !r.memberId.toLowerCase().includes(q) &&
        !r.memberName.toLowerCase().includes(q) &&
        !(r.transactionId || '').toLowerCase().includes(q) &&
        !r.sessionDate.includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [records, searchQuery, dateFilter, outcomeFilter, prizeFilter]);

  const normalStats = useMemo(() => computePoolStats(draftNormal), [draftNormal]);
  const mondayStats = useMemo(() => computePoolStats(draftMonday), [draftMonday]);
  const fridayStats = useMemo(() => computePoolStats(draftFriday), [draftFriday]);

  const configValidationError = useMemo(() => {
    const checks: [string, ReturnType<typeof computePoolStats>][] = [
      ['Normal Days', normalStats],
      ['Monday Special', mondayStats],
      ['Friday Mega', fridayStats],
    ];
    for (const [label, st] of checks) {
      if (st.totalSlots < 1 || st.totalSlots > SPIN_MAX_DAILY_PARTICIPANTS) {
        return `${label}: মোট অংশগ্রহণকারী ১ থেকে ${SPIN_MAX_DAILY_PARTICIPANTS} এর মধ্যে হতে হবে (বর্তমানে ${st.totalSlots})।`;
      }
      if (st.totalBudgetBdt > SPIN_MAX_DAILY_BUDGET_BDT) {
        return `${label}: দৈনিক মোট পুরস্কার বাজেট ৳${SPIN_MAX_DAILY_BUDGET_BDT} এর বেশি হতে পারবে না (বর্তমানে ৳${st.totalBudgetBdt})।`;
      }
    }
    return null;
  }, [normalStats, mondayStats, fridayStats]);

  const saveConfigPayload = async (payload: {
    isEnabled: boolean;
    normalPool: SpinPoolCounts;
    mondayPool: SpinPoolCounts;
    fridayPool: SpinPoolCounts;
  }) => {
    onBanner(null);
    setSavingConfig(true);
    try {
      await apiRequest('/api/admin/spin/config', {
        method: 'POST',
        body: payload,
      });
      onBanner({
        type: 'success',
        text: payload.isEnabled
          ? 'Daily Spin & Win কনফিগারেশন সংরক্ষণ হয়েছে এবং সিস্টেম সক্রিয় আছে।'
          : 'Daily Spin & Win সাময়িকভাবে বন্ধ (Disabled) করা হয়েছে।',
      });
    } catch (err) {
      onBanner({
        type: 'error',
        text: err instanceof Error ? err.message : 'Could not update Daily Spin config.',
      });
    } finally {
      setSavingConfig(false);
    }
  };

  const handleQuickToggleEnabled = async () => {
    const nextEnabled = !effectiveConfig.isEnabled;
    await saveConfigPayload({
      isEnabled: nextEnabled,
      normalPool: effectiveConfig.normalPool,
      mondayPool: effectiveConfig.mondayPool,
      fridayPool: effectiveConfig.fridayPool,
    });
  };

  const handleSaveConfigForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (configValidationError) {
      onBanner({ type: 'error', text: configValidationError });
      return;
    }
    await saveConfigPayload({
      isEnabled: draftEnabled,
      normalPool: draftNormal,
      mondayPool: draftMonday,
      fridayPool: draftFriday,
    });
  };

  const handleResetDefaults = () => {
    setDraftEnabled(true);
    setDraftNormal({ ...DEFAULT_NORMAL_POOL });
    setDraftMonday({ ...DEFAULT_MONDAY_POOL });
    setDraftFriday({ ...DEFAULT_FRIDAY_POOL });
  };

  const handleDownloadCsv = () => {
    const csv = buildSpinCsvReport(filteredRecords);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute(
      'download',
      `mts-daily-spin-${dateFilter === 'all' ? 'all-dates' : dateFilter}.csv`
    );
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const renderPoolEditor = (
    title: string,
    subtitle: string,
    pool: SpinPoolCounts,
    setPool: React.Dispatch<React.SetStateAction<SpinPoolCounts>>,
    stats: ReturnType<typeof computePoolStats>
  ) => {
    const invalid =
      stats.totalSlots < 1 ||
      stats.totalSlots > SPIN_MAX_DAILY_PARTICIPANTS ||
      stats.totalBudgetBdt > SPIN_MAX_DAILY_BUDGET_BDT;
    return (
      <div
        className={`rounded-2xl border p-4 sm:p-5 space-y-4 ${
          invalid
            ? 'bg-rose-500/5 border-rose-400/40'
            : 'bg-[#081126] border-white/10'
        }`}
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h3 className="text-sm sm:text-base font-bold text-white">{title}</h3>
            <p className="text-xs text-sky-200/70">{subtitle}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2 font-mono tabular-nums text-xs">
            <span
              className={`px-2.5 py-1 rounded-lg border ${
                stats.totalSlots <= SPIN_MAX_DAILY_PARTICIPANTS && stats.totalSlots >= 1
                  ? 'bg-teal-500/15 border-teal-400/30 text-teal-200'
                  : 'bg-rose-500/15 border-rose-400/35 text-rose-200'
              }`}
            >
              Slots: {stats.totalSlots}/{SPIN_MAX_DAILY_PARTICIPANTS}
            </span>
            <span
              className={`px-2.5 py-1 rounded-lg border ${
                stats.totalBudgetBdt <= SPIN_MAX_DAILY_BUDGET_BDT
                  ? 'bg-amber-400/15 border-amber-400/35 text-amber-200'
                  : 'bg-rose-500/15 border-rose-400/35 text-rose-200'
              }`}
            >
              Payout: {formatBdt(stats.totalBudgetBdt)}/{formatBdt(SPIN_MAX_DAILY_BUDGET_BDT)}
            </span>
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
          {POOL_FIELDS.map((field) => (
            <div key={field.key} className="space-y-1">
              <label className="block text-[11px] font-medium text-sky-200/75">
                {field.label}
              </label>
              <input
                type="number"
                min={0}
                max={SPIN_MAX_DAILY_PARTICIPANTS}
                step={1}
                value={pool[field.key]}
                onChange={(e) => {
                  const val = Math.max(
                    0,
                    Math.min(SPIN_MAX_DAILY_PARTICIPANTS, Math.round(Number(e.target.value || 0)))
                  );
                  setPool((prev) => ({ ...prev, [field.key]: val }));
                }}
                className="w-full min-h-[42px] px-3 rounded-xl bg-[#050B18] border border-white/15 text-sm font-mono tabular-nums text-white focus:outline-none focus:border-teal-400"
              />
            </div>
          ))}
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-6">
      {/* Top Control Header */}
      <div className="rounded-2xl bg-[#0D1730]/95 border border-teal-400/30 p-5 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 text-sm sm:text-base font-bold text-teal-300">
                <Sparkles className="w-4 h-4" />
                <span>Daily Spin &amp; Win Control (দৈনিক স্পিন পরিচালনা)</span>
              </span>
              <span
                className={`px-2.5 py-0.5 rounded-md text-[11px] font-semibold border ${
                  effectiveConfig.isEnabled
                    ? 'bg-emerald-500/15 border-emerald-400/35 text-emerald-300'
                    : 'bg-rose-500/15 border-rose-400/35 text-rose-300'
                }`}
              >
                {effectiveConfig.isEnabled ? 'Enabled (সক্রিয়)' : 'Disabled (বন্ধ)'}
              </span>
              <span className="px-2.5 py-0.5 rounded-md text-[11px] font-semibold bg-amber-400/15 border border-amber-400/35 text-amber-200">
                {dhaka.bengaliDayTypeLabel}
              </span>
            </div>
            <p className="text-xs text-sky-200/75 font-mono tabular-nums">
              {dhaka.formattedDhakaDateTime} · Daily Open: 10:00 PM BST · Cap: 30 Slots &amp; ৳100/day
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              disabled={savingConfig}
              onClick={() => void handleQuickToggleEnabled()}
              className={`min-h-[42px] px-4 rounded-xl border text-xs font-semibold inline-flex items-center gap-1.5 transition-colors whitespace-nowrap ${
                effectiveConfig.isEnabled
                  ? 'bg-rose-500/15 hover:bg-rose-500/25 border-rose-400/35 text-rose-200'
                  : 'bg-emerald-500/15 hover:bg-emerald-500/25 border-emerald-400/35 text-emerald-200'
              }`}
            >
              <Power className="w-3.5 h-3.5" />
              <span>{effectiveConfig.isEnabled ? 'Disable Spin' : 'Enable Spin'}</span>
            </button>

            <button
              type="button"
              onClick={handleDownloadCsv}
              className="min-h-[42px] px-4 rounded-xl bg-white/8 hover:bg-white/12 border border-white/15 text-xs font-semibold text-white inline-flex items-center gap-1.5 transition-colors whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5 text-teal-300" />
              <span>Export CSV ({filteredRecords.length})</span>
            </button>
          </div>
        </div>

        {/* Sub-Navigation */}
        <div className="flex items-center gap-1 p-1 rounded-xl bg-[#081022] border border-white/10 overflow-x-auto">
          {(
            [
              { id: 'live', label: `Today & Reports (${todayParticipants}/${todayMaxSlots})`, icon: BarChart3 },
              { id: 'records', label: `Winners & History (${records.length})`, icon: History },
              { id: 'config', label: 'Prize Pool & Rules', icon: Settings2 },
            ] as const
          ).map((t) => {
            const Icon = t.icon;
            const active = subTab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setSubTab(t.id)}
                className={`min-h-[40px] px-3.5 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 ${
                  active ? 'bg-teal-500 text-slate-950' : 'text-sky-200/75 hover:text-white'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{t.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* SUB-TAB 1: TODAY'S LIVE STATUS & DAILY / WEEKLY / MONTHLY REPORTS */}
      {subTab === 'live' && (
        <div className="space-y-6">
          {/* Today's Real-Time KPIs */}
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
            <div className="rounded-2xl bg-[#0D1730]/95 border border-teal-400/30 p-4">
              <div className="flex items-center justify-between text-teal-300">
                <span className="text-xs text-sky-200/75">Today&apos;s Participants</span>
                <Users className="w-4 h-4" />
              </div>
              <p className="mt-2 text-2xl font-bold font-mono tabular-nums text-white">
                {todayParticipants} / {todayMaxSlots}
              </p>
              <p className="mt-1 text-[11px] text-sky-200/65">
                আজকের সেশন ({dhaka.sessionDate})
              </p>
            </div>

            <div className="rounded-2xl bg-[#0D1730]/95 border border-amber-400/30 p-4">
              <div className="flex items-center justify-between text-amber-300">
                <span className="text-xs text-sky-200/75">Remaining Daily Slots</span>
                <Clock className="w-4 h-4" />
              </div>
              <p className="mt-2 text-2xl font-bold font-mono tabular-nums text-amber-300">
                {todayRemainingSlots}
              </p>
              <p className="mt-1 text-[11px] text-sky-200/65">
                {todayRemainingSlots === 0 ? 'আজকের ৩০টি স্লট পূর্ণ' : 'স্লট এখনো খালি আছে'}
              </p>
            </div>

            <div className="rounded-2xl bg-[#0D1730]/95 border border-emerald-400/30 p-4">
              <div className="flex items-center justify-between text-emerald-300">
                <span className="text-xs text-sky-200/75">Today&apos;s Prize Payout</span>
                <Wallet className="w-4 h-4" />
              </div>
              <p className="mt-2 text-2xl font-bold font-mono tabular-nums text-emerald-300">
                {formatBdt(todayPayout)} / {formatBdt(SPIN_MAX_DAILY_BUDGET_BDT)}
              </p>
              <p className="mt-1 text-[11px] text-sky-200/65">
                Instant wallet credits verified
              </p>
            </div>

            <div className="rounded-2xl bg-[#0D1730]/95 border border-purple-400/30 p-4">
              <div className="flex items-center justify-between text-purple-300">
                <span className="text-xs text-sky-200/75">Today&apos;s Cash Winners</span>
                <Trophy className="w-4 h-4" />
              </div>
              <p className="mt-2 text-2xl font-bold font-mono tabular-nums text-white">
                {todayWinners.length}
              </p>
              <p className="mt-1 text-[11px] text-sky-200/65">
                {todayParticipants - todayWinners.length} Thanks spins today
              </p>
            </div>
          </div>

          {/* Aggregated Daily / Weekly / Monthly / All-Time Reports */}
          <div className="rounded-2xl bg-[#0D1730]/95 border border-white/10 p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-bold text-white flex items-center gap-2">
                  <BarChart3 className="w-4 h-4 text-teal-300" />
                  <span>Daily, Weekly &amp; Monthly Spin Reports</span>
                </h2>
                <p className="text-xs text-sky-200/65">
                  Asia/Dhaka (UTC+6) অনুযায়ী স্বয়ংক্রিয় সারসংক্ষেপ · ঐতিহাসিক রেকর্ড সংরক্ষিত
                </p>
              </div>

              <div className="flex items-center gap-1 p-1 rounded-xl bg-[#081022] border border-white/10 overflow-x-auto">
                {(
                  [
                    { id: 'today', label: 'Daily (আজ)' },
                    { id: 'weekly', label: 'Weekly (৭ দিন)' },
                    { id: 'monthly', label: 'Monthly (মাস)' },
                    { id: 'allTime', label: 'All-Time' },
                  ] as const
                ).map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => setReportPeriod(p.id)}
                    className={`min-h-[36px] px-3 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                      reportPeriod === p.id
                        ? 'bg-teal-500 text-slate-950'
                        : 'text-sky-200/75 hover:text-white'
                    }`}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div className="rounded-xl bg-[#081024] border border-white/10 p-3.5">
                <p className="text-[11px] text-sky-200/65">Total Spins</p>
                <p className="mt-1 text-xl font-bold font-mono tabular-nums text-white">
                  {activeReport.participants}
                </p>
              </div>
              <div className="rounded-xl bg-[#081024] border border-white/10 p-3.5">
                <p className="text-[11px] text-sky-200/65">Cash Winners</p>
                <p className="mt-1 text-xl font-bold font-mono tabular-nums text-amber-300">
                  {activeReport.winners}
                </p>
              </div>
              <div className="rounded-xl bg-[#081024] border border-white/10 p-3.5">
                <p className="text-[11px] text-sky-200/65">Total Payout</p>
                <p className="mt-1 text-xl font-bold font-mono tabular-nums text-emerald-300">
                  {formatBdt(activeReport.totalPayoutBdt)}
                </p>
              </div>
              <div className="rounded-xl bg-[#081024] border border-white/10 p-3.5">
                <p className="text-[11px] text-sky-200/65">Thanks Spins</p>
                <p className="mt-1 text-xl font-bold font-mono tabular-nums text-sky-200">
                  {activeReport.thanksCount}
                </p>
              </div>
            </div>

            <div className="grid grid-cols-3 sm:grid-cols-6 gap-2.5 text-center font-mono tabular-nums">
              {[
                { label: '৳5', count: activeReport.p5Count, cls: 'text-teal-300' },
                { label: '৳10', count: activeReport.p10Count, cls: 'text-sky-300' },
                { label: '৳20', count: activeReport.p20Count, cls: 'text-purple-300' },
                { label: '৳50', count: activeReport.p50Count, cls: 'text-amber-300' },
                { label: '৳100', count: activeReport.p100Count, cls: 'text-pink-300' },
                { label: 'Thanks', count: activeReport.thanksCount, cls: 'text-slate-300' },
              ].map((b) => (
                <div
                  key={b.label}
                  className="rounded-xl bg-[#070E20] border border-white/8 px-3 py-2.5"
                >
                  <p className="text-[11px] text-sky-200/60 font-sans">{b.label}</p>
                  <p className={`text-base font-bold mt-0.5 ${b.cls}`}>{b.count}</p>
                </div>
              ))}
            </div>
          </div>

          {/* Today's Winners List */}
          <div className="rounded-2xl bg-[#0D1730]/95 border border-white/10 overflow-hidden">
            <div className="p-4 sm:px-5 border-b border-white/10 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-bold text-white flex items-center gap-2">
                  <Gift className="w-4 h-4 text-amber-300" />
                  <span>আজকের বিজয়ীদের তালিকা (Today&apos;s Cash Winners)</span>
                </h2>
                <p className="text-xs text-sky-200/65">
                  মোট বিজয়ী: {toBengaliDigits(todayWinners.length)} জন · সর্বমোট ক্রেডিট:{' '}
                  {formatBdt(todayPayout)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setDateFilter(dhaka.sessionDate);
                  setOutcomeFilter('all');
                  setSubTab('records');
                }}
                className="min-h-[38px] px-3 rounded-xl bg-white/8 hover:bg-white/12 text-xs font-semibold text-teal-300 self-start sm:self-auto"
              >
                আজকের সব স্পিন দেখুন ({todayRecords.length}) →
              </button>
            </div>

            {todayWinners.length === 0 ? (
              <div className="p-8 text-center text-xs sm:text-sm text-sky-200/65">
                আজ এখনো কোনো ক্যাশ বিজয়ী রেকর্ড হয়নি। রাত ১০টায় স্পিন চালু হলে বিজয়ীরা এখানে সাথে সাথে যুক্ত হবে।
              </div>
            ) : (
              <div className="divide-y divide-white/8">
                {todayWinners.map((rec) => (
                  <div
                    key={rec.recordId}
                    className="px-5 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <AvatarDisplay
                        photoAssetId={rec.photoAssetId}
                        fullName={rec.memberName}
                        sizeClass="w-10 h-10 text-xs"
                      />
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <p className="text-sm font-semibold text-white truncate">
                            {rec.memberName}
                          </p>
                          <span className="text-xs font-mono tabular-nums text-teal-300">
                            {rec.memberId}
                          </span>
                          <span className="px-2 py-0.5 rounded bg-white/8 text-[11px] font-mono text-sky-200">
                            Slot #{rec.slotNumber}
                          </span>
                        </div>
                        <p className="text-[11px] font-mono tabular-nums text-sky-200/60 mt-0.5">
                          {rec.spunAtDhaka} · Tx: {rec.transactionId || 'N/A'}
                        </p>
                      </div>
                    </div>

                    <div className="flex items-center justify-between sm:justify-end gap-3 shrink-0">
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-500/15 border border-emerald-400/30 text-[11px] font-semibold text-emerald-300">
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        <span>{rec.walletCredited ? 'Wallet Credited' : 'Pending'}</span>
                      </span>
                      <span className="text-base font-bold font-mono tabular-nums text-amber-300">
                        {formatBdt(rec.prizeAmount)}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* SUB-TAB 2: COMPLETE WINNER LIST & HISTORICAL SPIN RECORDS */}
      {subTab === 'records' && (
        <div className="rounded-2xl bg-[#0D1730]/95 border border-white/10 overflow-hidden">
          <div className="p-4 sm:p-5 border-b border-white/10 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-bold text-white">
                  Spin Records &amp; Winner History ({filteredRecords.length})
                </h2>
                <p className="text-xs text-sky-200/65">
                  মেম্বার আইডি, নাম, তারিখ বা পুরস্কারের পরিমাণ অনুযায়ী খুঁজুন এবং CSV রিপোর্ট ডাউনলোড করুন।
                </p>
              </div>
              <button
                type="button"
                onClick={handleDownloadCsv}
                className="min-h-[40px] px-3.5 rounded-xl bg-teal-500 hover:bg-teal-400 text-slate-950 text-xs font-semibold inline-flex items-center gap-1.5 self-start sm:self-auto"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Download Filtered CSV</span>
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              <div className="relative">
                <Search className="w-4 h-4 text-sky-200/50 absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Member ID, Name, Tx ID..."
                  className="w-full min-h-[42px] pl-9 pr-3 rounded-xl bg-[#070E20] border border-white/15 text-xs sm:text-sm text-white"
                />
              </div>

              <select
                aria-label="Filter by session date"
                value={dateFilter}
                onChange={(e) => setDateFilter(e.target.value)}
                className="min-h-[42px] px-3 rounded-xl bg-[#070E20] border border-white/15 text-xs sm:text-sm font-mono tabular-nums text-white"
              >
                <option value="all">All Dates ({availableDates.length} sessions)</option>
                {availableDates.map((d) => (
                  <option key={d} value={d}>
                    {d === dhaka.sessionDate ? `${d} (Today)` : d}
                  </option>
                ))}
              </select>

              <select
                aria-label="Filter by spin outcome"
                value={outcomeFilter}
                onChange={(e) =>
                  setOutcomeFilter(e.target.value as 'all' | 'winners' | 'thanks')
                }
                className="min-h-[42px] px-3 rounded-xl bg-[#070E20] border border-white/15 text-xs sm:text-sm text-white"
              >
                <option value="winners">Cash Winners Only</option>
                <option value="all">All Participants</option>
                <option value="thanks">Thanks Only (৳0)</option>
              </select>

              <select
                aria-label="Filter by prize amount"
                value={String(prizeFilter)}
                onChange={(e) => {
                  const v = e.target.value;
                  setPrizeFilter(v === 'all' ? 'all' : (Number(v) as SpinPrizeAmount));
                }}
                className="min-h-[42px] px-3 rounded-xl bg-[#070E20] border border-white/15 text-xs sm:text-sm text-white"
              >
                <option value="all">All Prize Amounts</option>
                <option value="100">৳100 (Mega)</option>
                <option value="50">৳50 (Special)</option>
                <option value="20">৳20</option>
                <option value="10">৳10</option>
                <option value="5">৳5</option>
                <option value="0">Thanks (৳0)</option>
              </select>
            </div>
          </div>

          {filteredRecords.length === 0 ? (
            <div className="p-10 text-center text-sm text-sky-200/65">
              কোনো স্পিন রেকর্ড পাওয়া যায়নি।
            </div>
          ) : (
            <div className="divide-y divide-white/8">
              {filteredRecords.map((rec) => (
                <div
                  key={rec.recordId}
                  className="px-5 py-3.5 flex flex-col md:flex-row md:items-center justify-between gap-3"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <AvatarDisplay
                      photoAssetId={rec.photoAssetId}
                      fullName={rec.memberName}
                      sizeClass="w-10 h-10 text-xs"
                    />
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="text-sm font-semibold text-white truncate">
                          {rec.memberName}
                        </p>
                        <span className="text-xs font-mono tabular-nums text-teal-300">
                          {rec.memberId}
                        </span>
                        <span className="px-2 py-0.5 rounded bg-white/8 text-[10px] font-mono text-sky-200">
                          {rec.sessionDate} · Slot #{rec.slotNumber}
                        </span>
                      </div>
                      <p className="text-[11px] font-mono tabular-nums text-sky-200/60 mt-0.5">
                        {rec.spunAtDhaka} ·{' '}
                        {rec.dayType === 'friday'
                          ? 'Friday Mega'
                          : rec.dayType === 'monday'
                          ? 'Monday Special'
                          : 'Normal Day'}
                        {rec.transactionId ? ` · Tx ${rec.transactionId}` : ''}
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center justify-between md:justify-end gap-3 shrink-0">
                    <span
                      className={`px-2.5 py-1 rounded-lg border text-[11px] font-semibold ${
                        rec.isWinner
                          ? rec.walletCredited
                            ? 'bg-emerald-500/15 border-emerald-400/35 text-emerald-300'
                            : 'bg-amber-500/15 border-amber-400/35 text-amber-300'
                          : 'bg-white/6 border-white/12 text-sky-200/70'
                      }`}
                    >
                      {rec.isWinner
                        ? rec.walletCredited
                          ? 'Wallet Credited'
                          : 'Pending Credit'
                        : 'No Cash Prize'}
                    </span>
                    <span
                      className={`text-sm sm:text-base font-bold font-mono tabular-nums ${
                        rec.isWinner ? 'text-amber-300' : 'text-sky-200/75'
                      }`}
                    >
                      {rec.isWinner ? formatBdt(rec.prizeAmount) : getSpinPrizeLabelBn(0)}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* SUB-TAB 3: DAILY PRIZE RULES CONFIGURATION & AUDIT LOG */}
      {subTab === 'config' && (
        <div className="space-y-6">
          <form
            onSubmit={handleSaveConfigForm}
            className="rounded-2xl bg-[#0D1730]/95 border border-white/10 p-5 sm:p-6 space-y-5"
          >
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-white/10">
              <div>
                <h2 className="text-base sm:text-lg font-bold text-white">
                  Daily Spin &amp; Win Configuration
                </h2>
                <p className="text-xs text-sky-200/70 mt-0.5">
                  কঠোর সীমা: প্রতিদিন সর্বোচ্চ {SPIN_MAX_DAILY_PARTICIPANTS} জন অংশগ্রহণকারী এবং সর্বোচ্চ{' '}
                  {formatBdt(SPIN_MAX_DAILY_BUDGET_BDT)} বাজেট (রাত ১০:০০ PM BST)।
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  onClick={handleResetDefaults}
                  className="min-h-[40px] px-3.5 rounded-xl bg-white/8 hover:bg-white/12 border border-white/15 text-xs font-semibold text-teal-200 inline-flex items-center gap-1.5"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Reset Exact Spec Defaults</span>
                </button>
                <label className="inline-flex items-center gap-2.5 px-3.5 py-2.5 rounded-xl bg-[#070E20] border border-teal-400/35 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={draftEnabled}
                    onChange={(e) => setDraftEnabled(e.target.checked)}
                    className="w-4 h-4 accent-teal-400"
                  />
                  <span className="text-xs sm:text-sm font-semibold text-white">
                    Enable Daily Spin
                  </span>
                </label>
              </div>
            </div>

            {configValidationError && (
              <div className="p-3.5 rounded-xl bg-rose-500/10 border border-rose-400/35 text-xs text-rose-200 flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 text-rose-300 mt-0.5" />
                <span>{configValidationError}</span>
              </div>
            )}

            <div className="space-y-4">
              {renderPoolEditor(
                'Normal Days (মঙ্গল, বুধ, বৃহস্পতি, শনি, রবি)',
                'Default: 16× Thanks, 10× ৳5, 3× ৳10, 1× ৳20 (30 slots = ৳100)',
                draftNormal,
                setDraftNormal,
                normalStats
              )}
              {renderPoolEditor(
                'Every Monday — Special Spin (সোমবার)',
                'Default: 28× Thanks, 2× ৳50 (30 slots = ৳100)',
                draftMonday,
                setDraftMonday,
                mondayStats
              )}
              {renderPoolEditor(
                'Every Friday — Mega Spin (শুক্রবার)',
                'Default: 29× Thanks, 1× ৳100 (30 slots = ৳100)',
                draftFriday,
                setDraftFriday,
                fridayStats
              )}
            </div>

            <div className="flex justify-end pt-2">
              <button
                type="submit"
                disabled={savingConfig || Boolean(configValidationError)}
                className="min-h-[46px] px-6 rounded-xl bg-teal-500 hover:bg-teal-400 disabled:opacity-60 text-slate-950 text-sm font-semibold transition-colors"
              >
                {savingConfig ? 'Saving Spin Rules...' : 'Save Spin Configuration'}
              </button>
            </div>
          </form>

          {/* Recent Spin Audit Logs */}
          <div className="rounded-2xl bg-[#0D1730]/95 border border-white/10 overflow-hidden">
            <div className="p-4 sm:px-5 border-b border-white/10">
              <h3 className="text-sm sm:text-base font-bold text-white">
                Recent Spin Security &amp; Audit Logs
              </h3>
              <p className="text-xs text-sky-200/65">
                Immutable trace of prize assignments and admin rule updates
              </p>
            </div>
            {auditLogs.length === 0 ? (
              <div className="p-8 text-center text-xs text-sky-200/65">
                No spin audit logs recorded yet.
              </div>
            ) : (
              <div className="divide-y divide-white/8">
                {auditLogs.map((log) => (
                  <div
                    key={log.logId}
                    className="px-5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                  >
                    <div className="min-w-0">
                      <p className="text-white font-medium">{log.summary}</p>
                      <p className="text-[11px] font-mono tabular-nums text-sky-200/60 mt-0.5">
                        {log.sessionDate} · {log.action} · {formatDateTime(log.createdAt)}
                      </p>
                    </div>
                    {log.prizeAmount > 0 && (
                      <span className="font-mono tabular-nums font-bold text-emerald-300 shrink-0">
                        +{formatBdt(log.prizeAmount)}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
