import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  collection,
  doc,
  onSnapshot,
  query,
  where,
} from 'firebase/firestore';
import {
  ArrowLeft,
  Award,
  Calendar,
  CheckCircle2,
  Clock,
  Gift,
  History,
  Lock,
  Sparkles,
  Trophy,
  Users,
  Wallet,
  X,
} from 'lucide-react';
import { db } from '../lib/firebase';
import { apiRequest, formatBdt, toMillis } from '../lib/api';
import {
  SPIN_MAX_DAILY_PARTICIPANTS,
  SPIN_MESSAGES_BN,
  SPIN_WHEEL_SLICES,
  buildSpinRecordId,
  computePoolStats,
  computeWheelTargetRotation,
  createDefaultSpinConfig,
  formatCountdownParts,
  getDhakaSpinDateParts,
  getEligiblePrizeBreakdown,
  getInitialPoolForDayType,
  isPrizeEligibleForPool,
  toBengaliDigits,
} from '../lib/spin';
import { AvatarDisplay } from './MediaView';
import type {
  MemberPageTab,
  MemberWallet,
  SpinConfig,
  SpinPoolCounts,
  SpinPrizeAmount,
  SpinRecord,
  SpinSession,
  UserProfile,
} from '../types';

interface SpinPlayResponse {
  ok: boolean;
  record: SpinRecord;
  messageBn: string;
}

const WHEEL_RADIUS = 150;
const WHEEL_CENTER = 170;

function polarToCartesian(cx: number, cy: number, r: number, angleDegClockwiseFromTop: number) {
  const rad = ((angleDegClockwiseFromTop - 90) * Math.PI) / 180;
  return {
    x: cx + r * Math.cos(rad),
    y: cy + r * Math.sin(rad),
  };
}

function buildWedgePath(cx: number, cy: number, r: number, startAngle: number, endAngle: number): string {
  const start = polarToCartesian(cx, cy, r, endAngle);
  const end = polarToCartesian(cx, cy, r, startAngle);
  const largeArc = endAngle - startAngle <= 180 ? '0' : '1';
  return `M ${cx} ${cy} L ${start.x} ${start.y} A ${r} ${r} 0 ${largeArc} 0 ${end.x} ${end.y} Z`;
}

const CONFETTI_COLORS = ['#14B8A6', '#F59E0B', '#EC4899', '#3B82F6', '#10B981', '#A855F7'];

export function SpinWheelView({
  profile,
  wallet,
  onNavigate,
}: {
  profile: UserProfile;
  wallet: MemberWallet | null;
  onNavigate: (tab: MemberPageTab) => void;
}) {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const dhaka = useMemo(() => getDhakaSpinDateParts(nowMs), [nowMs]);

  const [spinConfig, setSpinConfig] = useState<SpinConfig | null>(null);
  const [todaySession, setTodaySession] = useState<SpinSession | null>(null);
  const [todayMyRecord, setTodayMyRecord] = useState<SpinRecord | null>(null);
  const [myHistory, setMyHistory] = useState<SpinRecord[]>([]);
  const [winnerRecords, setWinnerRecords] = useState<SpinRecord[]>([]);

  const [spinning, setSpinning] = useState(false);
  const [wheelRotation, setWheelRotation] = useState(0);
  const [spinError, setSpinError] = useState<string | null>(null);
  const [resultModal, setResultModal] = useState<{
    record: SpinRecord;
    messageBn: string;
  } | null>(null);
  const [showConfetti, setShowConfetti] = useState(false);

  const finishTimerRef = useRef<number | null>(null);
  const confettiTimerRef = useRef<number | null>(null);

  // Live 1-second Dhaka clock tick for countdown & midnight reset
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    return () => {
      if (finishTimerRef.current) window.clearTimeout(finishTimerRef.current);
      if (confettiTimerRef.current) window.clearTimeout(confettiTimerRef.current);
    };
  }, []);

  // 1. Global Spin Configuration
  useEffect(() => {
    return onSnapshot(
      doc(db, 'spinConfig', 'global'),
      (snap) => {
        setSpinConfig(snap.exists() ? (snap.data() as SpinConfig) : createDefaultSpinConfig());
      },
      (err) => {
        console.error('Spin config listener error:', err);
        setSpinError('স্পিন কনফিগারেশন লোড করতে সমস্যা হয়েছে। অনুগ্রহ করে পেজ রিফ্রেশ করুন।');
      }
    );
  }, []);

  // 2. Today's Dhaka Session (automatically rolls over at 00:00 BST when dhaka.sessionDate updates)
  useEffect(() => {
    return onSnapshot(
      doc(db, 'spinSessions', dhaka.sessionDate),
      (snap) => {
        setTodaySession(snap.exists() ? (snap.data() as SpinSession) : null);
      },
      (err) => {
        console.error('Spin session listener error:', err);
        setSpinError('আজকের স্পিন সেশন লোড করতে সমস্যা হয়েছে। অনুগ্রহ করে পেজ রিফ্রেশ করুন।');
      }
    );
  }, [dhaka.sessionDate]);

  // 3. Current Member's Today Spin Record
  useEffect(() => {
    const recId = buildSpinRecordId(dhaka.sessionDate, profile.uid);
    return onSnapshot(
      doc(db, 'spinRecords', recId),
      (snap) => {
        setTodayMyRecord(snap.exists() ? (snap.data() as SpinRecord) : null);
      },
      (err) => {
        console.error('Spin today record listener error:', err);
        setSpinError('আপনার আজকের স্পিন তথ্য লোড করতে সমস্যা হয়েছে। অনুগ্রহ করে পেজ রিফ্রেশ করুন।');
      }
    );
  }, [dhaka.sessionDate, profile.uid]);

  // 4. Current Member's Personal Spin History
  useEffect(() => {
    return onSnapshot(
      query(collection(db, 'spinRecords'), where('userId', '==', profile.uid)),
      (snap) => {
        const list = snap.docs.map((d) => d.data() as SpinRecord);
        list.sort((a, b) => {
          const cmp = b.sessionDate.localeCompare(a.sessionDate);
          return cmp !== 0 ? cmp : toMillis(b.createdAt) - toMillis(a.createdAt);
        });
        setMyHistory(list);
      },
      (err) => {
        console.error('Spin personal history listener error:', err);
      }
    );
  }, [profile.uid]);

  // 5. Daily Winner Feed (strictly isWinner == true per security rules)
  useEffect(() => {
    return onSnapshot(
      query(collection(db, 'spinRecords'), where('isWinner', '==', true)),
      (snap) => {
        const list = snap.docs.map((d) => d.data() as SpinRecord);
        list.sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
        setWinnerRecords(list);
      },
      (err) => {
        console.error('Spin winners listener error:', err);
      }
    );
  }, []);

  const initialDayPool: SpinPoolCounts = useMemo(
    () => getInitialPoolForDayType(dhaka.dayType, spinConfig),
    [dhaka.dayType, spinConfig]
  );

  const dayPoolStats = useMemo(() => computePoolStats(initialDayPool), [initialDayPool]);

  const isGlobalEnabled = spinConfig ? spinConfig.isEnabled : true;
  const isSessionEnabled = todaySession ? todaySession.isEnabled : true;
  const isSpinEnabled = isGlobalEnabled && isSessionEnabled;

  const maxSlots = todaySession?.maxSlots || dayPoolStats.totalSlots || SPIN_MAX_DAILY_PARTICIPANTS;
  const participantsCount = todaySession?.participantsCount ?? 0;
  const remainingSlots = Math.max(0, maxSlots - participantsCount);
  const slotsFull = participantsCount >= maxSlots;

  const eligiblePrizeRows = useMemo(
    () => getEligiblePrizeBreakdown(dhaka.dayType, spinConfig, todaySession?.remainingPool ?? null),
    [dhaka.dayType, spinConfig, todaySession]
  );

  const todayWinners = useMemo(
    () =>
      winnerRecords
        .filter((w) => w.sessionDate === dhaka.sessionDate)
        .sort((a, b) => a.slotNumber - b.slotNumber),
    [winnerRecords, dhaka.sessionDate]
  );

  const countdown = useMemo(
    () =>
      formatCountdownParts(
        dhaka.isOpenWindow ? dhaka.msUntilNextSessionOpen : dhaka.msUntilTodayOpen
      ),
    [dhaka.isOpenWindow, dhaka.msUntilNextSessionOpen, dhaka.msUntilTodayOpen]
  );

  const canSpinNow =
    !spinning &&
    isSpinEnabled &&
    dhaka.isOpenWindow &&
    !slotsFull &&
    !todayMyRecord &&
    profile.status === 'approved';

  const statusHeadline = useMemo(() => {
    if (!isSpinEnabled) return SPIN_MESSAGES_BN.disabledByAdmin;
    if (!dhaka.isOpenWindow) return SPIN_MESSAGES_BN.beforeOpen;
    if (todayMyRecord) return SPIN_MESSAGES_BN.alreadySpun;
    if (slotsFull) return SPIN_MESSAGES_BN.slotsFull;
    return 'স্পিন চালু আছে! আপনার ভাগ্য পরীক্ষা করুন।';
  }, [isSpinEnabled, dhaka.isOpenWindow, todayMyRecord, slotsFull]);

  const handlePlaySpin = async () => {
    if (!canSpinNow) return;
    setSpinError(null);
    setSpinning(true);

    try {
      const response = await apiRequest<SpinPlayResponse>('/api/spin/play', {
        method: 'POST',
      });

      const prizeAmt = Number(response.record?.prizeAmount || 0) as SpinPrizeAmount;
      const jitter = 0.25 + (crypto.getRandomValues(new Uint32Array(1))[0] / 0xffffffff) * 0.5;
      const nextAngle = computeWheelTargetRotation(wheelRotation, prizeAmt, jitter, 7);
      setWheelRotation(nextAngle);

      if (finishTimerRef.current) window.clearTimeout(finishTimerRef.current);
      finishTimerRef.current = window.setTimeout(() => {
        setSpinning(false);
        setResultModal({
          record: response.record,
          messageBn: response.messageBn,
        });
        if (prizeAmt > 0) {
          setShowConfetti(true);
          if (confettiTimerRef.current) window.clearTimeout(confettiTimerRef.current);
          confettiTimerRef.current = window.setTimeout(() => setShowConfetti(false), 4500);
        }
      }, 4700);
    } catch (err) {
      setSpinning(false);
      setSpinError(err instanceof Error ? err.message : 'স্পিন সম্পন্ন করা যায়নি। আবার চেষ্টা করুন।');
    }
  };

  const progressPct = Math.min(100, Math.round((participantsCount / Math.max(1, maxSlots)) * 100));

  return (
    <div className="space-y-6 relative">
      {/* Confetti Celebration Overlay on Cash Win */}
      {showConfetti && (
        <div
          aria-hidden="true"
          className="fixed inset-0 z-50 pointer-events-none overflow-hidden"
        >
          {Array.from({ length: 36 }).map((_, idx) => {
            const left = `${(idx * 29) % 100}%`;
            const delay = `${(idx % 9) * 0.12}s`;
            const duration = `${2.2 + (idx % 5) * 0.35}s`;
            const color = CONFETTI_COLORS[idx % CONFETTI_COLORS.length];
            return (
              <span
                key={idx}
                className="absolute -top-4 w-2.5 h-3.5 rounded-sm animate-bounce"
                style={{
                  left,
                  backgroundColor: color,
                  animationDelay: delay,
                  animationDuration: duration,
                  transform: `translateY(${((idx * 17) % 85) + 10}vh) rotate(${idx * 40}deg)`,
                  opacity: 0.9,
                }}
              />
            );
          })}
        </div>
      )}

      {/* Header Banner */}
      <div className="rounded-3xl bg-gradient-to-r from-[#141A3F] via-[#0F1B3D] to-[#0A223A] border border-amber-400/30 p-5 sm:p-6 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => onNavigate('home')}
              className="min-h-[38px] px-3 rounded-xl bg-white/8 hover:bg-white/12 border border-white/12 text-xs font-semibold text-sky-100 inline-flex items-center gap-1.5 transition-colors"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>হোমে ফিরুন</span>
            </button>
            <span className="px-2.5 py-1 rounded-lg bg-amber-400/15 border border-amber-400/35 text-[11px] font-semibold text-amber-200">
              MTS Apps · Daily Spin & Win
            </span>
          </div>

          <h1 className="text-xl sm:text-2xl font-bold text-white flex items-center gap-2.5">
            <Sparkles className="w-6 h-6 text-amber-300 shrink-0" />
            <span>ডেইলি স্পিন ও জিতুন</span>
          </h1>
          <p className="text-xs sm:text-sm text-sky-200/80">
            {dhaka.bengaliDateLabel} ·{' '}
            <span className="text-amber-200 font-semibold">{dhaka.bengaliDayTypeLabel}</span>
          </p>
        </div>

        {/* Live Wallet + Daily Slots KPI */}
        <div className="grid grid-cols-2 gap-3 shrink-0">
          <button
            type="button"
            onClick={() => onNavigate('wallet')}
            className="text-left rounded-2xl bg-[#091227]/90 border border-emerald-400/30 px-4 py-3 hover:border-emerald-400/50 transition-colors"
          >
            <p className="text-[11px] text-sky-200/75 inline-flex items-center gap-1">
              <Wallet className="w-3.5 h-3.5 text-emerald-300" />
              <span>ওয়ালেট ব্যালেন্স</span>
            </p>
            <p className="mt-1 text-lg sm:text-xl font-bold font-mono tabular-nums text-emerald-300">
              {formatBdt(wallet?.availableBalance ?? 0)}
            </p>
          </button>

          <div className="rounded-2xl bg-[#091227]/90 border border-amber-400/30 px-4 py-3">
            <p className="text-[11px] text-sky-200/75 inline-flex items-center gap-1">
              <Users className="w-3.5 h-3.5 text-amber-300" />
              <span>আজকের স্লট</span>
            </p>
            <p className="mt-1 text-lg sm:text-xl font-bold font-mono tabular-nums text-amber-300">
              {toBengaliDigits(participantsCount)}/{toBengaliDigits(maxSlots)} সম্পন্ন
            </p>
          </div>
        </div>
      </div>

      {/* Status & Countdown Bar */}
      <div
        className={`rounded-2xl border p-4 sm:p-5 flex flex-col md:flex-row md:items-center justify-between gap-4 ${
          !isSpinEnabled || slotsFull
            ? 'bg-rose-500/10 border-rose-400/30'
            : !dhaka.isOpenWindow
            ? 'bg-amber-500/10 border-amber-400/35'
            : todayMyRecord
            ? 'bg-teal-500/12 border-teal-400/35'
            : 'bg-emerald-500/12 border-emerald-400/35'
        }`}
      >
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            {dhaka.isOpenWindow && isSpinEnabled && !slotsFull && !todayMyRecord ? (
              <Sparkles className="w-4 h-4 text-emerald-300 shrink-0" />
            ) : (
              <Clock className="w-4 h-4 text-amber-300 shrink-0" />
            )}
            <p className="text-sm sm:text-base font-bold text-white">{statusHeadline}</p>
          </div>
          <p className="text-xs text-sky-200/75">
            প্রতিদিন রাত ১০:০০ টায় (বাংলাদেশ সময়) ৩০ জন অনুমোদিত মেম্বারের জন্য স্পিন চালু হয়।{' '}
            {slotsFull
              ? 'আজকের ৩০টি স্লট পূর্ণ হয়েছে।'
              : `আরও ${toBengaliDigits(remainingSlots)}টি স্লট খালি রয়েছে।`}
          </p>
        </div>

        <div className="shrink-0 rounded-xl bg-[#081024]/90 border border-white/12 px-4 py-2.5 text-center">
          <p className="text-[11px] text-sky-200/70">
            {dhaka.isOpenWindow ? 'পরবর্তী দিনের স্পিন শুরু হতে বাকি' : 'আজ রাত ১০টা শুরু হতে বাকি'}
          </p>
          <p className="mt-0.5 text-base sm:text-lg font-bold font-mono tabular-nums text-amber-300">
            {countdown.bnText}
          </p>
        </div>
      </div>

      {/* Main Interactive Wheel + Today's Prize Rules Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left: Spin Wheel Card */}
        <div className="lg:col-span-7 rounded-3xl bg-[#0D1730]/95 border border-white/10 p-5 sm:p-6 flex flex-col items-center space-y-5">
          {/* Slot Progress */}
          <div className="w-full space-y-1.5">
            <div className="flex items-center justify-between text-xs text-sky-200/80">
              <span>দৈনিক অংশগ্রহণ সীমা</span>
              <span className="font-mono tabular-nums font-semibold text-white">
                {toBengaliDigits(participantsCount)} / {toBengaliDigits(maxSlots)} জন (বাকি{' '}
                {toBengaliDigits(remainingSlots)})
              </span>
            </div>
            <div className="h-2.5 w-full rounded-full bg-[#081022] border border-white/10 overflow-hidden">
              <div
                className="h-full rounded-full bg-gradient-to-r from-teal-400 via-amber-400 to-rose-400 transition-all duration-500"
                style={{ width: `${progressPct}%` }}
              />
            </div>
          </div>

          {/* Colorful Animated SVG Spin Wheel */}
          <div className="relative w-full max-w-[330px] aspect-square flex items-center justify-center my-1">
            {/* Top 12-o'clock Pointer */}
            <div
              aria-hidden="true"
              className="absolute -top-2 left-1/2 -translate-x-1/2 z-20 drop-shadow-[0_4px_10px_rgba(0,0,0,0.65)]"
            >
              <svg width="36" height="42" viewBox="0 0 36 42">
                <polygon
                  points="18,40 3,6 33,6"
                  fill="#FBBF24"
                  stroke="#091227"
                  strokeWidth="3"
                  strokeLinejoin="round"
                />
                <circle cx="18" cy="10" r="4" fill="#FFFFFF" />
              </svg>
            </div>

            {/* Outer Rim + Rotating SVG Disc */}
            <div className="relative w-full h-full rounded-full p-2.5 bg-gradient-to-br from-amber-300 via-amber-500 to-amber-700 shadow-[0_0_40px_-8px_rgba(245,158,11,0.45)]">
              <div className="w-full h-full rounded-full bg-[#081022] p-1 overflow-hidden">
                <svg
                  viewBox="0 0 340 340"
                  className="w-full h-full select-none"
                  style={{
                    transform: `rotate(${wheelRotation}deg)`,
                    transition: spinning
                      ? 'transform 4600ms cubic-bezier(0.12, 0.85, 0.14, 1)'
                      : 'transform 300ms ease-out',
                  }}
                >
                  {SPIN_WHEEL_SLICES.map((slice) => {
                    const startAngle = slice.index * 60;
                    const endAngle = startAngle + 60;
                    const midAngle = startAngle + 30;
                    const eligibleToday = isPrizeEligibleForPool(slice.amount, initialDayPool);
                    const textPos = polarToCartesian(WHEEL_CENTER, WHEEL_CENTER, 96, midAngle);

                    return (
                      <g key={slice.amount} opacity={eligibleToday ? 1 : 0.42}>
                        <path
                          d={buildWedgePath(
                            WHEEL_CENTER,
                            WHEEL_CENTER,
                            WHEEL_RADIUS,
                            startAngle,
                            endAngle
                          )}
                          fill={slice.color}
                          stroke="#091227"
                          strokeWidth="2.5"
                        />
                        <text
                          x={textPos.x}
                          y={textPos.y}
                          fill={slice.textColor}
                          fontSize={slice.amount >= 100 ? '14' : '15'}
                          fontWeight="800"
                          textAnchor="middle"
                          dominantBaseline="middle"
                          transform={`rotate(${midAngle - 90}, ${textPos.x}, ${textPos.y})`}
                        >
                          {slice.shortLabel}
                        </text>
                      </g>
                    );
                  })}

                  {/* Outer Light Pins */}
                  {Array.from({ length: 12 }).map((_, idx) => {
                    const pt = polarToCartesian(WHEEL_CENTER, WHEEL_CENTER, WHEEL_RADIUS + 4, idx * 30);
                    return <circle key={idx} cx={pt.x} cy={pt.y} r="3.2" fill="#FEF3C7" />;
                  })}

                  {/* Center Hub */}
                  <circle
                    cx={WHEEL_CENTER}
                    cy={WHEEL_CENTER}
                    r="30"
                    fill="#0A1329"
                    stroke="#FBBF24"
                    strokeWidth="4"
                  />
                  <text
                    x={WHEEL_CENTER}
                    y={WHEEL_CENTER - 2}
                    fill="#FDE68A"
                    fontSize="11"
                    fontWeight="800"
                    textAnchor="middle"
                    dominantBaseline="middle"
                  >
                    MTS
                  </text>
                  <text
                    x={WHEEL_CENTER}
                    y={WHEEL_CENTER + 11}
                    fill="#5EEAD4"
                    fontSize="9"
                    fontWeight="700"
                    textAnchor="middle"
                    dominantBaseline="middle"
                  >
                    SPIN
                  </text>
                </svg>
              </div>
            </div>
          </div>

          {spinError && (
            <div
              role="alert"
              className="w-full p-3.5 rounded-xl bg-rose-500/15 border border-rose-400/35 text-xs sm:text-sm text-rose-100 text-center font-medium"
            >
              {spinError}
            </div>
          )}

          {/* Primary Action Button */}
          <button
            type="button"
            disabled={!canSpinNow}
            onClick={() => void handlePlaySpin()}
            className={`w-full max-w-xs min-h-[52px] px-6 rounded-2xl text-base font-bold inline-flex items-center justify-center gap-2 transition-all shadow-lg ${
              canSpinNow
                ? 'bg-gradient-to-r from-amber-400 via-amber-300 to-teal-300 text-slate-950 hover:brightness-105 active:scale-[0.98]'
                : 'bg-white/10 text-sky-200/50 border border-white/10 cursor-not-allowed'
            }`}
          >
            {spinning ? (
              <span>চাকা ঘুরছে...</span>
            ) : !dhaka.isOpenWindow ? (
              <>
                <Lock className="w-4 h-4" />
                <span>রাত ১০টায় স্পিন খুলবে</span>
              </>
            ) : slotsFull ? (
              <span>আজকের স্পিন শেষ</span>
            ) : todayMyRecord ? (
              <span>আজকের স্পিন সম্পন্ন হয়েছে</span>
            ) : !isSpinEnabled ? (
              <span>সাময়িকভাবে বন্ধ</span>
            ) : (
              <>
                <Sparkles className="w-5 h-5" />
                <span>এখনই স্পিন করুন</span>
              </>
            )}
          </button>

          {/* Latest Spin Result Card */}
          {todayMyRecord && (
            <div
              className={`w-full rounded-2xl border p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                todayMyRecord.isWinner
                  ? 'bg-emerald-500/12 border-emerald-400/35'
                  : 'bg-[#091227]/90 border-white/12'
              }`}
            >
              <div className="space-y-1">
                <p className="text-xs text-sky-200/75">আপনার আজকের স্পিন ফলাফল</p>
                <p className="text-base font-bold text-white">
                  স্লট #{toBengaliDigits(todayMyRecord.slotNumber)} ·{' '}
                  <span className={todayMyRecord.isWinner ? 'text-emerald-300' : 'text-amber-200'}>
                    {todayMyRecord.prizeLabel}
                  </span>
                </p>
                <p className="text-[11px] font-mono tabular-nums text-sky-200/65">
                  {todayMyRecord.spunAtDhaka}
                  {todayMyRecord.transactionId ? ` · Tx: ${todayMyRecord.transactionId}` : ''}
                </p>
              </div>
              {todayMyRecord.isWinner && (
                <span className="px-3 py-1.5 rounded-xl bg-emerald-500/20 border border-emerald-400/40 text-xs font-semibold text-emerald-200 inline-flex items-center gap-1.5 shrink-0">
                  <CheckCircle2 className="w-4 h-4" />
                  <span>Wallet-এ জমা হয়েছে</span>
                </span>
              )}
            </div>
          )}
        </div>

        {/* Right: Today's Eligible Prizes & Rules + Today's Winners */}
        <div className="lg:col-span-5 space-y-6">
          {/* Today's Eligible Prizes ONLY */}
          <section className="rounded-3xl bg-[#0D1730]/95 border border-white/10 overflow-hidden">
            <div className="px-5 py-4 border-b border-white/10 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Gift className="w-4 h-4 text-amber-300" />
                <h2 className="text-sm sm:text-base font-bold text-white">আজকের নির্ধারিত পুরস্কার</h2>
              </div>
              <span className="text-xs font-mono tabular-nums text-teal-300 font-semibold">
                মোট বাজেট {formatBdt(dayPoolStats.totalBudgetBdt)}
              </span>
            </div>

            <div className="divide-y divide-white/8">
              {eligiblePrizeRows.map((row) => (
                <div
                  key={row.amount}
                  className="px-5 py-3 flex items-center justify-between gap-3 text-xs sm:text-sm"
                >
                  <div>
                    <p className={`font-bold ${row.isCash ? 'text-emerald-300' : 'text-sky-100'}`}>
                      {row.labelBn}
                    </p>
                    <p className="text-[11px] text-sky-200/65">
                      মোট বরাদ্দ: {toBengaliDigits(row.configuredCount)} জন
                      {row.isCash ? ` (${formatBdt(row.totalPayoutBdt)})` : ''}
                    </p>
                  </div>
                  <span className="px-2.5 py-1 rounded-lg bg-[#081022] border border-white/10 text-xs font-mono tabular-nums text-sky-100">
                    বাকি: {toBengaliDigits(row.remainingCount)}
                  </span>
                </div>
              ))}
            </div>

            <div className="px-5 py-3 bg-[#091227] border-t border-white/8 text-[11px] text-sky-200/70 space-y-1">
              <p>• চাকার ফলাফল সম্পূর্ণভাবে সার্ভার থেকে নিরাপদ ও নিরপেক্ষভাবে নির্ধারিত হয়।</p>
              <p>• ৫, ১০, ২০, ৫০ বা ১০০ টাকা জিতলে সাথে সাথে Wallet-এ অটো যোগ হয়ে যায়।</p>
              <p>• প্রতি সপ্তাহে সোমবার স্পেশাল (২×৳৫০) এবং শুক্রবার মেগা স্পিন (১×৳১০০)।</p>
            </div>
          </section>

          {/* Today's Winners List */}
          <section className="rounded-3xl bg-[#0D1730]/95 border border-white/10 overflow-hidden">
            <div className="px-5 py-4 border-b border-white/10 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Trophy className="w-4 h-4 text-amber-300" />
                <h2 className="text-sm sm:text-base font-bold text-white">আজকের বিজয়ী তালিকা</h2>
              </div>
              <span className="text-xs font-mono tabular-nums text-amber-200">
                {toBengaliDigits(todayWinners.length)} জন বিজয়ী
              </span>
            </div>

            {todayWinners.length === 0 ? (
              <div className="p-6 text-center text-xs text-sky-200/65">
                আজ এখনো কোনো ক্যাশ বিজয়ী নির্ধারিত হয়নি। রাত ১০টার পর স্পিন করে প্রথম বিজয়ী হোন!
              </div>
            ) : (
              <div className="divide-y divide-white/8 max-h-80 overflow-y-auto">
                {todayWinners.map((w) => (
                  <div
                    key={w.recordId}
                    className="px-5 py-3 flex items-center justify-between gap-3"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <AvatarDisplay
                        photoAssetId={w.photoAssetId}
                        fullName={w.memberName}
                        sizeClass="w-9 h-9 text-xs"
                      />
                      <div className="min-w-0">
                        <p className="text-xs sm:text-sm font-semibold text-white truncate">
                          {w.memberName}
                        </p>
                        <p className="text-[11px] font-mono tabular-nums text-sky-200/65">
                          {w.memberId} · স্লট #{toBengaliDigits(w.slotNumber)}
                        </p>
                      </div>
                    </div>
                    <span className="px-2.5 py-1 rounded-lg bg-emerald-500/15 border border-emerald-400/35 text-xs font-mono tabular-nums font-bold text-emerald-300 shrink-0">
                      +{formatBdt(w.prizeAmount)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>

      {/* Personal Spin History */}
      <section className="rounded-3xl bg-[#0D1730]/95 border border-white/10 overflow-hidden">
        <div className="px-5 py-4 border-b border-white/10 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <History className="w-4 h-4 text-teal-300" />
            <h2 className="text-sm sm:text-base font-bold text-white">আপনার স্পিন ইতিহাস</h2>
          </div>
          <span className="text-xs font-mono tabular-nums text-sky-200/70">
            মোট {toBengaliDigits(myHistory.length)} বার অংশগ্রহণ
          </span>
        </div>

        {myHistory.length === 0 ? (
          <div className="p-8 text-center text-xs sm:text-sm text-sky-200/65">
            আপনি এখনো কোনো স্পিনে অংশগ্রহণ করেননি। আজ রাত ১০টায় প্রথম স্পিন করুন!
          </div>
        ) : (
          <div className="divide-y divide-white/8">
            {myHistory.map((item) => (
              <div
                key={item.recordId}
                className="px-5 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
              >
                <div className="space-y-0.5 min-w-0">
                  <p className="text-xs sm:text-sm font-semibold text-white flex items-center gap-2">
                    <Calendar className="w-3.5 h-3.5 text-teal-300 shrink-0" />
                    <span>{item.sessionDate}</span>
                    <span className="text-sky-200/60 font-normal">
                      · স্লট #{toBengaliDigits(item.slotNumber)}
                    </span>
                  </p>
                  <p className="text-[11px] font-mono tabular-nums text-sky-200/60 truncate">
                    {item.spunAtDhaka}
                    {item.transactionId ? ` · Tx: ${item.transactionId}` : ''}
                  </p>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  {item.isWinner ? (
                    <span className="px-3 py-1 rounded-xl bg-emerald-500/15 border border-emerald-400/35 text-xs font-bold font-mono tabular-nums text-emerald-300">
                      +{formatBdt(item.prizeAmount)} (ওয়ালেটে জমা)
                    </span>
                  ) : (
                    <span className="px-3 py-1 rounded-xl bg-white/8 border border-white/12 text-xs font-semibold text-sky-200">
                      Thanks (৳০)
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Result Modal */}
      {resultModal && (
        <div
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setResultModal(null)}
        >
          <div
            className="w-full max-w-md rounded-3xl bg-[#0D1730] border border-amber-400/40 p-6 text-center space-y-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => setResultModal(null)}
                className="min-h-[36px] min-w-[36px] rounded-xl bg-white/8 hover:bg-white/12 flex items-center justify-center text-sky-200"
                aria-label="বন্ধ করুন"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div
              className={`w-16 h-16 mx-auto rounded-2xl flex items-center justify-center ${
                resultModal.record.isWinner
                  ? 'bg-emerald-500/20 border border-emerald-400/40 text-emerald-300'
                  : 'bg-amber-400/15 border border-amber-400/35 text-amber-300'
              }`}
            >
              {resultModal.record.isWinner ? (
                <Award className="w-8 h-8" />
              ) : (
                <Gift className="w-8 h-8" />
              )}
            </div>

            <h2 className="text-xl font-bold text-white">
              {resultModal.record.isWinner ? 'অভিনন্দন! আপনি জিতেছেন!' : 'ধন্যবাদ!'}
            </h2>

            {resultModal.record.isWinner && (
              <p className="text-3xl font-extrabold font-mono tabular-nums text-emerald-300">
                +{formatBdt(resultModal.record.prizeAmount)}
              </p>
            )}

            <p className="text-sm text-sky-100 leading-relaxed">{resultModal.messageBn}</p>

            {resultModal.record.transactionId && (
              <p className="text-[11px] font-mono tabular-nums text-sky-200/70">
                Transaction ID: {resultModal.record.transactionId}
              </p>
            )}

            <div className="flex flex-col sm:flex-row gap-2.5 pt-2">
              {resultModal.record.isWinner && (
                <button
                  type="button"
                  onClick={() => {
                    setResultModal(null);
                    onNavigate('wallet');
                  }}
                  className="flex-1 min-h-[44px] px-4 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-sm font-bold inline-flex items-center justify-center gap-1.5"
                >
                  <Wallet className="w-4 h-4" />
                  <span>ওয়ালেট দেখুন</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => setResultModal(null)}
                className="flex-1 min-h-[44px] px-4 rounded-xl bg-white/10 hover:bg-white/15 text-white text-sm font-semibold"
              >
                ঠিক আছে
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
