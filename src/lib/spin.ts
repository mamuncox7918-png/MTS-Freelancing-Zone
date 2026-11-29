import type {
  SpinConfig,
  SpinDayType,
  SpinPoolCounts,
  SpinPrizeAmount,
  SpinRecord,
} from '../types';

export const DHAKA_UTC_OFFSET_MS = 6 * 60 * 60 * 1000;
export const SPIN_OPEN_HOUR_DHAKA = 22; // 10:00 PM BST
export const SPIN_MAX_DAILY_PARTICIPANTS = 30;
export const SPIN_MAX_DAILY_BUDGET_BDT = 100;
export const SPIN_SESSION_DATE_REGEX = /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/;

export const SPIN_MESSAGES_BN = {
  beforeOpen: 'আজ রাত ১০টায় স্পিন শুরু হবে।',
  slotsFull: 'আজকের স্পিন শেষ! আগামীকাল আবার চেষ্টা করুন।',
  alreadySpun: 'আপনি আজকের স্পিন ইতিমধ্যেই সম্পন্ন করেছেন। আগামীকাল রাত ১০টায় আবার চেষ্টা করুন।',
  disabledByAdmin: 'সাময়িকভাবে ডেইলি স্পিন বন্ধ রয়েছে। অনুগ্রহ করে পরে চেষ্টা করুন।',
  thanksResult: 'দুঃখিত! আজ আপনি Thanks পেয়েছেন। আগামীকাল আবার চেষ্টা করুন।',
  winResult: (amount: number) =>
    `অভিনন্দন! আপনি ${toBengaliDigits(amount)} টাকা জিতেছেন। আপনার Wallet-এ জমা হয়েছে।`,
} as const;

export const DEFAULT_NORMAL_POOL: Readonly<SpinPoolCounts> = Object.freeze({
  p0: 16,
  p5: 10,
  p10: 3,
  p20: 1,
  p50: 0,
  p100: 0,
});

export const DEFAULT_MONDAY_POOL: Readonly<SpinPoolCounts> = Object.freeze({
  p0: 28,
  p5: 0,
  p10: 0,
  p20: 0,
  p50: 2,
  p100: 0,
});

export const DEFAULT_FRIDAY_POOL: Readonly<SpinPoolCounts> = Object.freeze({
  p0: 29,
  p5: 0,
  p10: 0,
  p20: 0,
  p50: 0,
  p100: 1,
});

export interface SpinWheelSlice {
  index: number;
  amount: SpinPrizeAmount;
  labelBn: string;
  labelEn: string;
  shortLabel: string;
  color: string;
  textColor: string;
}

export const SPIN_WHEEL_SLICES: readonly SpinWheelSlice[] = [
  {
    index: 0,
    amount: 0,
    labelBn: 'Thanks',
    labelEn: 'Thanks',
    shortLabel: 'Thanks',
    color: '#334155',
    textColor: '#F8FAFC',
  },
  {
    index: 1,
    amount: 5,
    labelBn: '5 টাকা',
    labelEn: '5 Taka',
    shortLabel: '5 টাকা',
    color: '#0D9488',
    textColor: '#FFFFFF',
  },
  {
    index: 2,
    amount: 50,
    labelBn: '50 টাকা',
    labelEn: '50 Taka',
    shortLabel: '50 টাকা',
    color: '#D97706',
    textColor: '#FFFFFF',
  },
  {
    index: 3,
    amount: 10,
    labelBn: '10 টাকা',
    labelEn: '10 Taka',
    shortLabel: '10 টাকা',
    color: '#2563EB',
    textColor: '#FFFFFF',
  },
  {
    index: 4,
    amount: 100,
    labelBn: '100 টাকা',
    labelEn: '100 Taka',
    shortLabel: '100 টাকা',
    color: '#DB2777',
    textColor: '#FFFFFF',
  },
  {
    index: 5,
    amount: 20,
    labelBn: '20 টাকা',
    labelEn: '20 Taka',
    shortLabel: '20 টাকা',
    color: '#7C3AED',
    textColor: '#FFFFFF',
  },
];

const BENGALI_DIGITS = ['০', '১', '২', '৩', '৪', '৫', '৬', '৭', '৮', '৯'];

export function toBengaliDigits(value: number | string): string {
  return String(value).replace(/\d/g, (d) => BENGALI_DIGITS[Number(d)] ?? d);
}

const BN_WEEKDAYS = [
  'রবিবার',
  'সোমবার',
  'মঙ্গলবার',
  'বুধবার',
  'বৃহস্পতিবার',
  'শুক্রবার',
  'শনিবার',
];

const BN_MONTHS = [
  'জানুয়ারি',
  'ফেব্রুয়ারি',
  'মার্চ',
  'এপ্রিল',
  'মে',
  'জুন',
  'জুলাই',
  'আগস্ট',
  'সেপ্টেম্বর',
  'অক্টোবর',
  'নভেম্বর',
  'ডিসেম্বর',
];

export interface DhakaSpinDateParts {
  sessionDate: string;
  monthKey: string;
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  jsDayOfWeek: number; // 0 (Sun) - 6 (Sat)
  isoDayOfWeek: number; // 1 (Mon) - 7 (Sun)
  dayType: SpinDayType;
  isOpenWindow: boolean;
  todayOpenUtcMs: number;
  nextSessionOpenUtcMs: number;
  msUntilTodayOpen: number;
  msUntilNextSessionOpen: number;
  formattedDhakaDateTime: string;
  bengaliDateLabel: string;
  bengaliDayTypeLabel: string;
}

export function getDayTypeFromJsWeekday(jsDayOfWeek: number): SpinDayType {
  if (jsDayOfWeek === 1) return 'monday';
  if (jsDayOfWeek === 5) return 'friday';
  return 'normal';
}

export function getBengaliDayTypeLabel(dayType: SpinDayType): string {
  if (dayType === 'monday') return 'সোমবার স্পেশাল স্পিন (২ জন ৫০ টাকা)';
  if (dayType === 'friday') return 'শুক্রবার মেগা স্পিন (১ জন ১০০ টাকা)';
  return 'সাধারণ দিনের স্পিন (১০০ টাকা বাজেট)';
}

export function getDhakaSpinDateParts(nowMs = Date.now()): DhakaSpinDateParts {
  const shifted = new Date(nowMs + DHAKA_UTC_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  const hour = shifted.getUTCHours();
  const minute = shifted.getUTCMinutes();
  const second = shifted.getUTCSeconds();
  const jsDayOfWeek = shifted.getUTCDay();
  const isoDayOfWeek = jsDayOfWeek === 0 ? 7 : jsDayOfWeek;
  const dayType = getDayTypeFromJsWeekday(jsDayOfWeek);

  const mm = String(month).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  const hh = String(hour).padStart(2, '0');
  const min = String(minute).padStart(2, '0');
  const sec = String(second).padStart(2, '0');

  const sessionDate = `${year}-${mm}-${dd}`;
  const monthKey = `${year}-${mm}`;

  const todayOpenUtcMs =
    Date.UTC(year, month - 1, day, SPIN_OPEN_HOUR_DHAKA, 0, 0, 0) - DHAKA_UTC_OFFSET_MS;
  const tomorrowOpenUtcMs =
    Date.UTC(year, month - 1, day + 1, SPIN_OPEN_HOUR_DHAKA, 0, 0, 0) - DHAKA_UTC_OFFSET_MS;

  const isOpenWindow = hour >= SPIN_OPEN_HOUR_DHAKA;
  const nextSessionOpenUtcMs = isOpenWindow ? tomorrowOpenUtcMs : todayOpenUtcMs;

  return {
    sessionDate,
    monthKey,
    year,
    month,
    day,
    hour,
    minute,
    second,
    jsDayOfWeek,
    isoDayOfWeek,
    dayType,
    isOpenWindow,
    todayOpenUtcMs,
    nextSessionOpenUtcMs,
    msUntilTodayOpen: Math.max(0, todayOpenUtcMs - nowMs),
    msUntilNextSessionOpen: Math.max(0, nextSessionOpenUtcMs - nowMs),
    formattedDhakaDateTime: `${sessionDate} ${hh}:${min}:${sec} BST`,
    bengaliDateLabel: `${BN_WEEKDAYS[jsDayOfWeek]}, ${toBengaliDigits(day)} ${BN_MONTHS[month - 1]} ${toBengaliDigits(year)}`,
    bengaliDayTypeLabel: getBengaliDayTypeLabel(dayType),
  };
}

export function formatCountdownParts(ms: number): {
  hours: string;
  minutes: string;
  seconds: string;
  bnText: string;
} {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  const hours = String(h).padStart(2, '0');
  const minutes = String(m).padStart(2, '0');
  const seconds = String(s).padStart(2, '0');
  return {
    hours,
    minutes,
    seconds,
    bnText: `${toBengaliDigits(hours)} ঘঃ ${toBengaliDigits(minutes)} মিঃ ${toBengaliDigits(seconds)} সেঃ`,
  };
}

export function getSpinPrizeLabelBn(amount: SpinPrizeAmount): string {
  if (amount === 0) return 'Thanks';
  return `${toBengaliDigits(amount)} টাকা`;
}

export function computePoolStats(pool: SpinPoolCounts): {
  totalSlots: number;
  cashSlots: number;
  totalBudgetBdt: number;
} {
  const totalSlots =
    Number(pool.p0 || 0) +
    Number(pool.p5 || 0) +
    Number(pool.p10 || 0) +
    Number(pool.p20 || 0) +
    Number(pool.p50 || 0) +
    Number(pool.p100 || 0);
  const cashSlots =
    Number(pool.p5 || 0) +
    Number(pool.p10 || 0) +
    Number(pool.p20 || 0) +
    Number(pool.p50 || 0) +
    Number(pool.p100 || 0);
  const totalBudgetBdt =
    Number(pool.p5 || 0) * 5 +
    Number(pool.p10 || 0) * 10 +
    Number(pool.p20 || 0) * 20 +
    Number(pool.p50 || 0) * 50 +
    Number(pool.p100 || 0) * 100;
  return { totalSlots, cashSlots, totalBudgetBdt };
}

export function normalizeSpinPool(
  raw: Partial<SpinPoolCounts> | undefined | null,
  fallback: SpinPoolCounts
): SpinPoolCounts {
  if (!raw || typeof raw !== 'object') return { ...fallback };
  const candidate: SpinPoolCounts = {
    p0: Number.isInteger(Number(raw.p0)) && Number(raw.p0) >= 0 ? Number(raw.p0) : fallback.p0,
    p5: Number.isInteger(Number(raw.p5)) && Number(raw.p5) >= 0 ? Number(raw.p5) : fallback.p5,
    p10: Number.isInteger(Number(raw.p10)) && Number(raw.p10) >= 0 ? Number(raw.p10) : fallback.p10,
    p20: Number.isInteger(Number(raw.p20)) && Number(raw.p20) >= 0 ? Number(raw.p20) : fallback.p20,
    p50: Number.isInteger(Number(raw.p50)) && Number(raw.p50) >= 0 ? Number(raw.p50) : fallback.p50,
    p100: Number.isInteger(Number(raw.p100)) && Number(raw.p100) >= 0 ? Number(raw.p100) : fallback.p100,
  };
  const stats = computePoolStats(candidate);
  if (
    stats.totalSlots < 1 ||
    stats.totalSlots > SPIN_MAX_DAILY_PARTICIPANTS ||
    stats.totalBudgetBdt > SPIN_MAX_DAILY_BUDGET_BDT
  ) {
    return { ...fallback };
  }
  return candidate;
}

export function validateStrictSpinPool(
  raw: Partial<SpinPoolCounts> | undefined | null,
  label: string
): SpinPoolCounts {
  if (!raw || typeof raw !== 'object') {
    throw new Error(`${label} prize configuration is required.`);
  }
  const keys: (keyof SpinPoolCounts)[] = ['p0', 'p5', 'p10', 'p20', 'p50', 'p100'];
  const parsed: SpinPoolCounts = { p0: 0, p5: 0, p10: 0, p20: 0, p50: 0, p100: 0 };
  for (const k of keys) {
    const val = Number(raw[k] ?? 0);
    if (!Number.isFinite(val) || !Number.isInteger(val) || val < 0 || val > SPIN_MAX_DAILY_PARTICIPANTS) {
      throw new Error(`${label}: invalid slot count for ${k}.`);
    }
    parsed[k] = val;
  }
  const stats = computePoolStats(parsed);
  if (stats.totalSlots < 1 || stats.totalSlots > SPIN_MAX_DAILY_PARTICIPANTS) {
    throw new Error(
      `${label}: total participants must be between 1 and ${SPIN_MAX_DAILY_PARTICIPANTS} (currently ${stats.totalSlots}).`
    );
  }
  if (stats.totalBudgetBdt > SPIN_MAX_DAILY_BUDGET_BDT) {
    throw new Error(
      `${label}: total daily prize payout cannot exceed ৳${SPIN_MAX_DAILY_BUDGET_BDT} (currently ৳${stats.totalBudgetBdt}).`
    );
  }
  return parsed;
}

export function createDefaultSpinConfig(): SpinConfig {
  return {
    configId: 'global',
    isEnabled: true,
    openHourDhaka: SPIN_OPEN_HOUR_DHAKA,
    maxDailyParticipants: SPIN_MAX_DAILY_PARTICIPANTS,
    maxDailyBudgetBdt: SPIN_MAX_DAILY_BUDGET_BDT,
    normalPool: { ...DEFAULT_NORMAL_POOL },
    mondayPool: { ...DEFAULT_MONDAY_POOL },
    fridayPool: { ...DEFAULT_FRIDAY_POOL },
    updatedBy: '',
    createdAt: null,
    updatedAt: null,
  };
}

export function getInitialPoolForDayType(
  dayType: SpinDayType,
  config?: Partial<SpinConfig> | null
): SpinPoolCounts {
  if (dayType === 'monday') {
    return normalizeSpinPool(config?.mondayPool, DEFAULT_MONDAY_POOL);
  }
  if (dayType === 'friday') {
    return normalizeSpinPool(config?.fridayPool, DEFAULT_FRIDAY_POOL);
  }
  return normalizeSpinPool(config?.normalPool, DEFAULT_NORMAL_POOL);
}

export interface EligibleDayPrizeRow {
  amount: SpinPrizeAmount;
  labelBn: string;
  configuredCount: number;
  remainingCount: number;
  totalPayoutBdt: number;
  isCash: boolean;
}

export function getEligiblePrizeBreakdown(
  dayType: SpinDayType,
  config?: Partial<SpinConfig> | null,
  remainingPool?: Partial<SpinPoolCounts> | null
): EligibleDayPrizeRow[] {
  const configured = getInitialPoolForDayType(dayType, config);
  const rem = remainingPool ? { ...configured, ...remainingPool } : configured;
  const rows: { key: keyof SpinPoolCounts; amount: SpinPrizeAmount }[] = [
    { key: 'p100', amount: 100 },
    { key: 'p50', amount: 50 },
    { key: 'p20', amount: 20 },
    { key: 'p10', amount: 10 },
    { key: 'p5', amount: 5 },
    { key: 'p0', amount: 0 },
  ];

  return rows
    .filter((r) => configured[r.key] > 0)
    .map((r) => ({
      amount: r.amount,
      labelBn: getSpinPrizeLabelBn(r.amount),
      configuredCount: configured[r.key],
      remainingCount: Math.max(0, Number(rem[r.key] ?? 0)),
      totalPayoutBdt: configured[r.key] * r.amount,
      isCash: r.amount > 0,
    }));
}

export function isPrizeEligibleForPool(amount: SpinPrizeAmount, pool: SpinPoolCounts): boolean {
  if (amount === 0) return pool.p0 > 0;
  if (amount === 5) return pool.p5 > 0;
  if (amount === 10) return pool.p10 > 0;
  if (amount === 20) return pool.p20 > 0;
  if (amount === 50) return pool.p50 > 0;
  if (amount === 100) return pool.p100 > 0;
  return false;
}

function defaultCryptoRandomInt(maxExclusive: number): number {
  if (maxExclusive <= 1) return 0;
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    // Unbiased rejection sampling over 32-bit unsigned integers
    const maxUint32 = 0xffffffff;
    const limit = maxUint32 - ((maxUint32 + 1) % maxExclusive);
    const buf = new Uint32Array(1);
    while (true) {
      cryptoObj.getRandomValues(buf);
      if (buf[0] <= limit) {
        return buf[0] % maxExclusive;
      }
    }
  }
  return Math.floor(Math.random() * maxExclusive);
}

export function selectRandomPrizeFromPool(
  pool: SpinPoolCounts,
  randomIntFn: (maxExclusive: number) => number = defaultCryptoRandomInt
): { prizeAmount: SpinPrizeAmount; nextPool: SpinPoolCounts } {
  const expanded: SpinPrizeAmount[] = [];
  const entries: [keyof SpinPoolCounts, SpinPrizeAmount][] = [
    ['p0', 0],
    ['p5', 5],
    ['p10', 10],
    ['p20', 20],
    ['p50', 50],
    ['p100', 100],
  ];

  for (const [key, amount] of entries) {
    const count = Math.max(0, Math.floor(Number(pool[key] || 0)));
    for (let i = 0; i < count; i++) {
      expanded.push(amount);
    }
  }

  if (expanded.length === 0) {
    throw new Error(SPIN_MESSAGES_BN.slotsFull);
  }

  const chosenIndex = Math.min(
    expanded.length - 1,
    Math.max(0, Math.floor(randomIntFn(expanded.length)))
  );
  const prizeAmount = expanded[chosenIndex];
  const nextPool: SpinPoolCounts = { ...pool };

  if (prizeAmount === 0) nextPool.p0 -= 1;
  else if (prizeAmount === 5) nextPool.p5 -= 1;
  else if (prizeAmount === 10) nextPool.p10 -= 1;
  else if (prizeAmount === 20) nextPool.p20 -= 1;
  else if (prizeAmount === 50) nextPool.p50 -= 1;
  else if (prizeAmount === 100) nextPool.p100 -= 1;

  return { prizeAmount, nextPool };
}

export function buildSpinRecordId(sessionDate: string, userId: string): string {
  return `spin_${sessionDate}_${userId}`;
}

export function buildSpinTxId(sessionDate: string, userId: string): string {
  return `tx_spin_${sessionDate}_${userId}`;
}

/**
 * Computes the exact clockwise CSS rotation angle so the top 12-o'clock pointer
 * lands inside the segment matching `prizeAmount` regardless of visual slice arrangement.
 */
export function computeWheelTargetRotation(
  currentRotationDeg: number,
  prizeAmount: SpinPrizeAmount,
  jitterFactor = 0.5,
  extraSpins = 6
): number {
  const slice = SPIN_WHEEL_SLICES.find((s) => s.amount === prizeAmount) ?? SPIN_WHEEL_SLICES[0];
  const sliceSweep = 360 / SPIN_WHEEL_SLICES.length; // 60 deg
  const safeJitter = Math.min(0.82, Math.max(0.18, jitterFactor));
  // Slice i occupies [i * 60, (i + 1) * 60] deg clockwise from top (0 deg).
  // After rotating wheel clockwise by R deg, pointer at top (0 deg) hits wheel angle (-R mod 360).
  const targetWheelAngle = slice.index * sliceSweep + safeJitter * sliceSweep;
  const desiredMod = (360 - (targetWheelAngle % 360)) % 360;
  const currentMod = ((currentRotationDeg % 360) + 360) % 360;
  const deltaMod = (desiredMod - currentMod + 360) % 360;
  return currentRotationDeg + extraSpins * 360 + deltaMod;
}

export function getWheelSliceAtRotation(rotationDeg: number): SpinWheelSlice {
  const normalizedMod = ((rotationDeg % 360) + 360) % 360;
  const wheelAngleUnderPointer = (360 - normalizedMod) % 360;
  const sliceSweep = 360 / SPIN_WHEEL_SLICES.length;
  const idx = Math.floor(wheelAngleUnderPointer / sliceSweep) % SPIN_WHEEL_SLICES.length;
  return SPIN_WHEEL_SLICES[idx];
}

export interface SpinPeriodAggregate {
  participants: number;
  winners: number;
  totalPayoutBdt: number;
  p5Count: number;
  p10Count: number;
  p20Count: number;
  p50Count: number;
  p100Count: number;
  thanksCount: number;
}

function emptyAggregate(): SpinPeriodAggregate {
  return {
    participants: 0,
    winners: 0,
    totalPayoutBdt: 0,
    p5Count: 0,
    p10Count: 0,
    p20Count: 0,
    p50Count: 0,
    p100Count: 0,
    thanksCount: 0,
  };
}

function addRecordToAggregate(agg: SpinPeriodAggregate, rec: SpinRecord): void {
  agg.participants += 1;
  const amt = Number(rec.prizeAmount || 0);
  if (amt > 0) {
    agg.winners += 1;
    agg.totalPayoutBdt += amt;
  } else {
    agg.thanksCount += 1;
  }
  if (amt === 5) agg.p5Count += 1;
  else if (amt === 10) agg.p10Count += 1;
  else if (amt === 20) agg.p20Count += 1;
  else if (amt === 50) agg.p50Count += 1;
  else if (amt === 100) agg.p100Count += 1;
}

export function aggregateSpinReports(
  records: SpinRecord[],
  nowMs = Date.now()
): {
  today: SpinPeriodAggregate;
  weekly: SpinPeriodAggregate;
  monthly: SpinPeriodAggregate;
  allTime: SpinPeriodAggregate;
  todayDate: string;
  monthKey: string;
  weekStartDate: string;
} {
  const todayParts = getDhakaSpinDateParts(nowMs);
  const weekStartParts = getDhakaSpinDateParts(nowMs - 6 * 24 * 60 * 60 * 1000);
  const todayDate = todayParts.sessionDate;
  const monthKey = todayParts.monthKey;
  const weekStartDate = weekStartParts.sessionDate;

  const today = emptyAggregate();
  const weekly = emptyAggregate();
  const monthly = emptyAggregate();
  const allTime = emptyAggregate();

  for (const rec of records) {
    addRecordToAggregate(allTime, rec);
    if (rec.sessionDate === todayDate) {
      addRecordToAggregate(today, rec);
    }
    if (rec.sessionDate >= weekStartDate && rec.sessionDate <= todayDate) {
      addRecordToAggregate(weekly, rec);
    }
    if (rec.sessionDate.startsWith(`${monthKey}-`)) {
      addRecordToAggregate(monthly, rec);
    }
  }

  return {
    today,
    weekly,
    monthly,
    allTime,
    todayDate,
    monthKey,
    weekStartDate,
  };
}

function csvEscape(val: unknown): string {
  const str = String(val ?? '');
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function buildSpinCsvReport(records: SpinRecord[]): string {
  const header = [
    'Session Date (BST)',
    'Day Type',
    'Slot #',
    'Member ID',
    'Member Name',
    'Prize (BDT)',
    'Prize Label',
    'Winner',
    'Wallet Credited',
    'Transaction ID',
    'Spun At (BST)',
  ];

  const rows = records.map((r) => [
    r.sessionDate,
    r.dayType,
    r.slotNumber,
    r.memberId,
    r.memberName,
    r.prizeAmount,
    r.prizeLabel,
    r.isWinner ? 'YES' : 'NO',
    r.walletCredited ? 'Credited' : 'Not Applicable',
    r.transactionId || '-',
    r.spunAtDhaka,
  ]);

  return `\uFEFF${[header, ...rows].map((row) => row.map(csvEscape).join(',')).join('\n')}`;
}
