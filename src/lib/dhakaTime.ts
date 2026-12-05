import type { WalletTransaction } from '../types';

export const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;
export const WITHDRAWAL_ALLOWED_START_DAY = 1;
export const WITHDRAWAL_ALLOWED_END_DAY = 3;

const ENGLISH_MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

const BENGALI_MONTH_NAMES = [
  'জানুয়ারি',
  'ফেব্রুয়ারি',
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
] as const;

const BENGALI_DIGITS = ['০', '১', '২', '৩', '৪', '৫', '৬', '৭', '৮', '৯'] as const;

export function toBengaliDigits(value: number | string): string {
  return String(value).replace(/\d/g, (digit) => BENGALI_DIGITS[Number(digit)] ?? digit);
}

export function extractTimestampMs(ts: unknown): number {
  if (!ts) return 0;
  if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
  if (typeof ts === 'string') {
    const parsed = Date.parse(ts);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  if (typeof ts === 'object') {
    const candidate = ts as {
      toMillis?: () => number;
      seconds?: number;
      _seconds?: number;
      nanoseconds?: number;
      _nanoseconds?: number;
    };
    if (typeof candidate.toMillis === 'function') {
      try {
        const ms = candidate.toMillis();
        return Number.isFinite(ms) ? ms : 0;
      } catch {
        return 0;
      }
    }
    const seconds =
      typeof candidate.seconds === 'number'
        ? candidate.seconds
        : typeof candidate._seconds === 'number'
          ? candidate._seconds
          : null;
    if (seconds !== null && Number.isFinite(seconds)) {
      const nanos =
        typeof candidate.nanoseconds === 'number'
          ? candidate.nanoseconds
          : typeof candidate._nanoseconds === 'number'
            ? candidate._nanoseconds
            : 0;
      return Math.floor(seconds * 1000 + nanos / 1_000_000);
    }
  }
  return 0;
}

export interface UnreversedRewardSummary {
  rewards: WalletTransaction[];
  officialRewards: WalletTransaction[];
  customRewards: WalletTransaction[];
  allRewards: WalletTransaction[];
  completedTaskIds: Set<string>;
  completedTaskCodes: Set<string>;
}

export function getUnreversedRewardTransactions(
  transactions: WalletTransaction[]
): UnreversedRewardSummary {
  const reversedTxIds = new Set<string>();
  const reversedReferenceIds = new Set<string>();

  for (const tx of transactions) {
    if (tx.type !== 'earning_reversal') continue;
    if (typeof tx.referenceId === 'string' && tx.referenceId.trim()) {
      const ref = tx.referenceId.trim();
      reversedTxIds.add(ref);
      reversedReferenceIds.add(ref);
    }
    if (typeof tx.submissionId === 'string' && tx.submissionId.trim()) {
      reversedReferenceIds.add(tx.submissionId.trim());
    }
    if (typeof tx.transactionId === 'string' && tx.transactionId.startsWith('tx_rev_')) {
      reversedTxIds.add(tx.transactionId.slice('tx_rev_'.length));
    }
  }

  const rewards = transactions.filter((tx) => {
    if (tx.direction !== 'credit') return false;
    if (tx.type !== 'task_reward' && tx.type !== 'custom_task_reward') return false;
    if (tx.transactionId && reversedTxIds.has(tx.transactionId)) return false;
    if (tx.submissionId && reversedReferenceIds.has(tx.submissionId)) return false;
    if (tx.referenceId && reversedReferenceIds.has(tx.referenceId)) return false;
    return true;
  });

  const officialRewards = rewards.filter((tx) => tx.type === 'task_reward');
  const customRewards = rewards.filter((tx) => tx.type === 'custom_task_reward');

  const completedTaskIds = new Set<string>();
  const completedTaskCodes = new Set<string>();
  for (const tx of officialRewards) {
    if (typeof tx.taskId === 'string' && tx.taskId.trim()) {
      completedTaskIds.add(tx.taskId.trim());
    }
    if (typeof tx.taskCode === 'string' && tx.taskCode.trim()) {
      completedTaskCodes.add(tx.taskCode.trim());
    } else if (typeof tx.description === 'string') {
      const match = tx.description.match(/TSK-\d{4,6}/);
      if (match?.[0]) completedTaskCodes.add(match[0]);
    }
  }

  return {
    rewards,
    officialRewards,
    customRewards,
    allRewards: rewards,
    completedTaskIds,
    completedTaskCodes,
  };
}

export interface DhakaCalendarParts {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  hour: number; // 0-23
  minute: number; // 0-59
  monthKey: string; // YYYY-MM
  dateStr: string; // YYYY-MM-DD
}

export function getDhakaCalendarParts(nowMs = Date.now()): DhakaCalendarParts {
  const shifted = new Date(nowMs + DHAKA_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  const hour = shifted.getUTCHours();
  const minute = shifted.getUTCMinutes();
  const mm = String(month).padStart(2, '0');
  const dd = String(day).padStart(2, '0');

  return {
    year,
    month,
    day,
    hour,
    minute,
    monthKey: `${year}-${mm}`,
    dateStr: `${year}-${mm}-${dd}`,
  };
}

export interface DhakaWithdrawalWindowState {
  isOpen: boolean;
  dhakaDay: number;
  dhakaMonth: number;
  dhakaYear: number;
  monthKey: string;
  currentDateLabel: string;
  currentDateBn: string;
  nextWindowLabel: string;
  nextWindowBn: string;
  openMessageBn: string;
  closedMessageBn: string;
}

export function getDhakaWithdrawalWindowState(nowMs = Date.now()): DhakaWithdrawalWindowState {
  const parts = getDhakaCalendarParts(nowMs);
  const isOpen =
    parts.day >= WITHDRAWAL_ALLOWED_START_DAY && parts.day <= WITHDRAWAL_ALLOWED_END_DAY;

  const currentMonthEn = ENGLISH_MONTH_NAMES[parts.month - 1] ?? String(parts.month);
  const currentMonthBn = BENGALI_MONTH_NAMES[parts.month - 1] ?? String(parts.month);

  const nextMonth = parts.month === 12 ? 1 : parts.month + 1;
  const nextYear = parts.month === 12 ? parts.year + 1 : parts.year;
  const nextMonthEn = ENGLISH_MONTH_NAMES[nextMonth - 1] ?? String(nextMonth);
  const nextMonthBn = BENGALI_MONTH_NAMES[nextMonth - 1] ?? String(nextMonth);

  const currentDateLabel = `${currentMonthEn} ${parts.day}, ${parts.year}`;
  const currentDateBn = `${toBengaliDigits(parts.day)} ${currentMonthBn} ${toBengaliDigits(parts.year)}`;
  const nextWindowLabel = isOpen
    ? `${currentMonthEn} 1–3, ${parts.year}`
    : `${nextMonthEn} 1–3, ${nextYear}`;
  const nextWindowBn = isOpen
    ? `${currentMonthBn} ১–৩, ${toBengaliDigits(parts.year)}`
    : `${nextMonthBn} ১–৩, ${toBengaliDigits(nextYear)}`;

  return {
    isOpen,
    dhakaDay: parts.day,
    dhakaMonth: parts.month,
    dhakaYear: parts.year,
    monthKey: parts.monthKey,
    currentDateLabel,
    currentDateBn,
    nextWindowLabel,
    nextWindowBn,
    openMessageBn: `উইথড্র আবেদন চালু আছে (${currentDateBn})। প্রতি মাসের ১–৩ তারিখের মধ্যে আবেদন করা যাবে।`,
    closedMessageBn: `প্রতি মাসের শুধুমাত্র ১ থেকে ৩ তারিখে Withdraw আবেদন করা যায়। আজ ${currentDateBn} হওয়ায় Withdraw বন্ধ আছে — পরবর্তী সময়: ${nextWindowBn}।`,
  };
}
