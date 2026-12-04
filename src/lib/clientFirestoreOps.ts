import {
  collection,
  doc,
  getDoc,
  getDocs,
  query,
  runTransaction,
  serverTimestamp,
  where,
  writeBatch,
} from 'firebase/firestore';
import {
  auth,
  BOOTSTRAPPED_ADMIN_EMAIL,
  db,
  FIREBASE_API_KEY,
  handleFirestoreError,
  OperationType,
} from './firebase';
import {
  FIXED_WITHDRAWAL_FEE,
  MIN_WITHDRAWAL_GROSS,
  type LeaderboardRankRewardConfig,
  type UserProfile,
  type WalletTransaction,
} from '../types';
import {
  BEST10_AUTO_SETTLE_START_MONTH,
  buildLeaderboardRewardTxId,
  buildMonthlyEntryId,
  buildWinnerDocId,
  computeMonthlyLeaderboardFromTransactions,
  createEmptyRewardConfigs,
  extractTimestampMs,
  getDefaultBest10RewardAmount,
  getDhakaMonthBounds,
  getDhakaMonthKey,
  getEffectiveBest10RankReward,
  getEndedDhakaMonthKeysToSettle,
  getPreviousDhakaMonthKey,
  getUnreversedRewardTransactions,
  isValidMonthKey,
  normalizeRewardConfigs,
  sanitizeFirestoreId,
  sanitizeMemberCode,
} from './leaderboard';
import type { SpinPoolCounts } from '../types';
import {
  SPIN_MAX_DAILY_BUDGET_BDT,
  SPIN_MAX_DAILY_PARTICIPANTS,
  SPIN_MESSAGES_BN,
  SPIN_OPEN_HOUR_DHAKA,
  buildSpinRecordId,
  buildSpinTxId,
  computePoolStats,
  getDhakaSpinDateParts,
  getInitialPoolForDayType,
  getSpinPrizeLabelBn,
  normalizeSpinPool,
  selectRandomPrizeFromPool,
  validateStrictSpinPool,
} from './spin';

type BatchOp = (batch: ReturnType<typeof writeBatch>) => void;

async function commitBatchOpsInChunks(ops: BatchOp[]): Promise<void> {
  const CHUNK_SIZE = 400;
  for (let i = 0; i < ops.length; i += CHUNK_SIZE) {
    const slice = ops.slice(i, i + CHUNK_SIZE);
    const batch = writeBatch(db);
    for (const op of slice) {
      op(batch);
    }
    await batch.commit();
  }
}

const BD_PHONE_REGEX = /^(\+88)?01[3-9][0-9]{8}$/;
const VALID_ID_REGEX = /^[a-zA-Z0-9_\-]+$/;

function randomNumericCode(prefix: string, digits: number): string {
  const min = 10 ** (digits - 1);
  const max = 10 ** digits - 1;
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  const num = min + (arr[0] % (max - min + 1));
  return `${prefix}-${num}`;
}

function randomDocId(prefix: string): string {
  const bytes = new Uint8Array(5);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `${prefix}_${Date.now().toString(36)}_${hex}`;
}

function preservedOrServerTimestamp(val: unknown): unknown {
  if (
    val &&
    typeof val === 'object' &&
    typeof (val as { toMillis?: unknown }).toMillis === 'function' &&
    typeof (val as { seconds?: unknown }).seconds === 'number'
  ) {
    return val;
  }
  return serverTimestamp();
}

function buildNormalizedMonthlyEarningPayload(
  params: {
    entryId: string;
    monthKey: string;
    userId: string;
    displayName: string;
    photoAssetId: unknown;
    isEligibleMember: boolean;
    eligibleEarnings: number;
    approvedTaskCount: number;
    reachedAtMs: number;
    lastTransactionId: unknown;
    lastSubmissionId: unknown;
  },
  existing?: Record<string, unknown>
) {
  const safeDisplayName =
    (typeof params.displayName === 'string' ? params.displayName.trim() : '').slice(0, 300) ||
    'Member';
  const safeEarnings = Number.isFinite(params.eligibleEarnings)
    ? Math.min(100000000, Math.max(0, Math.round(params.eligibleEarnings * 100) / 100))
    : 0;
  const safeTaskCount = Number.isFinite(params.approvedTaskCount)
    ? Math.min(1000000, Math.max(0, Math.floor(params.approvedTaskCount)))
    : 0;
  const safeReachedMs = Number.isFinite(params.reachedAtMs)
    ? Math.max(0, Math.floor(params.reachedAtMs))
    : 0;

  return {
    entryId: params.entryId,
    monthKey: params.monthKey,
    userId: params.userId,
    displayName: safeDisplayName,
    photoAssetId: sanitizeFirestoreId(params.photoAssetId, ''),
    isEligibleMember: Boolean(params.isEligibleMember),
    eligibleEarnings: safeEarnings,
    approvedTaskCount: safeTaskCount,
    reachedAtMs: safeReachedMs,
    lastTransactionId: sanitizeFirestoreId(params.lastTransactionId, 'admin_sync'),
    lastSubmissionId: sanitizeFirestoreId(params.lastSubmissionId, ''),
    createdAt: existing ? preservedOrServerTimestamp(existing.createdAt) : serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
}

function buildNormalizedPeriodPayload(
  monthKey: string,
  overrides: {
    status?: 'open' | 'finalized';
    rewardsPublished?: boolean;
    announcementDate?: string;
    rewardNote?: string;
    rewards?: LeaderboardRankRewardConfig[];
    finalizedAt?: string;
    finalizedBy?: string;
    winnerCount?: number;
    lastSyncedAt?: string;
  },
  existing?: Record<string, unknown>
) {
  const status =
    overrides.status ?? (existing?.status === 'finalized' ? 'finalized' : 'open');
  const rewardsPublished =
    overrides.rewardsPublished ?? Boolean(existing?.rewardsPublished);
  const rawAnnouncement =
    overrides.announcementDate ??
    (typeof existing?.announcementDate === 'string' ? existing.announcementDate : '');
  const rawRewardNote =
    overrides.rewardNote ??
    (typeof existing?.rewardNote === 'string' ? existing.rewardNote : '');
  const rewards = normalizeRewardConfigs(overrides.rewards ?? existing?.rewards);
  const rawFinalizedAt =
    overrides.finalizedAt ??
    (typeof existing?.finalizedAt === 'string' ? existing.finalizedAt : '');
  const rawFinalizedBy =
    overrides.finalizedBy ??
    (typeof existing?.finalizedBy === 'string' ? existing.finalizedBy : '');
  const rawWinnerCount = Number(overrides.winnerCount ?? existing?.winnerCount ?? 0);
  const winnerCount = Number.isFinite(rawWinnerCount)
    ? Math.min(10, Math.max(0, Math.floor(rawWinnerCount)))
    : 0;
  const rawLastSyncedAt =
    overrides.lastSyncedAt ??
    (typeof existing?.lastSyncedAt === 'string' ? existing.lastSyncedAt : new Date().toISOString());

  return {
    monthKey,
    status,
    rewardsPublished,
    announcementDate: rawAnnouncement.trim().slice(0, 40),
    rewardNote: rawRewardNote.trim().slice(0, 1000),
    rewards,
    finalizedAt: rawFinalizedAt.trim().slice(0, 40),
    finalizedBy: sanitizeFirestoreId(rawFinalizedBy, ''),
    winnerCount,
    lastSyncedAt: rawLastSyncedAt.trim().slice(0, 40),
    createdAt: existing ? preservedOrServerTimestamp(existing.createdAt) : serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
}

function buildNormalizedWinnerPayload(
  params: {
    winnerId: string;
    monthKey: string;
    rank: number;
    userId: string;
    displayName: string;
    photoAssetId: unknown;
    eligibleEarnings: number;
    approvedTaskCount: number;
    reachedAtMs: number;
    prizeTitle: string;
    prizeDescription: string;
    monetaryValue: number;
    rewardStatus: unknown;
    deliveredAt: unknown;
  },
  existing?: Record<string, unknown>
) {
  const validStatus =
    params.rewardStatus === 'pending' ||
    params.rewardStatus === 'approved' ||
    params.rewardStatus === 'awarded' ||
    params.rewardStatus === 'cancelled'
      ? params.rewardStatus
      : 'pending';
  const rawMonetary = Number(params.monetaryValue || 0);

  return {
    winnerId: params.winnerId,
    monthKey: params.monthKey,
    rank: Math.min(10, Math.max(1, Math.floor(params.rank))),
    userId: params.userId,
    displayName:
      (typeof params.displayName === 'string' ? params.displayName.trim() : '').slice(0, 300) ||
      'Member',
    photoAssetId: sanitizeFirestoreId(params.photoAssetId, ''),
    eligibleEarnings: Math.min(
      100000000,
      Math.max(0.01, Math.round(Number(params.eligibleEarnings || 0) * 100) / 100)
    ),
    approvedTaskCount: Math.min(
      1000000,
      Math.max(1, Math.floor(Number(params.approvedTaskCount || 1)))
    ),
    reachedAtMs: Math.max(0, Math.floor(Number(params.reachedAtMs || 0))),
    prizeTitle: (params.prizeTitle || '').trim().slice(0, 160),
    prizeDescription: (params.prizeDescription || '').trim().slice(0, 500),
    monetaryValue:
      Number.isFinite(rawMonetary) && rawMonetary >= 0
        ? Math.min(10000000, Math.round(rawMonetary))
        : 0,
    rewardStatus: validStatus,
    deliveredAt:
      typeof params.deliveredAt === 'string' ? params.deliveredAt.trim().slice(0, 40) : '',
    createdAt: existing ? preservedOrServerTimestamp(existing.createdAt) : serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
}

function buildNormalizedAdminNotePayload(
  params: {
    winnerId: string;
    monthKey: string;
    rank: number;
    userId: string;
    memberId: unknown;
    adminNote: unknown;
    updatedBy: string;
  },
  existing?: Record<string, unknown>
) {
  return {
    winnerId: params.winnerId,
    monthKey: params.monthKey,
    rank: Math.min(10, Math.max(1, Math.floor(params.rank))),
    userId: params.userId,
    memberId: sanitizeMemberCode(params.memberId),
    adminNote: typeof params.adminNote === 'string' ? params.adminNote.trim().slice(0, 1000) : '',
    updatedBy: params.updatedBy,
    createdAt: existing ? preservedOrServerTimestamp(existing.createdAt) : serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
}

function wrapPermError(err: unknown, op: OperationType, path: string): never {
  if (err instanceof Error && err.message.includes('Missing or insufficient permissions')) {
    handleFirestoreError(err, op, path);
  }
  throw err;
}

export async function executeClientFirestoreFallback<T = Record<string, unknown>>(
  path: string,
  method: string,
  body: Record<string, unknown> = {}
): Promise<T> {
  const currentUser = auth.currentUser;
  if (!currentUser) {
    throw new Error('Please sign in to continue.');
  }

  const uid = currentUser.uid;
  const rawEmail = (
    currentUser.email ||
    currentUser.providerData?.find((p) => p?.email)?.email ||
    ''
  )
    .trim()
    .toLowerCase();
  const email = rawEmail;
  const isInitialAdmin = Boolean(currentUser.emailVerified) && email === BOOTSTRAPPED_ADMIN_EMAIL;

  // 1. POST /api/auth/register
  if (method === 'POST' && path === '/api/auth/register') {
    const fullName = typeof body.fullName === 'string' ? body.fullName.trim().slice(0, 100) : '';
    const phone = typeof body.phone === 'string' ? body.phone.trim() : '';
    const authProvider = body.authProvider === 'google.com' ? 'google.com' : 'password';

    if (fullName.length < 2) {
      throw new Error('Full name must be between 2 and 100 characters.');
    }
    if (phone.length > 25 || (phone && !BD_PHONE_REGEX.test(phone))) {
      throw new Error('Enter a valid Bangladeshi phone number (e.g., 01712345678).');
    }

    try {
      const userRef = doc(db, 'users', uid);
      const walletRef = doc(db, 'wallets', uid);
      const [userSnap, walletSnap] = await Promise.all([getDoc(userRef), getDoc(walletRef)]);

      if (userSnap.exists()) {
        const existingData = userSnap.data();
        if (isInitialAdmin && existingData.role !== 'admin') {
          const batch = writeBatch(db);
          batch.set(doc(db, 'admins', uid), {
            uid,
            email,
            createdAt: serverTimestamp(),
          });
          batch.update(userRef, {
            role: 'admin',
            status: 'approved',
            updatedAt: serverTimestamp(),
          });
          await batch.commit();
          return {
            ok: true,
            status: 'approved',
            role: 'admin',
            memberId: existingData.memberId,
            alreadyExisted: true,
          } as unknown as T;
        }
        return {
          ok: true,
          status: existingData.status,
          role: existingData.role,
          memberId: existingData.memberId,
          alreadyExisted: true,
        } as unknown as T;
      }

      const memberId = randomNumericCode('MTS', 6);
      const role = isInitialAdmin ? 'admin' : 'member';
      const status = isInitialAdmin ? 'approved' : 'pending';
      const batch = writeBatch(db);

      if (isInitialAdmin) {
        batch.set(doc(db, 'admins', uid), {
          uid,
          email,
          createdAt: serverTimestamp(),
        });
      }

      batch.set(userRef, {
        uid,
        memberId,
        fullName,
        email,
        phone,
        authProvider,
        photoAssetId: '',
        role,
        status,
        rejectionReason: '',
        completedTasksCount: 0,
        pendingSubmissionsCount: 0,
        totalEarnings: 0,
        lastPasswordChangedAt: '',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      if (!walletSnap.exists()) {
        batch.set(walletRef, {
          userId: uid,
          memberId,
          availableBalance: 0,
          totalEarnings: 0,
          totalWithdrawals: 0,
          totalWithdrawalFees: 0,
          reservedWithdrawals: 0,
          lastWithdrawalId: '',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }

      await batch.commit();
      return { ok: true, status, role, memberId, alreadyExisted: false } as unknown as T;
    } catch (err) {
      wrapPermError(err, OperationType.WRITE, `users/${uid}`);
    }
  }

  // 2. POST /api/media/upload
  if (method === 'POST' && path === '/api/media/upload') {
    const purpose = body.purpose;
    const mimeType = body.mimeType;
    const dataUrl = typeof body.dataUrl === 'string' ? body.dataUrl : '';

    if (purpose !== 'avatar' && purpose !== 'proof') {
      throw new Error('Invalid upload purpose.');
    }
    if (mimeType !== 'image/webp' && mimeType !== 'image/jpeg' && mimeType !== 'image/png') {
      throw new Error('Unsupported image format. Use JPEG, PNG, or WebP.');
    }
    if (!dataUrl.startsWith(`data:${mimeType};base64,`) || dataUrl.length < 20 || dataUrl.length > 250000) {
      throw new Error('Compressed image exceeds the 200 KB security threshold.');
    }

    const base64Part = dataUrl.split(',')[1] || '';
    const sizeBytes = Math.ceil((base64Part.length * 3) / 4);
    const assetId = randomDocId(purpose === 'avatar' ? 'ava' : 'prf');

    try {
      const batch = writeBatch(db);
      batch.set(doc(db, 'mediaAssets', assetId), {
        assetId,
        ownerId: uid,
        purpose,
        mimeType,
        dataUrl,
        sizeBytes,
        createdAt: serverTimestamp(),
      });
      await batch.commit();
      return { ok: true, assetId } as unknown as T;
    } catch (err) {
      wrapPermError(err, OperationType.CREATE, `mediaAssets/${assetId}`);
    }
  }

  // 3. PUT /api/profile
  if (method === 'PUT' && path === '/api/profile') {
    const fullName = typeof body.fullName === 'string' ? body.fullName.trim().slice(0, 100) : '';
    const phone = typeof body.phone === 'string' ? body.phone.trim().slice(0, 25) : '';
    const photoAssetId = typeof body.photoAssetId === 'string' ? body.photoAssetId.trim() : '';

    if (fullName.length < 2) {
      throw new Error('Full name must be at least 2 characters.');
    }
    if (phone && !BD_PHONE_REGEX.test(phone)) {
      throw new Error('Enter a valid Bangladeshi phone number (e.g., 01712345678).');
    }

    try {
      const userRef = doc(db, 'users', uid);
      const currentMonthEntryId = buildMonthlyEntryId(getDhakaMonthKey(), uid);
      const monthlyEntryRef = doc(db, 'monthlyMemberEarnings', currentMonthEntryId);
      const [userSnap, monthlyEntrySnap] = await Promise.all([
        getDoc(userRef),
        getDoc(monthlyEntryRef),
      ]);
      if (!userSnap.exists()) {
        throw new Error('Member profile not found.');
      }
      const prevPhotoId = String(userSnap.data().photoAssetId || '');
      const batch = writeBatch(db);
      batch.update(userRef, {
        fullName,
        phone,
        photoAssetId,
        updatedAt: serverTimestamp(),
      });
      if (monthlyEntrySnap.exists()) {
        batch.update(monthlyEntryRef, {
          displayName: fullName,
          photoAssetId,
          updatedAt: serverTimestamp(),
        });
      }
      if (prevPhotoId && prevPhotoId !== photoAssetId) {
        batch.delete(doc(db, 'mediaAssets', prevPhotoId));
      }
      await batch.commit();
      return { ok: true } as unknown as T;
    } catch (err) {
      wrapPermError(err, OperationType.UPDATE, `users/${uid}`);
    }
  }

  // 4. POST /api/submissions
  if (method === 'POST' && path === '/api/submissions') {
    const taskId = typeof body.taskId === 'string' ? body.taskId.trim() : '';
    const screenshotAssetId = typeof body.screenshotAssetId === 'string' ? body.screenshotAssetId.trim() : '';
    const rawProofLink = typeof body.proofLink === 'string' ? body.proofLink.trim().slice(0, 500) : '';
    const proofLink =
      rawProofLink && !/^https?:\/\//i.test(rawProofLink)
        ? `https://${rawProofLink}`.slice(0, 500)
        : rawProofLink;
    const submissionNote = typeof body.submissionNote === 'string' ? body.submissionNote.trim().slice(0, 500) : '';

    if (!VALID_ID_REGEX.test(taskId) || !VALID_ID_REGEX.test(screenshotAssetId)) {
      throw new Error('Please upload a proof screenshot before submitting.');
    }
    if (proofLink && !/^https?:\/\/[^\s]+\.[^\s]+/i.test(proofLink)) {
      throw new Error('Enter a valid proof link URL (e.g., https://facebook.com/...).');
    }

    try {
      const [userSnap, taskSnap, existingSubsSnap, existingTxsSnap] = await Promise.all([
        getDoc(doc(db, 'users', uid)),
        getDoc(doc(db, 'tasks', taskId)),
        getDocs(query(collection(db, 'submissions'), where('userId', '==', uid))),
        getDocs(query(collection(db, 'transactions'), where('userId', '==', uid))),
      ]);

      if (!userSnap.exists() || userSnap.data().status !== 'approved') {
        throw new Error('Your account must be approved by an Admin before submitting task proof.');
      }
      if (!taskSnap.exists() || taskSnap.data().isActive !== true) {
        throw new Error('This task is no longer active.');
      }
      const taskCreatedMs = extractTimestampMs(taskSnap.data().createdAt);
      if (taskCreatedMs && Date.now() - taskCreatedMs >= 48 * 60 * 60 * 1000) {
        throw new Error(
          'এই কাজটির ৪৮ ঘণ্টার মেয়াদ শেষ হয়ে গেছে এবং এটি ডিজেবল হয়ে গেছে (This task has expired after 48 hours).'
        );
      }

      const profileData = userSnap.data();
      const taskData = taskSnap.data();
      const taskCodeStr = String(taskData.taskCode || '');

      const duplicate = existingSubsSnap.docs.find((d) => {
        const s = d.data();
        return s.taskId === taskId && (s.status === 'pending' || s.status === 'approved');
      });
      if (duplicate) {
        throw new Error(
          duplicate.data().status === 'approved'
            ? 'You have already completed and received the reward for this task.'
            : 'You already have a proof submission pending Admin review for this task.'
        );
      }

      const memberTxs = existingTxsSnap.docs.map(
        (d) => ({ ...d.data(), transactionId: d.id } as WalletTransaction)
      );
      const rewardSummary = getUnreversedRewardTransactions(memberTxs);
      if (
        rewardSummary.completedTaskIds.has(taskId) ||
        (taskCodeStr && rewardSummary.completedTaskCodes.has(taskCodeStr))
      ) {
        throw new Error('You have already completed and received the reward for this task.');
      }

      const submissionId = randomDocId('sub');
      const batch = writeBatch(db);

      batch.set(doc(db, 'submissions', submissionId), {
        submissionId,
        taskId,
        taskCode: String(taskData.taskCode),
        taskTitle: String(taskData.title),
        rewardAmount: Number(taskData.rewardAmount),
        userId: uid,
        memberId: String(profileData.memberId),
        memberName: String(profileData.fullName),
        screenshotAssetId,
        proofLink,
        submissionNote,
        status: 'pending',
        rejectionReason: '',
        reviewedBy: '',
        reviewedAt: '',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      batch.update(doc(db, 'users', uid), {
        pendingSubmissionsCount: Number(profileData.pendingSubmissionsCount || 0) + 1,
        updatedAt: serverTimestamp(),
      });

      await batch.commit();
      return { ok: true, submissionId } as unknown as T;
    } catch (err) {
      wrapPermError(err, OperationType.CREATE, 'submissions');
    }
  }

  // 5. POST /api/withdrawals
  if (method === 'POST' && path === '/api/withdrawals') {
    const payoutMethod = body.payoutMethod;
    const accountNumber = typeof body.accountNumber === 'string' ? body.accountNumber.trim() : '';
    const grossAmount = Number(body.grossAmount);

    if (payoutMethod !== 'bKash' && payoutMethod !== 'Nagad') {
      throw new Error('Select a valid payout method (bKash or Nagad).');
    }
    if (!BD_PHONE_REGEX.test(accountNumber)) {
      throw new Error('Enter a valid 11-digit Bangladeshi bKash/Nagad number (e.g., 01712345678).');
    }
    if (!Number.isInteger(grossAmount) || grossAmount < MIN_WITHDRAWAL_GROSS) {
      throw new Error(
        `Minimum Withdraw ${MIN_WITHDRAWAL_GROSS} Tk (৳${MIN_WITHDRAWAL_GROSS}). Requests below ${MIN_WITHDRAWAL_GROSS} Tk are not allowed.`
      );
    }

    try {
      const result = await runTransaction(db, async (tx) => {
        const userRef = doc(db, 'users', uid);
        const walletRef = doc(db, 'wallets', uid);
        const [userSnap, walletSnap] = await Promise.all([tx.get(userRef), tx.get(walletRef)]);

        if (!userSnap.exists() || userSnap.data().status !== 'approved') {
          throw new Error('Only approved members can request withdrawals.');
        }
        if (!walletSnap.exists()) {
          throw new Error('Member wallet not found.');
        }

        const profileData = userSnap.data();
        const walletData = walletSnap.data();
        const avail = Number(walletData.availableBalance || 0);
        const reserved = Number(walletData.reservedWithdrawals || 0);

        if (avail < grossAmount) {
          throw new Error(`Insufficient wallet balance. Available: ৳${avail}.`);
        }

        const feeAmount = FIXED_WITHDRAWAL_FEE;
        const netAmount = grossAmount - feeAmount;
        const withdrawalId = randomDocId('wdr');
        const transactionId = randomDocId('tx');
        const transactionCode = randomNumericCode('WDR', 6);

        tx.update(walletRef, {
          availableBalance: Math.round((avail - grossAmount) * 100) / 100,
          reservedWithdrawals: Math.round((reserved + grossAmount) * 100) / 100,
          lastWithdrawalId: withdrawalId,
          updatedAt: serverTimestamp(),
        });
        tx.set(doc(db, 'withdrawals', withdrawalId), {
          withdrawalId,
          transactionCode,
          userId: uid,
          memberId: String(profileData.memberId),
          memberName: String(profileData.fullName),
          payoutMethod,
          accountNumber,
          grossAmount,
          feeAmount,
          netAmount,
          status: 'pending',
          adminNote: '',
          paymentReference: '',
          processedBy: '',
          processedAt: '',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        tx.set(doc(db, 'transactions', transactionId), {
          transactionId,
          userId: uid,
          memberId: String(profileData.memberId),
          type: 'withdrawal_request',
          amount: grossAmount,
          feeAmount,
          netAmount,
          direction: 'debit',
          description: `${payoutMethod} withdrawal requested (${transactionCode}) · Gross ৳${grossAmount}, Fee ৳${feeAmount}, Receivable ৳${netAmount}`.slice(0, 900),
          referenceId: withdrawalId,
          createdAt: serverTimestamp(),
        });

        return {
          ok: true,
          withdrawalId,
          transactionCode,
          grossAmount,
          feeAmount,
          netAmount,
        };
      });
      return result as unknown as T;
    } catch (err) {
      wrapPermError(err, OperationType.CREATE, 'withdrawals');
    }
  }

  // 6. POST /api/password-requests
  if (method === 'POST' && path === '/api/password-requests') {
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 400) : '';
    if (reason.length < 5) {
      throw new Error('Please provide a brief security reason (at least 5 characters).');
    }

    try {
      const [userSnap, existingSnap] = await Promise.all([
        getDoc(doc(db, 'users', uid)),
        getDocs(query(collection(db, 'passwordChangeRequests'), where('userId', '==', uid))),
      ]);
      if (!userSnap.exists() || userSnap.data().status !== 'approved') {
        throw new Error('Only approved members can submit password change requests.');
      }
      const active = existingSnap.docs.find(
        (d) => d.data().status === 'pending' || d.data().status === 'approved'
      );
      if (active) {
        throw new Error('You already have an active password change request.');
      }

      const profileData = userSnap.data();
      const requestId = randomDocId('pcr');
      const batch = writeBatch(db);
      batch.set(doc(db, 'passwordChangeRequests', requestId), {
        requestId,
        userId: uid,
        memberId: String(profileData.memberId),
        memberName: String(profileData.fullName),
        memberEmail: String(profileData.email),
        authProvider: profileData.authProvider === 'google.com' ? 'google.com' : 'password',
        reason,
        status: 'pending',
        decisionNote: '',
        reviewedBy: '',
        reviewedAt: '',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      await batch.commit();
      return { ok: true, requestId } as unknown as T;
    } catch (err) {
      wrapPermError(err, OperationType.CREATE, 'passwordChangeRequests');
    }
  }

  // 7. POST /api/password-requests/:id/complete
  const pcrCompleteMatch = path.match(/^\/api\/password-requests\/([a-zA-Z0-9_\-]+)\/complete$/);
  if (method === 'POST' && pcrCompleteMatch) {
    const requestId = pcrCompleteMatch[1];
    try {
      const batch = writeBatch(db);
      batch.update(doc(db, 'passwordChangeRequests', requestId), {
        status: 'completed',
        updatedAt: serverTimestamp(),
      });
      batch.update(doc(db, 'users', uid), {
        lastPasswordChangedAt: new Date().toISOString(),
        updatedAt: serverTimestamp(),
      });
      await batch.commit();
      return { ok: true } as unknown as T;
    } catch (err) {
      wrapPermError(err, OperationType.UPDATE, `passwordChangeRequests/${requestId}`);
    }
  }

  // 8. Admin: POST /api/admin/members/:targetUid/review
  const memberReviewMatch = path.match(/^\/api\/admin\/members\/([a-zA-Z0-9_\-]+)\/review$/);
  if (method === 'POST' && memberReviewMatch) {
    const targetUid = memberReviewMatch[1];
    const decision = body.decision;
    const rawReason = typeof body.rejectionReason === 'string' ? body.rejectionReason.trim().slice(0, 300) : '';
    const rejectionReason =
      decision === 'rejected'
        ? rawReason || 'Application did not meet verification requirements'
        : '';
    if (decision !== 'approved' && decision !== 'rejected') {
      throw new Error('Decision must be approved or rejected.');
    }

    try {
      const [targetSnap, walletSnap] = await Promise.all([
        getDoc(doc(db, 'users', targetUid)),
        getDoc(doc(db, 'wallets', targetUid)),
      ]);
      if (!targetSnap.exists()) throw new Error('Member registration not found.');
      const targetData = targetSnap.data();
      const batch = writeBatch(db);

      batch.update(doc(db, 'users', targetUid), {
        status: decision,
        rejectionReason,
        updatedAt: serverTimestamp(),
      });
      if (!walletSnap.exists()) {
        batch.set(doc(db, 'wallets', targetUid), {
          userId: targetUid,
          memberId: String(targetData.memberId),
          availableBalance: 0,
          totalEarnings: 0,
          totalWithdrawals: 0,
          totalWithdrawalFees: 0,
          reservedWithdrawals: 0,
          lastWithdrawalId: '',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
      await batch.commit();
      return { ok: true } as unknown as T;
    } catch (err) {
      wrapPermError(err, OperationType.UPDATE, `users/${targetUid}`);
    }
  }

  // 9. Admin: POST /api/admin/tasks
  if (method === 'POST' && path === '/api/admin/tasks') {
    const title = typeof body.title === 'string' ? body.title.trim().slice(0, 140) : '';
    const instructions = typeof body.instructions === 'string' ? body.instructions.trim().slice(0, 2000) : '';
    const externalLink = typeof body.externalLink === 'string' ? body.externalLink.trim().slice(0, 500) : '';
    const rewardAmount = Number(body.rewardAmount);
    const isActive = body.isActive !== false;

    const taskId = randomDocId('tsk');
    const taskCode = randomNumericCode('TSK', 5);

    try {
      const batch = writeBatch(db);
      batch.set(doc(db, 'tasks', taskId), {
        taskId,
        taskCode,
        title,
        instructions,
        externalLink,
        rewardAmount,
        isActive,
        createdBy: uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      await batch.commit();
      return { ok: true, taskId, taskCode } as unknown as T;
    } catch (err) {
      wrapPermError(err, OperationType.CREATE, `tasks/${taskId}`);
    }
  }

  // 10. Admin: PUT /api/admin/tasks/:taskId
  const taskEditMatch = path.match(/^\/api\/admin\/tasks\/([a-zA-Z0-9_\-]+)$/);
  if (method === 'PUT' && taskEditMatch) {
    const taskId = taskEditMatch[1];
    const title = typeof body.title === 'string' ? body.title.trim().slice(0, 140) : '';
    const instructions = typeof body.instructions === 'string' ? body.instructions.trim().slice(0, 2000) : '';
    const externalLink = typeof body.externalLink === 'string' ? body.externalLink.trim().slice(0, 500) : '';
    const rewardAmount = Number(body.rewardAmount);
    const isActive = Boolean(body.isActive);

    try {
      const batch = writeBatch(db);
      batch.update(doc(db, 'tasks', taskId), {
        title,
        instructions,
        externalLink,
        rewardAmount,
        isActive,
        updatedAt: serverTimestamp(),
      });
      await batch.commit();
      return { ok: true } as unknown as T;
    } catch (err) {
      wrapPermError(err, OperationType.UPDATE, `tasks/${taskId}`);
    }
  }

  // 11. Admin or Assistant Admin: POST /api/admin/submissions/:submissionId/review
  const subReviewMatch = path.match(/^\/api\/admin\/submissions\/([a-zA-Z0-9_\-]+)\/review$/);
  if (method === 'POST' && subReviewMatch) {
    const submissionId = subReviewMatch[1];
    const decision = body.decision;
    const rawReason = typeof body.rejectionReason === 'string' ? body.rejectionReason.trim().slice(0, 300) : '';
    if (decision !== 'approved' && decision !== 'rejected') {
      throw new Error('Decision must be approved or rejected.');
    }
    if (decision === 'rejected' && rawReason.length < 3) {
      throw new Error('Please enter a rejection reason (at least 3 characters) when rejecting a task.');
    }
    const rejectionReason = decision === 'rejected' ? rawReason : '';

    try {
      const [subSnap, callerProfileSnap, assistantSnap] = await Promise.all([
        getDoc(doc(db, 'submissions', submissionId)),
        getDoc(doc(db, 'users', uid)),
        getDoc(doc(db, 'assistantAdmins', uid)),
      ]);
      if (!subSnap.exists()) throw new Error('Submission not found.');
      const subData = subSnap.data();
      if (subData.status !== 'pending') {
        throw new Error(`Submission has already been ${subData.status}. Duplicate review blocked.`);
      }

      const callerProfile = callerProfileSnap.exists() ? callerProfileSnap.data() : null;
      const reviewerRole: 'admin' | 'assistant_admin' = isInitialAdmin
        ? 'admin'
        : assistantSnap.exists() && callerProfile?.status === 'approved'
        ? 'assistant_admin'
        : callerProfile?.role === 'admin' && Boolean(currentUser.emailVerified)
        ? 'admin'
        : (() => {
            throw new Error('Admin or Assistant Admin authorization required.');
          })();
      const reviewerId = String(
        callerProfile?.memberId || (assistantSnap.exists() ? assistantSnap.data().memberId : 'ADMIN')
      );
      const reviewerName = String(
        callerProfile?.fullName || (assistantSnap.exists() ? assistantSnap.data().fullName : 'Admin')
      );

      const memberUid = String(subData.userId);
      const memberCode = String(subData.memberId || 'MTS-000000');
      const taskId = String(subData.taskId || '').trim();
      const taskTitle = String(subData.taskTitle || 'Official Task').slice(0, 400);
      const taskCode = String(subData.taskCode || 'TSK-00000').slice(0, 20);
      const screenshotAssetId = String(subData.screenshotAssetId || '').trim();
      const rewardAmount = Number(subData.rewardAmount);
      const nowIso = new Date().toISOString();
      const nowMs = Date.parse(nowIso);
      const monthKey = getDhakaMonthKey(nowMs);
      const monthlyEntryId = buildMonthlyEntryId(monthKey, memberUid);
      const [memberSnap, walletSnap, monthlyEntrySnap] = await Promise.all([
        getDoc(doc(db, 'users', memberUid)),
        getDoc(doc(db, 'wallets', memberUid)),
        decision === 'approved'
          ? getDoc(doc(db, 'monthlyMemberEarnings', monthlyEntryId))
          : Promise.resolve(null),
      ]);

      const batch = writeBatch(db);

      if (decision === 'approved') {
        // Delete approved submission and its heavy proof screenshot immediately to conserve Firestore quota
        batch.delete(doc(db, 'submissions', submissionId));
        if (screenshotAssetId && VALID_ID_REGEX.test(screenshotAssetId)) {
          batch.delete(doc(db, 'mediaAssets', screenshotAssetId));
        }

        // Deterministic ledger ID prevents duplicate wallet credits for the same submission
        const txId = `tx_reward_${submissionId}`;
        if (walletSnap.exists()) {
          const walletData = walletSnap.data();
          batch.update(doc(db, 'wallets', memberUid), {
            availableBalance: Number(walletData.availableBalance || 0) + rewardAmount,
            totalEarnings: Number(walletData.totalEarnings || 0) + rewardAmount,
            lastCreditedSubmissionId: submissionId,
            updatedAt: serverTimestamp(),
          });
        } else {
          batch.set(doc(db, 'wallets', memberUid), {
            userId: memberUid,
            memberId: memberCode,
            availableBalance: rewardAmount,
            totalEarnings: rewardAmount,
            totalWithdrawals: 0,
            totalWithdrawalFees: 0,
            reservedWithdrawals: 0,
            lastWithdrawalId: '',
            lastCreditedSubmissionId: submissionId,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }

        if (memberSnap.exists()) {
          const memberData = memberSnap.data();
          batch.update(doc(db, 'users', memberUid), {
            pendingSubmissionsCount: Math.max(0, Number(memberData.pendingSubmissionsCount || 0) - 1),
            completedTasksCount: Number(memberData.completedTasksCount || 0) + 1,
            totalEarnings: Number(memberData.totalEarnings || 0) + rewardAmount,
            updatedAt: serverTimestamp(),
          });

          if (
            memberData.role === 'member' &&
            memberData.status === 'approved' &&
            monthlyEntryId.length <= 128
          ) {
            const displayName =
              String(memberData.fullName || subData.memberName || 'Member')
                .trim()
                .slice(0, 300) || 'Member';
            const entryRef = doc(db, 'monthlyMemberEarnings', monthlyEntryId);
            const prevEntry =
              monthlyEntrySnap && monthlyEntrySnap.exists()
                ? (monthlyEntrySnap.data() as Record<string, unknown>)
                : undefined;
            batch.set(
              entryRef,
              buildNormalizedMonthlyEarningPayload(
                {
                  entryId: monthlyEntryId,
                  monthKey,
                  userId: memberUid,
                  displayName,
                  photoAssetId: memberData.photoAssetId,
                  isEligibleMember: true,
                  eligibleEarnings:
                    (prevEntry ? Number(prevEntry.eligibleEarnings || 0) : 0) + rewardAmount,
                  approvedTaskCount:
                    (prevEntry ? Number(prevEntry.approvedTaskCount || 0) : 0) + 1,
                  reachedAtMs: prevEntry
                    ? Math.max(nowMs, Number(prevEntry.reachedAtMs || 0))
                    : nowMs,
                  lastTransactionId: txId,
                  lastSubmissionId: submissionId,
                },
                prevEntry
              )
            );
          }
        }

        batch.set(doc(db, 'transactions', txId), {
          transactionId: txId,
          userId: memberUid,
          memberId: memberCode,
          type: 'task_reward',
          amount: rewardAmount,
          feeAmount: 0,
          netAmount: rewardAmount,
          direction: 'credit',
          description: `Task reward credited for ${taskCode} (${taskTitle.slice(0, 140)})`.slice(0, 240),
          referenceId: submissionId,
          ...(taskId && VALID_ID_REGEX.test(taskId) ? { taskId } : {}),
          taskCode,
          taskName: taskTitle,
          submissionId,
          approvedAt: nowIso,
          createdAt: serverTimestamp(),
        });
      } else {
        const shouldClearRejectedProof =
          reviewerRole === 'admin' && Boolean(screenshotAssetId && VALID_ID_REGEX.test(screenshotAssetId));
        if (shouldClearRejectedProof) {
          batch.delete(doc(db, 'mediaAssets', screenshotAssetId));
        }

        batch.update(doc(db, 'submissions', submissionId), {
          status: 'rejected',
          rejectionReason,
          reviewedBy: uid,
          reviewerId,
          reviewerName,
          reviewerRole,
          reviewAction: 'rejected',
          reviewedAt: nowIso,
          ...(shouldClearRejectedProof ? { screenshotAssetId: '' } : {}),
          updatedAt: serverTimestamp(),
        });

        if (memberSnap.exists()) {
          const memberData = memberSnap.data();
          batch.update(doc(db, 'users', memberUid), {
            pendingSubmissionsCount: Math.max(0, Number(memberData.pendingSubmissionsCount || 0) - 1),
            updatedAt: serverTimestamp(),
          });
        }
      }

      await batch.commit();
      return { ok: true } as unknown as T;
    } catch (err) {
      wrapPermError(
        err,
        decision === 'approved' ? OperationType.DELETE : OperationType.UPDATE,
        `submissions/${submissionId}`
      );
    }
  }

  // 12. Admin: POST /api/admin/withdrawals/:withdrawalId/process
  const wdrProcessMatch = path.match(/^\/api\/admin\/withdrawals\/([a-zA-Z0-9_\-]+)\/process$/);
  if (method === 'POST' && wdrProcessMatch) {
    const withdrawalId = wdrProcessMatch[1];
    const decision = body.decision;
    const paymentReference = typeof body.paymentReference === 'string' ? body.paymentReference.trim().slice(0, 100) : '';
    const adminNote = typeof body.adminNote === 'string' ? body.adminNote.trim().slice(0, 300) : '';
    if (decision !== 'paid' && decision !== 'rejected') {
      throw new Error('Decision must be paid or rejected.');
    }
    if (decision === 'rejected' && adminNote.length < 3) {
      throw new Error('Please provide a rejection reason for the refund record.');
    }

    let stepPath = `withdrawals/${withdrawalId}`;
    try {
      await runTransaction(db, async (tx) => {
        const wdrRef = doc(db, 'withdrawals', withdrawalId);
        const wdrSnap = await tx.get(wdrRef);
        if (!wdrSnap.exists()) throw new Error('Withdrawal request not found.');
        const wdrData = wdrSnap.data();
        if (wdrData.status !== 'pending') {
          throw new Error(`Withdrawal ${wdrData.transactionCode} is already ${wdrData.status}. Duplicate processing prevented.`);
        }

        const memberUid = String(wdrData.userId);
        const grossAmount = Number(wdrData.grossAmount);
        const feeAmount = Number(wdrData.feeAmount);
        const netAmount = Number(wdrData.netAmount);
        const walletRef = doc(db, 'wallets', memberUid);
        stepPath = `wallets/${memberUid}`;
        const walletSnap = await tx.get(walletRef);
        if (!walletSnap.exists()) throw new Error('Member wallet not found.');
        const walletData = walletSnap.data();

        const nowIso = new Date().toISOString();
        const txId = randomDocId('tx');

        tx.update(wdrRef, {
          status: decision,
          paymentReference: decision === 'paid' ? paymentReference : '',
          adminNote,
          processedBy: uid,
          processedAt: nowIso,
          updatedAt: serverTimestamp(),
        });

        const prevAvail = Number(walletData.availableBalance || 0);
        const prevReserved = Number(walletData.reservedWithdrawals || 0);
        const prevTotalWithdrawals = Number(walletData.totalWithdrawals || 0);
        const prevTotalFees = Number(walletData.totalWithdrawalFees || 0);

        if (decision === 'paid') {
          tx.update(walletRef, {
            reservedWithdrawals: Math.max(0, Math.round((prevReserved - grossAmount) * 100) / 100),
            totalWithdrawals: Math.round((prevTotalWithdrawals + grossAmount) * 100) / 100,
            totalWithdrawalFees: Math.round((prevTotalFees + feeAmount) * 100) / 100,
            updatedAt: serverTimestamp(),
          });
          tx.set(doc(db, 'transactions', txId), {
            transactionId: txId,
            userId: memberUid,
            memberId: String(wdrData.memberId),
            type: 'withdrawal_paid',
            amount: grossAmount,
            feeAmount,
            netAmount,
            direction: 'settlement',
            description: `${wdrData.payoutMethod} payout completed (${wdrData.transactionCode})${paymentReference ? ` · Ref ${paymentReference}` : ''} · Sent ৳${netAmount} (Fee ৳${feeAmount})`.slice(0, 900),
            referenceId: withdrawalId,
            createdAt: serverTimestamp(),
          });
        } else {
          tx.update(walletRef, {
            availableBalance: Math.round((prevAvail + grossAmount) * 100) / 100,
            reservedWithdrawals: Math.max(0, Math.round((prevReserved - grossAmount) * 100) / 100),
            updatedAt: serverTimestamp(),
          });
          tx.set(doc(db, 'transactions', txId), {
            transactionId: txId,
            userId: memberUid,
            memberId: String(wdrData.memberId),
            type: 'withdrawal_refund',
            amount: grossAmount,
            feeAmount: 0,
            netAmount: grossAmount,
            direction: 'credit',
            description: `Full refund for rejected ${wdrData.payoutMethod} withdrawal (${wdrData.transactionCode}): ৳${grossAmount} restored (${adminNote})`.slice(0, 900),
            referenceId: withdrawalId,
            createdAt: serverTimestamp(),
          });
        }
      });

      return { ok: true } as unknown as T;
    } catch (err) {
      wrapPermError(err, OperationType.UPDATE, stepPath);
    }
  }

  // 13. Admin: POST /api/admin/password-requests/:requestId/review
  const pcrReviewMatch = path.match(/^\/api\/admin\/password-requests\/([a-zA-Z0-9_\-]+)\/review$/);
  if (method === 'POST' && pcrReviewMatch) {
    const requestId = pcrReviewMatch[1];
    const decision = body.decision;
    const decisionNote = typeof body.decisionNote === 'string' ? body.decisionNote.trim().slice(0, 300) : '';
    if (decision !== 'approved' && decision !== 'rejected') {
      throw new Error('Decision must be approved or rejected.');
    }

    try {
      const pcrSnap = await getDoc(doc(db, 'passwordChangeRequests', requestId));
      if (!pcrSnap.exists()) throw new Error('Password change request not found.');
      const batch = writeBatch(db);
      batch.update(doc(db, 'passwordChangeRequests', requestId), {
        status: decision,
        decisionNote,
        reviewedBy: uid,
        reviewedAt: new Date().toISOString(),
        updatedAt: serverTimestamp(),
      });
      await batch.commit();
      return { ok: true } as unknown as T;
    } catch (err) {
      wrapPermError(err, OperationType.UPDATE, `passwordChangeRequests/${requestId}`);
    }
  }

  // 14. Main Admin: POST /api/admin/assistants (Create Assistant Admin Account)
  if (method === 'POST' && path === '/api/admin/assistants') {
    if (!currentUser.emailVerified || !isInitialAdmin) {
      const adminSnap = await getDoc(doc(db, 'admins', uid));
      if (!currentUser.emailVerified || !adminSnap.exists()) {
        throw new Error('Main Administrator authorization required.');
      }
    }

    const fullName = typeof body.fullName === 'string' ? body.fullName.trim().slice(0, 100) : '';
    const targetEmail = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const phone = typeof body.phone === 'string' ? body.phone.trim().slice(0, 25) : '';

    if (fullName.length < 2) {
      throw new Error('Assistant Admin full name must be between 2 and 100 characters.');
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(targetEmail) || targetEmail.length > 150) {
      throw new Error('Enter a valid email address for the Assistant Admin.');
    }
    if (password.length < 6 || password.length > 128) {
      throw new Error('Password must be between 6 and 128 characters.');
    }
    if (phone && !BD_PHONE_REGEX.test(phone)) {
      throw new Error('Enter a valid Bangladeshi phone number (e.g., 01712345678).');
    }

    const signUpRes = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${encodeURIComponent(FIREBASE_API_KEY)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: targetEmail,
          password,
          returnSecureToken: true,
        }),
      }
    );
    const signUpBody = (await signUpRes.json().catch(() => ({}))) as {
      localId?: string;
      idToken?: string;
      error?: { message?: string };
    };
    if (!signUpRes.ok || !signUpBody.localId) {
      const code = signUpBody.error?.message || '';
      if (code.includes('EMAIL_EXISTS')) {
        throw new Error(
          'An account with this email already exists. Promote that existing account directly in the Assistant Admins section.'
        );
      }
      if (code.includes('OPERATION_NOT_ALLOWED')) {
        throw new Error(
          'Email/Password sign-in is disabled in Firebase Console. Enable Email/Password or promote a Google-registered member.'
        );
      }
      throw new Error(`Could not create Assistant Admin credentials: ${code || 'Invalid input'}`);
    }

    const newUid = signUpBody.localId;
    if (signUpBody.idToken) {
      await fetch(
        `https://identitytoolkit.googleapis.com/v1/accounts:update?key=${encodeURIComponent(FIREBASE_API_KEY)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            idToken: signUpBody.idToken,
            displayName: fullName,
            returnSecureToken: false,
          }),
        }
      ).catch(() => undefined);
    }

    const memberId = randomNumericCode('MTS', 6);

    try {
      const batch = writeBatch(db);
      batch.set(doc(db, 'assistantAdmins', newUid), {
        uid: newUid,
        memberId,
        fullName,
        email: targetEmail,
        createdBy: uid,
        createdAt: serverTimestamp(),
      });
      batch.set(doc(db, 'users', newUid), {
        uid: newUid,
        memberId,
        fullName,
        email: targetEmail,
        phone,
        authProvider: 'password',
        photoAssetId: '',
        role: 'assistant_admin',
        status: 'approved',
        rejectionReason: '',
        completedTasksCount: 0,
        pendingSubmissionsCount: 0,
        totalEarnings: 0,
        lastPasswordChangedAt: '',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      batch.set(doc(db, 'wallets', newUid), {
        userId: newUid,
        memberId,
        availableBalance: 0,
        totalEarnings: 0,
        totalWithdrawals: 0,
        totalWithdrawalFees: 0,
        reservedWithdrawals: 0,
        lastWithdrawalId: '',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      await batch.commit();
      return { ok: true, uid: newUid, memberId } as unknown as T;
    } catch (err) {
      wrapPermError(err, OperationType.CREATE, `assistantAdmins/${newUid}`);
    }
  }

  // 15. Main Admin: POST /api/admin/assistants/:targetUid/role
  const assistantRoleMatch = path.match(/^\/api\/admin\/assistants\/([a-zA-Z0-9_\-]+)\/role$/);
  if (method === 'POST' && assistantRoleMatch) {
    const targetUid = assistantRoleMatch[1];
    const action = body.action;
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 300) : '';

    if (action !== 'promote' && action !== 'suspend' && action !== 'reactivate' && action !== 'demote') {
      throw new Error('Action must be promote, suspend, reactivate, or demote.');
    }

    try {
      const [targetSnap, existingAssistantSnap] = await Promise.all([
        getDoc(doc(db, 'users', targetUid)),
        getDoc(doc(db, 'assistantAdmins', targetUid)),
      ]);
      if (!targetSnap.exists()) throw new Error('Target account not found.');
      const targetData = targetSnap.data();
      if (targetData.role === 'admin' || targetUid === uid) {
        throw new Error('Cannot modify Main Admin role.');
      }

      const batch = writeBatch(db);

      if (action === 'promote' || action === 'reactivate') {
        batch.update(doc(db, 'users', targetUid), {
          role: 'assistant_admin',
          status: 'approved',
          rejectionReason: '',
          updatedAt: serverTimestamp(),
        });
        if (!existingAssistantSnap.exists()) {
          batch.set(doc(db, 'assistantAdmins', targetUid), {
            uid: targetUid,
            memberId: String(targetData.memberId),
            fullName: String(targetData.fullName),
            email: String(targetData.email),
            createdBy: uid,
            createdAt: serverTimestamp(),
          });
        }
      } else if (action === 'suspend') {
        batch.update(doc(db, 'users', targetUid), {
          role: 'assistant_admin',
          status: 'rejected',
          rejectionReason: reason || 'Assistant Admin access suspended by Main Admin',
          updatedAt: serverTimestamp(),
        });
        if (existingAssistantSnap.exists()) {
          batch.delete(doc(db, 'assistantAdmins', targetUid));
        }
      } else {
        batch.update(doc(db, 'users', targetUid), {
          role: 'member',
          status: 'approved',
          rejectionReason: '',
          updatedAt: serverTimestamp(),
        });
        if (existingAssistantSnap.exists()) {
          batch.delete(doc(db, 'assistantAdmins', targetUid));
        }
      }

      await batch.commit();
      return { ok: true } as unknown as T;
    } catch (err) {
      wrapPermError(err, OperationType.UPDATE, `users/${targetUid}`);
    }
  }

  // 16. Approved Member: POST /api/custom-tasks (Never credits wallet on submit)
  if (method === 'POST' && path === '/api/custom-tasks') {
    const taskName = typeof body.taskName === 'string' ? body.taskName.trim().slice(0, 140) : '';
    const taskDetails = typeof body.taskDetails === 'string' ? body.taskDetails.trim().slice(0, 2000) : '';
    const requestedAmount = Number(body.requestedAmount);
    const screenshotAssetId =
      typeof body.screenshotAssetId === 'string' ? body.screenshotAssetId.trim() : '';

    if (taskName.length < 2) {
      throw new Error('Task Name must be at least 2 characters.');
    }
    if (taskDetails.length < 5) {
      throw new Error('Task Details must be at least 5 characters.');
    }
    if (!Number.isFinite(requestedAmount) || !Number.isInteger(requestedAmount) || requestedAmount < 1 || requestedAmount > 100000) {
      throw new Error('Requested Amount must be a whole Taka integer between ৳1 and ৳100,000.');
    }
    if (screenshotAssetId && !VALID_ID_REGEX.test(screenshotAssetId)) {
      throw new Error('Invalid proof screenshot reference.');
    }

    const customTaskId = randomDocId('ctk');
    const customTaskCode = randomNumericCode('CTK', 5);

    try {
      const userSnap = await getDoc(doc(db, 'users', uid));
      if (!userSnap.exists() || userSnap.data().status !== 'approved') {
        throw new Error('Your account must be approved before submitting a custom task.');
      }
      const profileData = userSnap.data();

      const batch = writeBatch(db);
      batch.set(doc(db, 'customTasks', customTaskId), {
        customTaskId,
        customTaskCode,
        userId: uid,
        memberId: String(profileData.memberId),
        memberName: String(profileData.fullName),
        taskName,
        taskDetails,
        requestedAmount,
        approvedAmount: 0,
        screenshotAssetId,
        status: 'pending',
        assistantStatus: 'unreviewed',
        assistantNote: '',
        assistantReviewedBy: '',
        assistantReviewerId: '',
        assistantReviewerName: '',
        assistantReviewedAt: '',
        rejectionReason: '',
        reviewedBy: '',
        reviewerId: '',
        reviewerName: '',
        reviewedAt: '',
        transactionId: '',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      await batch.commit();
      return { ok: true, customTaskId, customTaskCode } as unknown as T;
    } catch (err) {
      wrapPermError(err, OperationType.CREATE, `customTasks/${customTaskId}`);
    }
  }

  // 17. Assistant Admin or Main Admin: POST /api/admin/custom-tasks/:customTaskId/assist-review
  const customAssistMatch = path.match(/^\/api\/admin\/custom-tasks\/([a-zA-Z0-9_\-]+)\/assist-review$/);
  if (method === 'POST' && customAssistMatch) {
    const customTaskId = customAssistMatch[1];
    const assistantStatus = body.assistantStatus;
    const assistantNote =
      typeof body.assistantNote === 'string' ? body.assistantNote.trim().slice(0, 300) : '';

    if (
      assistantStatus !== 'reviewed' &&
      assistantStatus !== 'recommended_approve' &&
      assistantStatus !== 'recommended_reject'
    ) {
      throw new Error('Invalid inspection status.');
    }
    if (assistantStatus === 'recommended_reject' && assistantNote.length < 3) {
      throw new Error('Please enter a recommendation note (at least 3 characters) when recommending rejection.');
    }

    try {
      const [ctSnap, callerSnap, assistantSnap] = await Promise.all([
        getDoc(doc(db, 'customTasks', customTaskId)),
        getDoc(doc(db, 'users', uid)),
        getDoc(doc(db, 'assistantAdmins', uid)),
      ]);
      if (!ctSnap.exists()) throw new Error('Custom task submission not found.');
      const ctData = ctSnap.data();
      if (ctData.status !== 'pending') {
        throw new Error(`Custom task has already been ${ctData.status} by Main Admin.`);
      }

      const callerData = callerSnap.exists() ? callerSnap.data() : null;
      const isAuthorized =
        isInitialAdmin ||
        (assistantSnap.exists() && callerData?.status === 'approved') ||
        (callerData?.role === 'admin' && Boolean(currentUser.emailVerified));
      if (!isAuthorized) {
        throw new Error('Admin or Assistant Admin authorization required.');
      }

      const reviewerId = String(
        callerData?.memberId || (assistantSnap.exists() ? assistantSnap.data().memberId : 'ADMIN')
      );
      const reviewerName = String(
        callerData?.fullName || (assistantSnap.exists() ? assistantSnap.data().fullName : 'Admin')
      );
      const nowIso = new Date().toISOString();

      const batch = writeBatch(db);
      batch.update(doc(db, 'customTasks', customTaskId), {
        assistantStatus,
        assistantNote,
        assistantReviewedBy: uid,
        assistantReviewerId: reviewerId,
        assistantReviewerName: reviewerName,
        assistantReviewedAt: nowIso,
        updatedAt: serverTimestamp(),
      });
      await batch.commit();
      return { ok: true } as unknown as T;
    } catch (err) {
      wrapPermError(err, OperationType.UPDATE, `customTasks/${customTaskId}`);
    }
  }

  // 18. Main Admin ONLY: POST /api/admin/custom-tasks/:customTaskId/decision
  const customDecisionMatch = path.match(/^\/api\/admin\/custom-tasks\/([a-zA-Z0-9_\-]+)\/decision$/);
  if (method === 'POST' && customDecisionMatch) {
    const customTaskId = customDecisionMatch[1];
    const decision = body.decision;
    const rawApprovedAmount = body.approvedAmount;
    const rawReason =
      typeof body.rejectionReason === 'string' ? body.rejectionReason.trim().slice(0, 300) : '';

    if (decision !== 'approved' && decision !== 'rejected') {
      throw new Error('Decision must be approved or rejected.');
    }
    if (decision === 'rejected' && rawReason.length < 3) {
      throw new Error('Please provide a rejection reason (at least 3 characters).');
    }

    try {
      const [ctSnap, adminProfileSnap] = await Promise.all([
        getDoc(doc(db, 'customTasks', customTaskId)),
        getDoc(doc(db, 'users', uid)),
      ]);
      if (!ctSnap.exists()) throw new Error('Custom task submission not found.');
      const ctData = ctSnap.data();
      if (ctData.status !== 'pending') {
        throw new Error(
          `Custom task ${ctData.customTaskCode} has already been ${ctData.status}. Duplicate payment prevented.`
        );
      }

      const adminProfile = adminProfileSnap.exists() ? adminProfileSnap.data() : null;
      const reviewerId = String(adminProfile?.memberId || 'ADMIN');
      const reviewerName = String(adminProfile?.fullName || 'Main Admin');

      const memberUid = String(ctData.userId);
      const memberCode = String(ctData.memberId || 'MTS-000000');
      const taskName = String(ctData.taskName || 'Custom Task').slice(0, 400);
      const customCode = String(ctData.customTaskCode || 'CTK-00000').slice(0, 20);
      const screenshotAssetId = String(ctData.screenshotAssetId || '').trim();
      const requestedAmount = Number(ctData.requestedAmount);

      const finalApprovedAmount =
        decision === 'approved'
          ? rawApprovedAmount !== undefined && rawApprovedAmount !== null && String(rawApprovedAmount) !== ''
            ? Number(rawApprovedAmount)
            : requestedAmount
          : 0;

      if (
        decision === 'approved' &&
        (!Number.isFinite(finalApprovedAmount) ||
          !Number.isInteger(finalApprovedAmount) ||
          finalApprovedAmount < 1 ||
          finalApprovedAmount > 100000)
      ) {
        throw new Error('Approved amount must be a whole Taka integer between ৳1 and ৳100,000.');
      }

      const nowIso = new Date().toISOString();
      const nowMs = Date.parse(nowIso);
      const monthKey = getDhakaMonthKey(nowMs);
      const monthlyEntryId = buildMonthlyEntryId(monthKey, memberUid);

      const [memberSnap, walletSnap, monthlyEntrySnap] = await Promise.all([
        getDoc(doc(db, 'users', memberUid)),
        getDoc(doc(db, 'wallets', memberUid)),
        decision === 'approved'
          ? getDoc(doc(db, 'monthlyMemberEarnings', monthlyEntryId))
          : Promise.resolve(null),
      ]);

      const txId = decision === 'approved' ? `tx_custom_${customTaskId}` : '';
      const batch = writeBatch(db);

      if (decision === 'approved') {
        // Delete approved custom task and optional proof screenshot immediately to conserve Firestore quota
        batch.delete(doc(db, 'customTasks', customTaskId));
        if (screenshotAssetId && VALID_ID_REGEX.test(screenshotAssetId)) {
          batch.delete(doc(db, 'mediaAssets', screenshotAssetId));
        }

        if (walletSnap.exists()) {
          const walletData = walletSnap.data();
          batch.update(doc(db, 'wallets', memberUid), {
            availableBalance: Number(walletData.availableBalance || 0) + finalApprovedAmount,
            totalEarnings: Number(walletData.totalEarnings || 0) + finalApprovedAmount,
            lastCreditedSubmissionId: customTaskId,
            updatedAt: serverTimestamp(),
          });
        } else {
          batch.set(doc(db, 'wallets', memberUid), {
            userId: memberUid,
            memberId: memberCode,
            availableBalance: finalApprovedAmount,
            totalEarnings: finalApprovedAmount,
            totalWithdrawals: 0,
            totalWithdrawalFees: 0,
            reservedWithdrawals: 0,
            lastWithdrawalId: '',
            lastCreditedSubmissionId: customTaskId,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }

        if (memberSnap.exists()) {
          const memberData = memberSnap.data();
          batch.update(doc(db, 'users', memberUid), {
            completedTasksCount: Number(memberData.completedTasksCount || 0) + 1,
            totalEarnings: Number(memberData.totalEarnings || 0) + finalApprovedAmount,
            updatedAt: serverTimestamp(),
          });

          if (
            memberData.role === 'member' &&
            memberData.status === 'approved' &&
            monthlyEntryId.length <= 128
          ) {
            const displayName =
              String(memberData.fullName || ctData.memberName || 'Member')
                .trim()
                .slice(0, 300) || 'Member';
            const entryRef = doc(db, 'monthlyMemberEarnings', monthlyEntryId);
            const prevEntry =
              monthlyEntrySnap && monthlyEntrySnap.exists()
                ? (monthlyEntrySnap.data() as Record<string, unknown>)
                : undefined;
            batch.set(
              entryRef,
              buildNormalizedMonthlyEarningPayload(
                {
                  entryId: monthlyEntryId,
                  monthKey,
                  userId: memberUid,
                  displayName,
                  photoAssetId: memberData.photoAssetId,
                  isEligibleMember: true,
                  eligibleEarnings:
                    (prevEntry ? Number(prevEntry.eligibleEarnings || 0) : 0) +
                    finalApprovedAmount,
                  approvedTaskCount:
                    (prevEntry ? Number(prevEntry.approvedTaskCount || 0) : 0) + 1,
                  reachedAtMs: prevEntry
                    ? Math.max(nowMs, Number(prevEntry.reachedAtMs || 0))
                    : nowMs,
                  lastTransactionId: txId,
                  lastSubmissionId: customTaskId,
                },
                prevEntry
              )
            );
          }
        }

        batch.set(doc(db, 'transactions', txId), {
          transactionId: txId,
          userId: memberUid,
          memberId: memberCode,
          type: 'custom_task_reward',
          amount: finalApprovedAmount,
          feeAmount: 0,
          netAmount: finalApprovedAmount,
          direction: 'credit',
          description: `Custom task payment credited for ${customCode} (${taskName.slice(0, 140)})`.slice(0, 240),
          referenceId: customTaskId,
          taskCode: customCode,
          taskName,
          submissionId: customTaskId,
          approvedAt: nowIso,
          createdAt: serverTimestamp(),
        });
      } else {
        const hasRejectedProof = Boolean(screenshotAssetId && VALID_ID_REGEX.test(screenshotAssetId));
        if (hasRejectedProof) {
          batch.delete(doc(db, 'mediaAssets', screenshotAssetId));
        }
        batch.update(doc(db, 'customTasks', customTaskId), {
          status: 'rejected',
          approvedAmount: 0,
          rejectionReason: rawReason,
          reviewedBy: uid,
          reviewerId,
          reviewerName,
          reviewedAt: nowIso,
          transactionId: '',
          ...(hasRejectedProof ? { screenshotAssetId: '' } : {}),
          updatedAt: serverTimestamp(),
        });
      }

      await batch.commit();
      return { ok: true } as unknown as T;
    } catch (err) {
      wrapPermError(
        err,
        decision === 'approved' ? OperationType.DELETE : OperationType.UPDATE,
        `customTasks/${customTaskId}`
      );
    }
  }

  // 19. Member: POST /api/notifications/:notificationId/read
  const notifReadMatch = path.match(/^\/api\/notifications\/([a-zA-Z0-9_\-]+)\/read$/);
  if (method === 'POST' && notifReadMatch) {
    const notificationId = notifReadMatch[1];
    try {
      const notifRef = doc(db, 'notifications', notificationId);
      const notifSnap = await getDoc(notifRef);
      if (!notifSnap.exists() || notifSnap.data().userId !== uid) {
        throw new Error('Notification not found.');
      }
      if (notifSnap.data().isRead === true) {
        return { ok: true } as unknown as T;
      }
      const batch = writeBatch(db);
      batch.update(notifRef, {
        isRead: true,
        updatedAt: serverTimestamp(),
      });
      await batch.commit();
      return { ok: true } as unknown as T;
    } catch (err) {
      wrapPermError(err, OperationType.UPDATE, `notifications/${notificationId}`);
    }
  }

  // 20A. Main Admin: POST /api/admin/leaderboard/rewards
  if (method === 'POST' && path === '/api/admin/leaderboard/rewards') {
    const monthKey = typeof body.monthKey === 'string' ? body.monthKey.trim() : '';
    if (!isValidMonthKey(monthKey)) {
      throw new Error('Valid month key (YYYY-MM) is required.');
    }

    const rewards = normalizeRewardConfigs(body.rewards);
    const rewardsPublished = Boolean(body.rewardsPublished);
    const announcementDate =
      typeof body.announcementDate === 'string' ? body.announcementDate.trim().slice(0, 40) : '';
    const rewardNote =
      typeof body.rewardNote === 'string' ? body.rewardNote.trim().slice(0, 1000) : '';
    const confirmFinalizedEdit = Boolean(body.confirmFinalizedEdit);
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 300) : '';

    let activeStepPath = `leaderboardPeriods/${monthKey}`;
    try {
      const periodRef = doc(db, 'leaderboardPeriods', monthKey);
      const periodSnap = await getDoc(periodRef);
      const isFinalized = periodSnap.exists() && periodSnap.data().status === 'finalized';

      if (isFinalized && !confirmFinalizedEdit) {
        throw new Error(
          'This month is already finalized. Please confirm finalized reward modification with a reason.'
        );
      }
      if (isFinalized && reason.length < 3) {
        throw new Error(
          'Please provide a reason (at least 3 characters) when updating a finalized month.'
        );
      }

      const nowIso = new Date().toISOString();
      const existingPeriodData = periodSnap.exists()
        ? (periodSnap.data() as Record<string, unknown>)
        : undefined;

      await commitBatchOpsInChunks([
        (b) =>
          b.set(
            periodRef,
            buildNormalizedPeriodPayload(
              monthKey,
              {
                rewardsPublished,
                announcementDate,
                rewardNote,
                rewards,
                lastSyncedAt: existingPeriodData
                  ? String(existingPeriodData.lastSyncedAt || nowIso)
                  : nowIso,
              },
              existingPeriodData
            )
          ),
      ]);

      if (isFinalized) {
        activeStepPath = `leaderboardWinners/${monthKey}`;
        const winSnap = await getDocs(
          query(collection(db, 'leaderboardWinners'), where('monthKey', '==', monthKey))
        );
        const winnerOps: BatchOp[] = [];
        for (const wDoc of winSnap.docs) {
          const wData = wDoc.data() as Record<string, unknown>;
          const winnerId = wDoc.id;
          const r = Number(wData.rank);
          const slot = rewards[r - 1];
          const prizeTitle = slot && slot.enabled ? slot.prizeTitle : '';
          const prizeDescription = slot && slot.enabled ? slot.prizeDescription : '';
          const monetaryValue = slot && slot.enabled ? slot.monetaryValue : 0;
          const winUserId = sanitizeFirestoreId(wData.userId, '');
          if (!winUserId) continue;

          winnerOps.push((b) =>
            b.set(
              doc(db, 'leaderboardWinners', winnerId),
              buildNormalizedWinnerPayload(
                {
                  winnerId,
                  monthKey,
                  rank: r,
                  userId: winUserId,
                  displayName: String(wData.displayName || 'Member'),
                  photoAssetId: wData.photoAssetId,
                  eligibleEarnings: Number(wData.eligibleEarnings || 1),
                  approvedTaskCount: Number(wData.approvedTaskCount || 1),
                  reachedAtMs: Number(wData.reachedAtMs || 0),
                  prizeTitle,
                  prizeDescription,
                  monetaryValue,
                  rewardStatus: wData.rewardStatus,
                  deliveredAt: wData.deliveredAt,
                },
                wData
              )
            )
          );
        }
        if (winnerOps.length > 0) {
          await commitBatchOpsInChunks(winnerOps);
        }
      }

      return { ok: true } as unknown as T;
    } catch (err) {
      wrapPermError(err, OperationType.WRITE, activeStepPath);
    }
  }

  // 20B. Main Admin: POST /api/admin/leaderboard/recalculate
  if (method === 'POST' && path === '/api/admin/leaderboard/recalculate') {
    const monthKey = typeof body.monthKey === 'string' ? body.monthKey.trim() : '';
    if (!isValidMonthKey(monthKey)) {
      throw new Error('Valid month key (YYYY-MM) is required.');
    }

    const silentAutoSync = Boolean(body.silentAutoSync);
    const confirmFinalizedOverride = Boolean(body.confirmFinalizedOverride);
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 300) : '';

    let activeStepPath = `leaderboardPeriods/${monthKey}`;
    try {
      const periodRef = doc(db, 'leaderboardPeriods', monthKey);
      const periodSnap = await getDoc(periodRef);
      const existingPeriodData = periodSnap.exists()
        ? (periodSnap.data() as Record<string, unknown>)
        : undefined;
      const isFinalized = existingPeriodData?.status === 'finalized';

      if (isFinalized && silentAutoSync) {
        return { ok: true, skippedFinalized: true } as unknown as T;
      }
      if (isFinalized && !confirmFinalizedOverride) {
        throw new Error(
          'This month is finalized. Explicit confirmation and reason are required to recalculate a finalized month.'
        );
      }
      if (isFinalized && reason.length < 5) {
        throw new Error(
          'Please provide a reason (at least 5 characters) when recalculating a finalized month.'
        );
      }

      activeStepPath = 'transactions';
      const txSnap = await getDocs(collection(db, 'transactions'));
      activeStepPath = 'users';
      const userSnap = await getDocs(collection(db, 'users'));
      activeStepPath = `monthlyMemberEarnings/${monthKey}`;
      const existingEntriesSnap = await getDocs(
        query(collection(db, 'monthlyMemberEarnings'), where('monthKey', '==', monthKey))
      );

      const computed = computeMonthlyLeaderboardFromTransactions(
        monthKey,
        txSnap.docs.map((d) => d.data() as WalletTransaction),
        userSnap.docs.map((d) => d.data() as UserProfile)
      );

      const existingByEntryId = new Map<string, Record<string, unknown>>();
      for (const d of existingEntriesSnap.docs) {
        if (VALID_ID_REGEX.test(d.id) && d.id.length <= 128) {
          existingByEntryId.set(d.id, d.data() as Record<string, unknown>);
        }
      }

      const activeEntryIds = new Set<string>();
      const monthlyOps: BatchOp[] = [];
      let changedCount = 0;

      for (const stat of computed.allMemberStats) {
        const entryId = buildMonthlyEntryId(monthKey, stat.userId);
        if (entryId.length > 128 || !VALID_ID_REGEX.test(entryId)) continue;
        activeEntryIds.add(entryId);
        const prev = existingByEntryId.get(entryId);
        const entryRef = doc(db, 'monthlyMemberEarnings', entryId);

        if (prev) {
          const unchanged =
            Number(prev.eligibleEarnings) === stat.eligibleEarnings &&
            Number(prev.approvedTaskCount) === stat.approvedTaskCount &&
            Number(prev.reachedAtMs) === stat.reachedAtMs &&
            prev.displayName === stat.displayName &&
            sanitizeFirestoreId(prev.photoAssetId, '') === stat.photoAssetId &&
            prev.isEligibleMember === true;
          if (!unchanged) {
            changedCount++;
            monthlyOps.push((b) =>
              b.set(
                entryRef,
                buildNormalizedMonthlyEarningPayload(
                  {
                    entryId,
                    monthKey,
                    userId: stat.userId,
                    displayName: stat.displayName,
                    photoAssetId: stat.photoAssetId,
                    isEligibleMember: true,
                    eligibleEarnings: stat.eligibleEarnings,
                    approvedTaskCount: stat.approvedTaskCount,
                    reachedAtMs: stat.reachedAtMs,
                    lastTransactionId: stat.lastTransactionId,
                    lastSubmissionId: stat.lastSubmissionId,
                  },
                  prev
                )
              )
            );
          }
        } else {
          changedCount++;
          monthlyOps.push((b) =>
            b.set(
              entryRef,
              buildNormalizedMonthlyEarningPayload({
                entryId,
                monthKey,
                userId: stat.userId,
                displayName: stat.displayName,
                photoAssetId: stat.photoAssetId,
                isEligibleMember: true,
                eligibleEarnings: stat.eligibleEarnings,
                approvedTaskCount: stat.approvedTaskCount,
                reachedAtMs: stat.reachedAtMs,
                lastTransactionId: stat.lastTransactionId,
                lastSubmissionId: stat.lastSubmissionId,
              })
            )
          );
        }
      }

      for (const [entryId, prev] of existingByEntryId.entries()) {
        if (!activeEntryIds.has(entryId) && Number(prev.eligibleEarnings || 0) > 0) {
          const fallbackUid =
            sanitizeFirestoreId(prev.userId, '') ||
            (entryId.startsWith(`${monthKey}_`)
              ? sanitizeFirestoreId(entryId.slice(monthKey.length + 1), '')
              : '');
          if (!fallbackUid || buildMonthlyEntryId(monthKey, fallbackUid) !== entryId) continue;

          changedCount++;
          monthlyOps.push((b) =>
            b.set(
              doc(db, 'monthlyMemberEarnings', entryId),
              buildNormalizedMonthlyEarningPayload(
                {
                  entryId,
                  monthKey,
                  userId: fallbackUid,
                  displayName: String(prev.displayName || 'Member'),
                  photoAssetId: prev.photoAssetId,
                  isEligibleMember: false,
                  eligibleEarnings: 0,
                  approvedTaskCount: 0,
                  reachedAtMs: 0,
                  lastTransactionId: 'admin_sync',
                  lastSubmissionId: '',
                },
                prev
              )
            )
          );
        }
      }

      if (monthlyOps.length > 0) {
        activeStepPath = `monthlyMemberEarnings/${monthKey}`;
        await commitBatchOpsInChunks(monthlyOps);
      }

      const nowIso = new Date().toISOString();
      const rewards = existingPeriodData
        ? normalizeRewardConfigs(existingPeriodData.rewards)
        : createEmptyRewardConfigs();

      if (!silentAutoSync) {
        activeStepPath = `leaderboardPeriods/${monthKey}`;
        await commitBatchOpsInChunks([
          (b) =>
            b.set(
              periodRef,
              buildNormalizedPeriodPayload(
                monthKey,
                {
                  winnerCount: isFinalized
                    ? computed.top10.length
                    : Number(existingPeriodData?.winnerCount || 0),
                  lastSyncedAt: nowIso,
                  rewards,
                },
                existingPeriodData
              )
            ),
        ]);
      }

      if (isFinalized && confirmFinalizedOverride) {
        activeStepPath = `leaderboardWinners/${monthKey}`;
        const winSnap = await getDocs(
          query(collection(db, 'leaderboardWinners'), where('monthKey', '==', monthKey))
        );
        activeStepPath = `leaderboardAdminNotes/${monthKey}`;
        const noteSnap = await getDocs(
          query(collection(db, 'leaderboardAdminNotes'), where('monthKey', '==', monthKey))
        );

        const winById = new Map(
          winSnap.docs.map((w) => [w.id, w.data() as Record<string, unknown>])
        );
        const noteById = new Map(
          noteSnap.docs.map((n) => [n.id, n.data() as Record<string, unknown>])
        );

        const winnerOps: BatchOp[] = [];
        const noteOps: BatchOp[] = [];

        for (const row of computed.top10) {
          const winnerId = buildWinnerDocId(monthKey, row.rank);
          const slot = rewards[row.rank - 1];
          const prevWin = winById.get(winnerId);
          const prevNote = noteById.get(winnerId);
          const sameWinner = prevWin && prevWin.userId === row.userId;

          winnerOps.push((b) =>
            b.set(
              doc(db, 'leaderboardWinners', winnerId),
              buildNormalizedWinnerPayload(
                {
                  winnerId,
                  monthKey,
                  rank: row.rank,
                  userId: row.userId,
                  displayName: row.displayName,
                  photoAssetId: row.photoAssetId,
                  eligibleEarnings: row.eligibleEarnings,
                  approvedTaskCount: row.approvedTaskCount,
                  reachedAtMs: row.reachedAtMs,
                  prizeTitle: slot && slot.enabled ? slot.prizeTitle : '',
                  prizeDescription: slot && slot.enabled ? slot.prizeDescription : '',
                  monetaryValue: slot && slot.enabled ? slot.monetaryValue : 0,
                  rewardStatus: sameWinner ? prevWin.rewardStatus : 'pending',
                  deliveredAt: sameWinner ? prevWin.deliveredAt : '',
                },
                prevWin
              )
            )
          );

          noteOps.push((b) =>
            b.set(
              doc(db, 'leaderboardAdminNotes', winnerId),
              buildNormalizedAdminNotePayload(
                {
                  winnerId,
                  monthKey,
                  rank: row.rank,
                  userId: row.userId,
                  memberId: row.memberId,
                  adminNote: prevNote && prevNote.userId === row.userId ? prevNote.adminNote : '',
                  updatedBy: uid,
                },
                prevNote
              )
            )
          );
        }

        for (let r = computed.top10.length + 1; r <= 10; r++) {
          const staleId = buildWinnerDocId(monthKey, r);
          if (winById.has(staleId)) {
            winnerOps.push((b) => b.delete(doc(db, 'leaderboardWinners', staleId)));
          }
          if (noteById.has(staleId)) {
            noteOps.push((b) => b.delete(doc(db, 'leaderboardAdminNotes', staleId)));
          }
        }

        if (winnerOps.length > 0) {
          activeStepPath = `leaderboardWinners/${monthKey}`;
          await commitBatchOpsInChunks(winnerOps);
        }
        if (noteOps.length > 0) {
          activeStepPath = `leaderboardAdminNotes/${monthKey}`;
          await commitBatchOpsInChunks(noteOps);
        }
      }

      return {
        ok: true,
        changedCount,
        eligibleMemberCount: computed.allMemberStats.length,
      } as unknown as T;
    } catch (err) {
      wrapPermError(err, OperationType.WRITE, activeStepPath);
    }
  }

  // 20C. Main Admin: POST /api/admin/leaderboard/reverse-earning
  if (method === 'POST' && path === '/api/admin/leaderboard/reverse-earning') {
    const transactionId =
      typeof body.transactionId === 'string' ? body.transactionId.trim() : '';
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 300) : '';
    const confirmFinalizedOverride = Boolean(body.confirmFinalizedOverride);

    if (!VALID_ID_REGEX.test(transactionId)) {
      throw new Error('Valid transaction ID is required.');
    }
    if (reason.length < 5) {
      throw new Error(
        'Please provide a clear reversal reason (at least 5 characters) for the audit log.'
      );
    }

    try {
      const targetTxSnap = await getDoc(doc(db, 'transactions', transactionId));
      if (!targetTxSnap.exists()) {
        throw new Error('Target earning transaction not found.');
      }
      const targetTxData = targetTxSnap.data() as WalletTransaction;
      if (
        (targetTxData.type !== 'task_reward' && targetTxData.type !== 'custom_task_reward') ||
        targetTxData.direction !== 'credit'
      ) {
        throw new Error('Only approved task reward credits can be reversed.');
      }

      const refId = String(targetTxData.referenceId);
      const reversalTxId = `tx_reversal_${refId}`;
      const existingReversalSnap = await getDoc(doc(db, 'transactions', reversalTxId));
      if (existingReversalSnap.exists()) {
        throw new Error('This earning transaction has already been reversed.');
      }

      const txMs =
        extractTimestampMs(targetTxData.approvedAt) ||
        extractTimestampMs(targetTxData.createdAt);
      const monthKey = getDhakaMonthKey(txMs);
      const periodRef = doc(db, 'leaderboardPeriods', monthKey);
      const periodSnap = await getDoc(periodRef);
      const isFinalized = periodSnap.exists() && periodSnap.data().status === 'finalized';

      if (isFinalized && !confirmFinalizedOverride) {
        throw new Error(
          `Month ${monthKey} is finalized. Confirm finalized month override to reverse this earning.`
        );
      }

      const memberUid = String(targetTxData.userId);
      const amount = Number(targetTxData.amount);
      const [walletSnap, profileSnap] = await Promise.all([
        getDoc(doc(db, 'wallets', memberUid)),
        getDoc(doc(db, 'users', memberUid)),
      ]);

      if (!walletSnap.exists()) {
        throw new Error('Member wallet not found.');
      }
      const prevAvail = Number(walletSnap.data().availableBalance || 0);
      if (prevAvail < amount) {
        throw new Error(
          `Cannot deduct ৳${amount} automatically because member currently has only ৳${prevAvail} available wallet balance.`
        );
      }

      const nowIso = new Date().toISOString();
      const revBatch = writeBatch(db);

      revBatch.update(doc(db, 'wallets', memberUid), {
        availableBalance: prevAvail - amount,
        totalEarnings: Math.max(0, Number(walletSnap.data().totalEarnings || 0) - amount),
        updatedAt: serverTimestamp(),
      });
      revBatch.set(doc(db, 'transactions', reversalTxId), {
        transactionId: reversalTxId,
        userId: memberUid,
        memberId: String(targetTxData.memberId),
        type: 'earning_reversal',
        amount,
        feeAmount: 0,
        netAmount: amount,
        direction: 'debit',
        description: `Admin reversed task earning (${
          targetTxData.taskName || refId
        }): -৳${amount} · Reason: ${reason}`.slice(0, 900),
        referenceId: refId,
        taskName: String(targetTxData.taskName || ''),
        submissionId: String(targetTxData.submissionId || refId),
        approvedAt: nowIso,
        createdAt: serverTimestamp(),
      });

      if (profileSnap.exists()) {
        const pData = profileSnap.data();
        revBatch.update(doc(db, 'users', memberUid), {
          completedTasksCount: Math.max(0, Number(pData.completedTasksCount || 0) - 1),
          totalEarnings: Math.max(0, Number(pData.totalEarnings || 0) - amount),
          updatedAt: serverTimestamp(),
        });
      }

      await revBatch.commit();

      // Immediately recalculate the affected member's monthly leaderboard entry
      const entryId = buildMonthlyEntryId(monthKey, memberUid);
      const [txSnap, userSnap, existingEntrySnap] = await Promise.all([
        getDocs(collection(db, 'transactions')),
        getDocs(collection(db, 'users')),
        getDoc(doc(db, 'monthlyMemberEarnings', entryId)),
      ]);

      const computed = computeMonthlyLeaderboardFromTransactions(
        monthKey,
        txSnap.docs.map((d) => d.data() as WalletTransaction),
        userSnap.docs.map((d) => d.data() as UserProfile)
      );
      const updatedStat = computed.allMemberStats.find((s) => s.userId === memberUid);
      const syncOps: BatchOp[] = [];

      if (existingEntrySnap.exists() && entryId.length <= 128) {
        const prevEntry = existingEntrySnap.data() as Record<string, unknown>;
        syncOps.push((b) =>
          b.set(
            doc(db, 'monthlyMemberEarnings', entryId),
            buildNormalizedMonthlyEarningPayload(
              {
                entryId,
                monthKey,
                userId: memberUid,
                displayName: updatedStat
                  ? updatedStat.displayName
                  : String(prevEntry.displayName || 'Member'),
                photoAssetId: updatedStat ? updatedStat.photoAssetId : prevEntry.photoAssetId,
                isEligibleMember: Boolean(updatedStat),
                eligibleEarnings: updatedStat ? updatedStat.eligibleEarnings : 0,
                approvedTaskCount: updatedStat ? updatedStat.approvedTaskCount : 0,
                reachedAtMs: updatedStat ? updatedStat.reachedAtMs : 0,
                lastTransactionId: updatedStat ? updatedStat.lastTransactionId : reversalTxId,
                lastSubmissionId: updatedStat ? updatedStat.lastSubmissionId : refId,
              },
              prevEntry
            )
          )
        );
      }

      if (isFinalized && confirmFinalizedOverride && periodSnap.exists()) {
        const existingPeriodData = periodSnap.data() as Record<string, unknown>;
        const rewards = normalizeRewardConfigs(existingPeriodData.rewards);
        const [winSnap, noteSnap] = await Promise.all([
          getDocs(query(collection(db, 'leaderboardWinners'), where('monthKey', '==', monthKey))),
          getDocs(query(collection(db, 'leaderboardAdminNotes'), where('monthKey', '==', monthKey))),
        ]);
        const winById = new Map(
          winSnap.docs.map((w) => [w.id, w.data() as Record<string, unknown>])
        );
        const noteById = new Map(
          noteSnap.docs.map((n) => [n.id, n.data() as Record<string, unknown>])
        );

        syncOps.push((b) =>
          b.set(
            periodRef,
            buildNormalizedPeriodPayload(
              monthKey,
              {
                winnerCount: computed.top10.length,
                lastSyncedAt: nowIso,
                rewards,
              },
              existingPeriodData
            )
          )
        );

        for (const row of computed.top10) {
          const winnerId = buildWinnerDocId(monthKey, row.rank);
          const slot = rewards[row.rank - 1];
          const prevWin = winById.get(winnerId);
          const prevNote = noteById.get(winnerId);
          const sameWinner = prevWin && prevWin.userId === row.userId;

          syncOps.push((b) =>
            b.set(
              doc(db, 'leaderboardWinners', winnerId),
              buildNormalizedWinnerPayload(
                {
                  winnerId,
                  monthKey,
                  rank: row.rank,
                  userId: row.userId,
                  displayName: row.displayName,
                  photoAssetId: row.photoAssetId,
                  eligibleEarnings: row.eligibleEarnings,
                  approvedTaskCount: row.approvedTaskCount,
                  reachedAtMs: row.reachedAtMs,
                  prizeTitle: slot && slot.enabled ? slot.prizeTitle : '',
                  prizeDescription: slot && slot.enabled ? slot.prizeDescription : '',
                  monetaryValue: slot && slot.enabled ? slot.monetaryValue : 0,
                  rewardStatus: sameWinner ? prevWin.rewardStatus : 'pending',
                  deliveredAt: sameWinner ? prevWin.deliveredAt : '',
                },
                prevWin
              )
            )
          );

          syncOps.push((b) =>
            b.set(
              doc(db, 'leaderboardAdminNotes', winnerId),
              buildNormalizedAdminNotePayload(
                {
                  winnerId,
                  monthKey,
                  rank: row.rank,
                  userId: row.userId,
                  memberId: row.memberId,
                  adminNote: prevNote && prevNote.userId === row.userId ? prevNote.adminNote : '',
                  updatedBy: uid,
                },
                prevNote
              )
            )
          );
        }

        for (let r = computed.top10.length + 1; r <= 10; r++) {
          const staleId = buildWinnerDocId(monthKey, r);
          if (winById.has(staleId)) {
            syncOps.push((b) => b.delete(doc(db, 'leaderboardWinners', staleId)));
          }
          if (noteById.has(staleId)) {
            syncOps.push((b) => b.delete(doc(db, 'leaderboardAdminNotes', staleId)));
          }
        }
      }

      if (syncOps.length > 0) {
        await commitBatchOpsInChunks(syncOps);
      }

      return { ok: true, reversalTransactionId: reversalTxId, monthKey } as unknown as T;
    } catch (err) {
      wrapPermError(err, OperationType.WRITE, `transactions/${transactionId}`);
    }
  }

  async function creditFinalizedWinnersListClient(
    targetMonthKey: string,
    winnersToCredit: Array<{
      winnerId: string;
      rank: number;
      userId: string;
      memberId?: string;
      rewardStatus?: string;
      monetaryValue?: number;
    }>,
    rewards: LeaderboardRankRewardConfig[],
    nowIso: string,
    onStepPath?: (path: string) => void
  ): Promise<{
    creditedCount: number;
    totalCreditedBdt: number;
    failedWinners: Array<{ rank: number; winnerId: string; userId: string; error: string }>;
    stepPath: string;
  }> {
    const bounds = getDhakaMonthBounds(targetMonthKey);
    let creditedCount = 0;
    let totalCreditedBdt = 0;
    let stepPath = `leaderboardWinners/${targetMonthKey}`;
    const failedWinners: Array<{ rank: number; winnerId: string; userId: string; error: string }> = [];

    const eligible = winnersToCredit
      .filter((row) => {
        if (!row.winnerId || !VALID_ID_REGEX.test(row.winnerId)) return false;
        if (row.rewardStatus === 'cancelled' || row.rewardStatus === 'awarded') return false;
        const effReward = getEffectiveBest10RankReward(row.rank, rewards);
        const storedAmt = Number(row.monetaryValue || 0);
        const rewardAmount =
          storedAmt > 0 ? Math.round(storedAmt) : Math.round(effReward.amount);
        if (rewardAmount <= 0) return false;
        const rewardTxId = buildLeaderboardRewardTxId(targetMonthKey, row.userId);
        return VALID_ID_REGEX.test(rewardTxId) && rewardTxId.length <= 128;
      })
      .sort((a, b) => a.rank - b.rank);

    const creditSingleWinner = async (row: (typeof eligible)[number]) => {
      const winnerId = row.winnerId;
      const effReward = getEffectiveBest10RankReward(row.rank, rewards);
      const storedAmt = Number(row.monetaryValue || 0);
      const rewardAmount =
        storedAmt > 0 ? Math.round(storedAmt) : Math.round(effReward.amount);
      const rewardTxId = buildLeaderboardRewardTxId(targetMonthKey, row.userId);

      const currentPath = `wallets/${row.userId} (tx ${rewardTxId})`;
      stepPath = currentPath;
      onStepPath?.(currentPath);

      try {
        const didCredit = await runTransaction(db, async (tx) => {
          const txRef = doc(db, 'transactions', rewardTxId);
          const winRef = doc(db, 'leaderboardWinners', winnerId);
          const walletRef = doc(db, 'wallets', row.userId);
          const userRef = doc(db, 'users', row.userId);
          const notifId = `notif_lb_${targetMonthKey}_${row.userId}`.slice(0, 128);
          const notifRef = doc(db, 'notifications', notifId);

          const [txDocSnap, winDocSnap, walletDocSnap, userDocSnap, notifDocSnap] = await Promise.all([
            tx.get(txRef),
            tx.get(winRef),
            tx.get(walletRef),
            tx.get(userRef),
            tx.get(notifRef),
          ]);

          if (txDocSnap.exists()) {
            if (winDocSnap.exists() && winDocSnap.data().rewardStatus !== 'awarded') {
              tx.update(winRef, {
                rewardStatus: 'awarded',
                deliveredAt: String(winDocSnap.data().deliveredAt || nowIso),
                updatedAt: serverTimestamp(),
              });
            }
            return false;
          }

          if (winDocSnap.exists()) {
            const st = winDocSnap.data().rewardStatus;
            if (st === 'cancelled' || st === 'awarded') return false;
          }

          const safeMemberId = sanitizeMemberCode(
            userDocSnap.exists() ? userDocSnap.data().memberId : row.memberId
          );

          if (walletDocSnap.exists()) {
            const wData = walletDocSnap.data();
            tx.update(walletRef, {
              availableBalance: Number(wData.availableBalance || 0) + rewardAmount,
              totalEarnings: Number(wData.totalEarnings || 0) + rewardAmount,
              lastCreditedSubmissionId: winnerId,
              updatedAt: serverTimestamp(),
            });
          } else {
            tx.set(walletRef, {
              userId: row.userId,
              memberId: safeMemberId,
              availableBalance: rewardAmount,
              totalEarnings: rewardAmount,
              totalWithdrawals: 0,
              totalWithdrawalFees: 0,
              reservedWithdrawals: 0,
              lastWithdrawalId: '',
              lastCreditedSubmissionId: winnerId,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
          }

          if (userDocSnap.exists()) {
            const uData = userDocSnap.data();
            tx.update(userRef, {
              totalEarnings: Number(uData.totalEarnings || 0) + rewardAmount,
              updatedAt: serverTimestamp(),
            });
          }

          tx.set(txRef, {
            transactionId: rewardTxId,
            userId: row.userId,
            memberId: safeMemberId,
            type: 'leaderboard_reward',
            amount: rewardAmount,
            feeAmount: 0,
            netAmount: rewardAmount,
            direction: 'credit',
            description: `${bounds.monthLabel} Best 10 Rank #${row.rank} Reward Credited (৳${rewardAmount})`.slice(
              0,
              240
            ),
            referenceId: winnerId,
            taskCode: targetMonthKey,
            taskName: `${bounds.monthLabel} Best 10 #${row.rank}`,
            submissionId: winnerId,
            approvedAt: nowIso,
            createdAt: serverTimestamp(),
          });

          if (winDocSnap.exists()) {
            tx.update(winRef, {
              rewardStatus: 'awarded',
              deliveredAt: nowIso,
              monetaryValue: rewardAmount,
              prizeTitle: effReward.title,
              prizeDescription: effReward.description,
              updatedAt: serverTimestamp(),
            });
          }

          if (!notifDocSnap.exists() && VALID_ID_REGEX.test(notifId)) {
            tx.set(notifRef, {
              notificationId: notifId,
              userId: row.userId,
              type: 'leaderboard_reward',
              title: `Best 10 Rank #${row.rank} Reward Credited!`,
              message: `Congratulations! You finished Rank #${row.rank} in ${bounds.monthLabel} Best 10 and ৳${rewardAmount} has been automatically added to your wallet.`,
              referenceId: winnerId,
              isRead: false,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
          }

          return true;
        });

        if (didCredit) {
          creditedCount += 1;
          totalCreditedBdt += rewardAmount;
        }
      } catch (err) {
        failedWinners.push({
          rank: row.rank,
          winnerId,
          userId: row.userId,
          error: err instanceof Error ? err.message : 'Failed to credit winner wallet',
        });
      }
    };

    const CONCURRENCY = 5;
    for (let i = 0; i < eligible.length; i += CONCURRENCY) {
      await Promise.all(eligible.slice(i, i + CONCURRENCY).map(creditSingleWinner));
    }

    return { creditedCount, totalCreditedBdt, failedWinners, stepPath };
  }

  async function finalizeAndCreditMonthClient(
    targetMonthKey: string,
    adminUid: string,
    txDocsList: WalletTransaction[],
    userDocsList: UserProfile[],
    onStepPath?: (path: string) => void
  ): Promise<{
    winnerCount: number;
    creditedCount: number;
    totalCreditedBdt: number;
    failedWinners: Array<{ rank: number; winnerId: string; userId: string; error: string }>;
  }> {
    const periodRef = doc(db, 'leaderboardPeriods', targetMonthKey);
    onStepPath?.(`leaderboardPeriods/${targetMonthKey}`);
    const periodSnap = await getDoc(periodRef);

    onStepPath?.(`monthlyMemberEarnings/${targetMonthKey}`);
    const existingEntriesSnap = await getDocs(
      query(collection(db, 'monthlyMemberEarnings'), where('monthKey', '==', targetMonthKey))
    );

    onStepPath?.(`leaderboardWinners/${targetMonthKey}`);
    const winSnap = await getDocs(
      query(collection(db, 'leaderboardWinners'), where('monthKey', '==', targetMonthKey))
    );

    onStepPath?.(`leaderboardAdminNotes/${targetMonthKey}`);
    const noteSnap = await getDocs(
      query(collection(db, 'leaderboardAdminNotes'), where('monthKey', '==', targetMonthKey))
    );

    const computed = computeMonthlyLeaderboardFromTransactions(
      targetMonthKey,
      txDocsList,
      userDocsList
    );

    const existingPeriodData = periodSnap.exists()
      ? (periodSnap.data() as Record<string, unknown>)
      : undefined;
    const rewards = existingPeriodData
      ? normalizeRewardConfigs(existingPeriodData.rewards)
      : createEmptyRewardConfigs();
    const nowIso = new Date().toISOString();

    const monthlyOps: BatchOp[] = [];
    const existingByEntryId = new Map<string, Record<string, unknown>>();
    for (const d of existingEntriesSnap.docs) {
      if (VALID_ID_REGEX.test(d.id) && d.id.length <= 128) {
        existingByEntryId.set(d.id, d.data() as Record<string, unknown>);
      }
    }

    const activeEntryIds = new Set<string>();
    for (const stat of computed.allMemberStats) {
      const entryId = buildMonthlyEntryId(targetMonthKey, stat.userId);
      if (entryId.length > 128 || !VALID_ID_REGEX.test(entryId)) continue;
      activeEntryIds.add(entryId);
      const prev = existingByEntryId.get(entryId);
      const unchanged =
        prev &&
        Number(prev.eligibleEarnings) === stat.eligibleEarnings &&
        Number(prev.approvedTaskCount) === stat.approvedTaskCount &&
        Number(prev.reachedAtMs) === stat.reachedAtMs &&
        prev.displayName === stat.displayName &&
        sanitizeFirestoreId(prev.photoAssetId, '') === stat.photoAssetId &&
        prev.isEligibleMember === true;
      if (!unchanged) {
        monthlyOps.push((b) =>
          b.set(
            doc(db, 'monthlyMemberEarnings', entryId),
            buildNormalizedMonthlyEarningPayload(
              {
                entryId,
                monthKey: targetMonthKey,
                userId: stat.userId,
                displayName: stat.displayName,
                photoAssetId: stat.photoAssetId,
                isEligibleMember: true,
                eligibleEarnings: stat.eligibleEarnings,
                approvedTaskCount: stat.approvedTaskCount,
                reachedAtMs: stat.reachedAtMs,
                lastTransactionId: stat.lastTransactionId,
                lastSubmissionId: stat.lastSubmissionId,
              },
              prev
            )
          )
        );
      }
    }
    for (const [entryId, prev] of existingByEntryId.entries()) {
      if (!activeEntryIds.has(entryId) && Number(prev.eligibleEarnings || 0) > 0) {
        const fallbackUid =
          sanitizeFirestoreId(prev.userId, '') ||
          (entryId.startsWith(`${targetMonthKey}_`)
            ? sanitizeFirestoreId(entryId.slice(targetMonthKey.length + 1), '')
            : '');
        if (!fallbackUid || buildMonthlyEntryId(targetMonthKey, fallbackUid) !== entryId) continue;

        monthlyOps.push((b) =>
          b.set(
            doc(db, 'monthlyMemberEarnings', entryId),
            buildNormalizedMonthlyEarningPayload(
              {
                entryId,
                monthKey: targetMonthKey,
                userId: fallbackUid,
                displayName: String(prev.displayName || 'Member'),
                photoAssetId: prev.photoAssetId,
                isEligibleMember: false,
                eligibleEarnings: 0,
                approvedTaskCount: 0,
                reachedAtMs: 0,
                lastTransactionId: 'admin_sync',
                lastSubmissionId: '',
              },
              prev
            )
          )
        );
      }
    }

    if (monthlyOps.length > 0) {
      onStepPath?.(`monthlyMemberEarnings/${targetMonthKey}`);
      await commitBatchOpsInChunks(monthlyOps);
    }

    const periodAndWinnerOps: BatchOp[] = [];
    const noteOps: BatchOp[] = [];

    periodAndWinnerOps.push((b) =>
      b.set(
        periodRef,
        buildNormalizedPeriodPayload(
          targetMonthKey,
          {
            status: 'finalized',
            rewardsPublished: existingPeriodData ? Boolean(existingPeriodData.rewardsPublished ?? true) : true,
            rewards,
            finalizedAt:
              existingPeriodData?.status === 'finalized' &&
              typeof existingPeriodData.finalizedAt === 'string' &&
              existingPeriodData.finalizedAt
                ? existingPeriodData.finalizedAt
                : nowIso,
            finalizedBy:
              existingPeriodData?.status === 'finalized' &&
              typeof existingPeriodData.finalizedBy === 'string' &&
              existingPeriodData.finalizedBy
                ? existingPeriodData.finalizedBy
                : adminUid,
            winnerCount: computed.top10.length,
            lastSyncedAt: nowIso,
          },
          existingPeriodData
        )
      )
    );

    const winById = new Map(
      winSnap.docs.map((w) => [w.id, w.data() as Record<string, unknown>])
    );
    const noteById = new Map(
      noteSnap.docs.map((n) => [n.id, n.data() as Record<string, unknown>])
    );

    for (const row of computed.top10) {
      const winnerId = buildWinnerDocId(targetMonthKey, row.rank);
      const effReward = getEffectiveBest10RankReward(row.rank, rewards);
      const prevWin = winById.get(winnerId);
      const prevNote = noteById.get(winnerId);
      const sameWinner = prevWin && prevWin.userId === row.userId;

      periodAndWinnerOps.push((b) =>
        b.set(
          doc(db, 'leaderboardWinners', winnerId),
          buildNormalizedWinnerPayload(
            {
              winnerId,
              monthKey: targetMonthKey,
              rank: row.rank,
              userId: row.userId,
              displayName: row.displayName,
              photoAssetId: row.photoAssetId,
              eligibleEarnings: row.eligibleEarnings,
              approvedTaskCount: row.approvedTaskCount,
              reachedAtMs: row.reachedAtMs,
              prizeTitle: effReward.title,
              prizeDescription: effReward.description,
              monetaryValue: effReward.amount,
              rewardStatus: sameWinner ? prevWin.rewardStatus : 'pending',
              deliveredAt: sameWinner ? prevWin.deliveredAt : '',
            },
            prevWin
          )
        )
      );

      noteOps.push((b) =>
        b.set(
          doc(db, 'leaderboardAdminNotes', winnerId),
          buildNormalizedAdminNotePayload(
            {
              winnerId,
              monthKey: targetMonthKey,
              rank: row.rank,
              userId: row.userId,
              memberId: row.memberId,
              adminNote: prevNote && prevNote.userId === row.userId ? prevNote.adminNote : '',
              updatedBy: adminUid,
            },
            prevNote
          )
        )
      );
    }

    for (let r = computed.top10.length + 1; r <= 10; r++) {
      const staleId = buildWinnerDocId(targetMonthKey, r);
      if (winById.has(staleId)) {
        periodAndWinnerOps.push((b) => b.delete(doc(db, 'leaderboardWinners', staleId)));
      }
      if (noteById.has(staleId)) {
        noteOps.push((b) => b.delete(doc(db, 'leaderboardAdminNotes', staleId)));
      }
    }

    onStepPath?.(`leaderboardPeriods/${targetMonthKey}`);
    await commitBatchOpsInChunks(periodAndWinnerOps);

    if (noteOps.length > 0) {
      onStepPath?.(`leaderboardAdminNotes/${targetMonthKey}`);
      await commitBatchOpsInChunks(noteOps);
    }

    onStepPath?.(`wallets/${targetMonthKey}`);
    const creditRes = await creditFinalizedWinnersListClient(
      targetMonthKey,
      computed.top10.map((row) => ({
        winnerId: buildWinnerDocId(targetMonthKey, row.rank),
        rank: row.rank,
        userId: row.userId,
        memberId: row.memberId,
      })),
      rewards,
      nowIso,
      onStepPath
    );

    return {
      winnerCount: computed.top10.length,
      creditedCount: creditRes.creditedCount,
      totalCreditedBdt: creditRes.totalCreditedBdt,
      failedWinners: creditRes.failedWinners,
    };
  }

  // 20D. Main Admin: POST /api/admin/leaderboard/finalize
  if (method === 'POST' && path === '/api/admin/leaderboard/finalize') {
    const monthKey = typeof body.monthKey === 'string' ? body.monthKey.trim() : '';
    if (!isValidMonthKey(monthKey)) {
      throw new Error('Valid month key (YYYY-MM) is required.');
    }
    const confirmReFinalize = Boolean(body.confirmReFinalize);
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 300) : '';

    let activeStepPath = `leaderboardPeriods/${monthKey}`;
    try {
      const periodSnap = await getDoc(doc(db, 'leaderboardPeriods', monthKey));
      if (periodSnap.exists() && periodSnap.data().status === 'finalized' && !confirmReFinalize) {
        throw new Error(
          'This month is already finalized. Confirm re-finalization if you intend to refresh the archived snapshot.'
        );
      }
      if (periodSnap.exists() && periodSnap.data().status === 'finalized' && note.length < 3) {
        throw new Error(
          'Please provide a reason (at least 3 characters) when re-finalizing an archived month.'
        );
      }

      activeStepPath = 'transactions';
      const [txSnap, userSnap] = await Promise.all([
        getDocs(collection(db, 'transactions')),
        getDocs(collection(db, 'users')),
      ]);

      const result = await finalizeAndCreditMonthClient(
        monthKey,
        uid,
        txSnap.docs.map((d) => d.data() as WalletTransaction),
        userSnap.docs.map((d) => d.data() as UserProfile),
        (p) => {
          activeStepPath = p;
        }
      );

      return { ok: true, ...result } as unknown as T;
    } catch (err) {
      wrapPermError(err, OperationType.WRITE, activeStepPath);
    }
  }

  // 20F. Main Admin: POST /api/admin/leaderboard/auto-settle
  if (method === 'POST' && path === '/api/admin/leaderboard/auto-settle') {
    let activeStepPath = 'leaderboardPeriods';
    try {
      const endedMonths = getEndedDhakaMonthKeysToSettle(3);
      if (endedMonths.length === 0) {
        return {
          ok: true,
          settledMonths: [],
          totalCreditedCount: 0,
          totalCreditedBdt: 0,
          failedWinners: [],
        } as unknown as T;
      }

      const monthsNeedingFullFinalize: string[] = [];
      const finalizedMonthsNeedingCredit: Array<{
        monthKey: string;
        rewards: LeaderboardRankRewardConfig[];
        pendingWinners: Array<{
          winnerId: string;
          rank: number;
          userId: string;
          rewardStatus?: string;
          monetaryValue?: number;
        }>;
      }> = [];

      for (const mKey of endedMonths) {
        activeStepPath = `leaderboardPeriods/${mKey}`;
        const pSnap = await getDoc(doc(db, 'leaderboardPeriods', mKey));
        activeStepPath = `leaderboardWinners/${mKey}`;
        const wSnap = await getDocs(
          query(collection(db, 'leaderboardWinners'), where('monthKey', '==', mKey))
        );

        if (!pSnap.exists() || pSnap.data()?.status !== 'finalized') {
          monthsNeedingFullFinalize.push(mKey);
          continue;
        }

        const pData = pSnap.data() as Record<string, unknown>;
        const rewards = normalizeRewardConfigs(pData.rewards);
        const winnerCount = Number(pData.winnerCount ?? 0);

        if (wSnap.empty && winnerCount !== 0) {
          monthsNeedingFullFinalize.push(mKey);
          continue;
        }

        const pendingWinners = wSnap.docs
          .map((d) => {
            const wd = d.data() as Record<string, unknown>;
            return {
              winnerId: d.id,
              rank: Number(wd.rank || 0),
              userId: String(wd.userId || ''),
              rewardStatus: String(wd.rewardStatus || 'pending'),
              monetaryValue: Number(wd.monetaryValue || 0),
            };
          })
          .filter(
            (w) =>
              w.userId &&
              (w.rewardStatus === 'pending' || w.rewardStatus === 'approved') &&
              (w.monetaryValue > 0 || getEffectiveBest10RankReward(w.rank, rewards).amount > 0)
          )
          .sort((a, b) => a.rank - b.rank);

        if (pendingWinners.length > 0) {
          finalizedMonthsNeedingCredit.push({
            monthKey: mKey,
            rewards,
            pendingWinners,
          });
        }
      }

      if (monthsNeedingFullFinalize.length === 0 && finalizedMonthsNeedingCredit.length === 0) {
        return {
          ok: true,
          settledMonths: [],
          totalCreditedCount: 0,
          totalCreditedBdt: 0,
          failedWinners: [],
        } as unknown as T;
      }

      let totalCreditedCount = 0;
      let totalCreditedBdt = 0;
      const settledMonths: string[] = [];
      const allFailedWinners: Array<{
        rank: number;
        winnerId: string;
        userId: string;
        error: string;
      }> = [];

      if (monthsNeedingFullFinalize.length > 0) {
        activeStepPath = 'transactions';
        const txSnap = await getDocs(collection(db, 'transactions'));
        activeStepPath = 'users';
        const userSnap = await getDocs(collection(db, 'users'));
        const allTxs = txSnap.docs.map((d) => d.data() as WalletTransaction);
        const allUsers = userSnap.docs.map((d) => d.data() as UserProfile);

        for (const mKey of monthsNeedingFullFinalize) {
          const res = await finalizeAndCreditMonthClient(mKey, uid, allTxs, allUsers, (p) => {
            activeStepPath = p;
          });
          totalCreditedCount += res.creditedCount;
          totalCreditedBdt += res.totalCreditedBdt;
          if (res.failedWinners.length > 0) {
            allFailedWinners.push(...res.failedWinners);
          }
          settledMonths.push(mKey);
        }
      }

      if (finalizedMonthsNeedingCredit.length > 0) {
        const nowIso = new Date().toISOString();
        for (const item of finalizedMonthsNeedingCredit) {
          activeStepPath = `wallets/${item.monthKey}`;
          const creditRes = await creditFinalizedWinnersListClient(
            item.monthKey,
            item.pendingWinners,
            item.rewards,
            nowIso,
            (p) => {
              activeStepPath = p;
            }
          );
          totalCreditedCount += creditRes.creditedCount;
          totalCreditedBdt += creditRes.totalCreditedBdt;
          if (creditRes.failedWinners.length > 0) {
            allFailedWinners.push(...creditRes.failedWinners);
          }
          if (creditRes.creditedCount > 0 || creditRes.failedWinners.length === 0) {
            settledMonths.push(item.monthKey);
          }
        }
      }

      if (totalCreditedCount === 0 && allFailedWinners.length > 0) {
        const sample = allFailedWinners
          .slice(0, 3)
          .map((f) => `Rank #${f.rank}: ${f.error}`)
          .join(' | ');
        throw new Error(`Winner wallet crediting failed: ${sample}`);
      }

      return {
        ok: true,
        settledMonths,
        totalCreditedCount,
        totalCreditedBdt,
        failedWinners: allFailedWinners,
      } as unknown as T;
    } catch (err) {
      wrapPermError(err, OperationType.WRITE, activeStepPath);
    }
  }

  // 20G. Member Self-Claim for Finalized Uncredited Winner: POST /api/member/leaderboard/claim
  if (method === 'POST' && path === '/api/member/leaderboard/claim') {
    const rawMonth = typeof body.monthKey === 'string' ? body.monthKey.trim() : '';
    const monthKey = rawMonth || getPreviousDhakaMonthKey();
    if (!isValidMonthKey(monthKey)) {
      throw new Error('Valid month key (YYYY-MM) is required.');
    }
    if (monthKey < BEST10_AUTO_SETTLE_START_MONTH || monthKey >= getDhakaMonthKey()) {
      return { ok: true, eligible: false } as unknown as T;
    }

    try {
      const rewardTxId = buildLeaderboardRewardTxId(monthKey, uid);
      if (!VALID_ID_REGEX.test(rewardTxId) || rewardTxId.length > 128) {
        return { ok: true, eligible: false } as unknown as T;
      }

      const [periodSnap, existingTxSnap, winSnap] = await Promise.all([
        getDoc(doc(db, 'leaderboardPeriods', monthKey)),
        getDoc(doc(db, 'transactions', rewardTxId)),
        getDocs(query(collection(db, 'leaderboardWinners'), where('monthKey', '==', monthKey))),
      ]);

      if (!periodSnap.exists() || periodSnap.data()?.status !== 'finalized') {
        return { ok: true, eligible: false, reason: 'not_finalized' } as unknown as T;
      }
      if (existingTxSnap.exists()) {
        return { ok: true, alreadyClaimed: true } as unknown as T;
      }

      const myWinnerDoc = winSnap.docs.find((d) => d.data()?.userId === uid);
      if (!myWinnerDoc) {
        return { ok: true, eligible: false } as unknown as T;
      }
      const winnerId = myWinnerDoc.id;
      const nowIso = new Date().toISOString();
      const bounds = getDhakaMonthBounds(monthKey);

      const claimedAmount = await runTransaction(db, async (tx) => {
        const winRef = doc(db, 'leaderboardWinners', winnerId);
        const txRef = doc(db, 'transactions', rewardTxId);
        const walletRef = doc(db, 'wallets', uid);
        const userRef = doc(db, 'users', uid);

        const [wSnap, tSnap, walSnap, usrSnap] = await Promise.all([
          tx.get(winRef),
          tx.get(txRef),
          tx.get(walletRef),
          tx.get(userRef),
        ]);

        if (!wSnap.exists()) return 0;
        const wData = wSnap.data();
        if (wData.userId !== uid) return 0;
        if (wData.rewardStatus !== 'pending' && wData.rewardStatus !== 'approved') return 0;
        if (tSnap.exists()) return 0;

        const rank = Number(wData.rank || 0);
        const storedAmt = Number(wData.monetaryValue || 0);
        const amount = storedAmt > 0 ? Math.round(storedAmt) : getDefaultBest10RewardAmount(rank);
        if (amount <= 0) return 0;

        const safeMemberId = sanitizeMemberCode(
          usrSnap.exists() ? usrSnap.data().memberId : undefined
        );

        if (walSnap.exists()) {
          const wal = walSnap.data();
          tx.update(walletRef, {
            availableBalance: Number(wal.availableBalance || 0) + amount,
            totalEarnings: Number(wal.totalEarnings || 0) + amount,
            lastCreditedSubmissionId: winnerId,
            updatedAt: serverTimestamp(),
          });
        } else {
          tx.set(walletRef, {
            userId: uid,
            memberId: safeMemberId,
            availableBalance: amount,
            totalEarnings: amount,
            totalWithdrawals: 0,
            totalWithdrawalFees: 0,
            reservedWithdrawals: 0,
            lastWithdrawalId: '',
            lastCreditedSubmissionId: winnerId,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }

        if (usrSnap.exists()) {
          const uData = usrSnap.data();
          tx.update(userRef, {
            totalEarnings: Number(uData.totalEarnings || 0) + amount,
            updatedAt: serverTimestamp(),
          });
        }

        tx.set(txRef, {
          transactionId: rewardTxId,
          userId: uid,
          memberId: safeMemberId,
          type: 'leaderboard_reward',
          amount,
          feeAmount: 0,
          netAmount: amount,
          direction: 'credit',
          description: `${bounds.monthLabel} Best 10 Rank #${rank} Reward Credited (৳${amount})`.slice(
            0,
            240
          ),
          referenceId: winnerId,
          taskCode: monthKey,
          taskName: `${bounds.monthLabel} Best 10 #${rank}`,
          submissionId: winnerId,
          approvedAt: nowIso,
          createdAt: serverTimestamp(),
        });

        tx.update(winRef, {
          rewardStatus: 'awarded',
          deliveredAt: nowIso,
          updatedAt: serverTimestamp(),
        });

        return amount;
      });

      return { ok: true, claimedAmount } as unknown as T;
    } catch (err) {
      wrapPermError(err, OperationType.WRITE, `wallets/${uid}`);
    }
  }

  // 20E. Main Admin: POST /api/admin/leaderboard/winners/:winnerId/status
  const winStatusMatch = path.match(
    /^\/api\/admin\/leaderboard\/winners\/([0-9]{4}-(?:0[1-9]|1[0-2])_(?:0[1-9]|10))\/status$/
  );
  if (method === 'POST' && winStatusMatch) {
    const winnerId = winStatusMatch[1];
    const rewardStatus = body.rewardStatus;
    if (
      rewardStatus !== 'pending' &&
      rewardStatus !== 'approved' &&
      rewardStatus !== 'awarded' &&
      rewardStatus !== 'cancelled'
    ) {
      throw new Error('Invalid reward status.');
    }

    const rawDeliveredAt =
      typeof body.deliveredAt === 'string' ? body.deliveredAt.trim().slice(0, 40) : '';
    const adminNote =
      typeof body.adminNote === 'string' ? body.adminNote.trim().slice(0, 1000) : '';
    const nowIso = new Date().toISOString();

    try {
      const winRef = doc(db, 'leaderboardWinners', winnerId);
      const noteRef = doc(db, 'leaderboardAdminNotes', winnerId);
      const [winSnap, noteSnap] = await Promise.all([getDoc(winRef), getDoc(noteRef)]);

      if (!winSnap.exists()) {
        throw new Error('Finalized winner record not found.');
      }
      const winData = winSnap.data() as Record<string, unknown>;
      const winUserId = sanitizeFirestoreId(winData.userId, '');
      if (!winUserId) {
        throw new Error('Winner user ID is invalid.');
      }
      const userSnap = await getDoc(doc(db, 'users', winUserId));
      const existingNoteData = noteSnap.exists()
        ? (noteSnap.data() as Record<string, unknown>)
        : undefined;
      const memberCode = sanitizeMemberCode(
        existingNoteData?.memberId || (userSnap.exists() ? userSnap.data().memberId : undefined)
      );

      const deliveredAt =
        rewardStatus === 'awarded'
          ? rawDeliveredAt || String(winData.deliveredAt || '') || nowIso
          : rewardStatus === 'cancelled' || rewardStatus === 'pending'
          ? ''
          : rawDeliveredAt;

      const batch = writeBatch(db);
      batch.set(
        winRef,
        buildNormalizedWinnerPayload(
          {
            winnerId,
            monthKey: String(winData.monthKey),
            rank: Number(winData.rank),
            userId: winUserId,
            displayName: String(winData.displayName || 'Member'),
            photoAssetId: winData.photoAssetId,
            eligibleEarnings: Number(winData.eligibleEarnings || 1),
            approvedTaskCount: Number(winData.approvedTaskCount || 1),
            reachedAtMs: Number(winData.reachedAtMs || 0),
            prizeTitle: String(winData.prizeTitle || ''),
            prizeDescription: String(winData.prizeDescription || ''),
            monetaryValue: Number(winData.monetaryValue || 0),
            rewardStatus,
            deliveredAt,
          },
          winData
        )
      );

      batch.set(
        noteRef,
        buildNormalizedAdminNotePayload(
          {
            winnerId,
            monthKey: String(winData.monthKey),
            rank: Number(winData.rank),
            userId: winUserId,
            memberId: memberCode,
            adminNote,
            updatedBy: uid,
          },
          existingNoteData
        )
      );

      await batch.commit();
      return { ok: true } as unknown as T;
    } catch (err) {
      wrapPermError(err, OperationType.UPDATE, `leaderboardWinners/${winnerId}`);
    }
  }

  // 26. Main Admin: POST /api/admin/submissions/purge-approved (Deep Space & Quota Cleanup)
  if (method === 'POST' && path === '/api/admin/submissions/purge-approved') {
    if (!currentUser.emailVerified) {
      throw new Error('Verified Main Admin authentication required.');
    }
    try {
      const [adminSnap, callerSnap] = await Promise.all([
        getDoc(doc(db, 'admins', uid)),
        getDoc(doc(db, 'users', uid)),
      ]);
      const isMainAdmin =
        isInitialAdmin ||
        adminSnap.exists() ||
        (callerSnap.exists() && callerSnap.data().role === 'admin');
      if (!isMainAdmin) {
        throw new Error('Only the Main Admin can run database space cleanup.');
      }

      const [
        approvedSubsSnap,
        rejectedSubsSnap,
        approvedCustomSnap,
        rejectedCustomSnap,
        usersSnap,
        auditSnap,
        notifSnap,
        pcrSnap,
      ] = await Promise.all([
        getDocs(query(collection(db, 'submissions'), where('status', '==', 'approved'))),
        getDocs(query(collection(db, 'submissions'), where('status', '==', 'rejected'))),
        getDocs(query(collection(db, 'customTasks'), where('status', '==', 'approved'))),
        getDocs(query(collection(db, 'customTasks'), where('status', '==', 'rejected'))),
        getDocs(collection(db, 'users')),
        getDocs(collection(db, 'adminAuditLogs')),
        getDocs(collection(db, 'notifications')),
        getDocs(collection(db, 'passwordChangeRequests')),
      ]);

      const ops: BatchOp[] = [];
      const seenScreenshotIds = new Set<string>();
      const seenAvatarIds = new Set<string>();
      let deletedSubmissions = 0;
      let deletedCustomTasks = 0;
      let deletedLogsAndExtras = 0;

      for (const subDoc of [...approvedSubsSnap.docs, ...rejectedSubsSnap.docs]) {
        deletedSubmissions += 1;
        ops.push((b) => b.delete(doc(db, 'submissions', subDoc.id)));
        const assetId = String(subDoc.data().screenshotAssetId || '').trim();
        if (assetId && VALID_ID_REGEX.test(assetId) && !seenScreenshotIds.has(assetId)) {
          seenScreenshotIds.add(assetId);
          ops.push((b) => b.delete(doc(db, 'mediaAssets', assetId)));
        }
      }

      for (const ctDoc of [...approvedCustomSnap.docs, ...rejectedCustomSnap.docs]) {
        deletedCustomTasks += 1;
        ops.push((b) => b.delete(doc(db, 'customTasks', ctDoc.id)));
        const assetId = String(ctDoc.data().screenshotAssetId || '').trim();
        if (assetId && VALID_ID_REGEX.test(assetId) && !seenScreenshotIds.has(assetId)) {
          seenScreenshotIds.add(assetId);
          ops.push((b) => b.delete(doc(db, 'mediaAssets', assetId)));
        }
      }

      for (const uDoc of usersSnap.docs) {
        const photoId = String(uDoc.data().photoAssetId || '').trim();
        if (photoId) {
          ops.push((b) =>
            b.update(doc(db, 'users', uDoc.id), {
              photoAssetId: '',
              updatedAt: serverTimestamp(),
            })
          );
          if (VALID_ID_REGEX.test(photoId) && !seenAvatarIds.has(photoId) && !seenScreenshotIds.has(photoId)) {
            seenAvatarIds.add(photoId);
            ops.push((b) => b.delete(doc(db, 'mediaAssets', photoId)));
          }
        }
      }

      for (const logDoc of auditSnap.docs) {
        if (VALID_ID_REGEX.test(logDoc.id)) {
          deletedLogsAndExtras += 1;
          ops.push((b) => b.delete(doc(db, 'adminAuditLogs', logDoc.id)));
        }
      }

      for (const nDoc of notifSnap.docs) {
        if (VALID_ID_REGEX.test(nDoc.id)) {
          deletedLogsAndExtras += 1;
          ops.push((b) => b.delete(doc(db, 'notifications', nDoc.id)));
        }
      }

      for (const pDoc of pcrSnap.docs) {
        if (VALID_ID_REGEX.test(pDoc.id)) {
          deletedLogsAndExtras += 1;
          ops.push((b) => b.delete(doc(db, 'passwordChangeRequests', pDoc.id)));
        }
      }

      if (ops.length > 0) {
        await commitBatchOpsInChunks(ops);
      }

      return {
        ok: true,
        deletedSubmissions,
        deletedCustomTasks,
        deletedScreenshots: seenScreenshotIds.size,
        deletedAvatars: seenAvatarIds.size,
        deletedLogsAndExtras,
        deletedMediaAssets: seenScreenshotIds.size + seenAvatarIds.size,
      } as unknown as T;
    } catch (err) {
      wrapPermError(err, OperationType.DELETE, 'submissions');
    }
  }

  // 27. Approved Member: POST /api/spin/play (Atomic Daily Spin & Win)
  if (method === 'POST' && path === '/api/spin/play') {
    const nowMs = Date.now();
    const dhaka = getDhakaSpinDateParts(nowMs);
    const nowIso = new Date(nowMs).toISOString();

    if (!dhaka.isOpenWindow) {
      throw new Error(SPIN_MESSAGES_BN.beforeOpen);
    }

    const recordId = buildSpinRecordId(dhaka.sessionDate, uid);
    const txId = buildSpinTxId(dhaka.sessionDate, uid);
    const logId = randomDocId('spinlog');
    let activeStepPath = `spinRecords/${recordId}`;

    try {
      const outcome = await runTransaction(db, async (tx) => {
        const configRef = doc(db, 'spinConfig', 'global');
        const sessionRef = doc(db, 'spinSessions', dhaka.sessionDate);
        const recordRef = doc(db, 'spinRecords', recordId);
        const userRef = doc(db, 'users', uid);
        const walletRef = doc(db, 'wallets', uid);

        activeStepPath = `spinConfig/global`;
        const [configSnap, sessionSnap, recordSnap, userSnap, walletSnap] = await Promise.all([
          tx.get(configRef),
          tx.get(sessionRef),
          tx.get(recordRef),
          tx.get(userRef),
          tx.get(walletRef),
        ]);

        if (!userSnap.exists() || userSnap.data().status !== 'approved') {
          throw new Error('স্পিন করার জন্য আপনার অ্যাকাউন্টটি অনুমোদিত হতে হবে।');
        }

        const configData = configSnap.exists() ? configSnap.data() : null;
        if (configData && configData.isEnabled === false) {
          throw new Error(SPIN_MESSAGES_BN.disabledByAdmin);
        }

        if (recordSnap.exists()) {
          throw new Error(SPIN_MESSAGES_BN.alreadySpun);
        }

        const sessionData = sessionSnap.exists() ? sessionSnap.data() : null;
        if (sessionData && sessionData.isEnabled === false) {
          throw new Error(SPIN_MESSAGES_BN.disabledByAdmin);
        }

        const configPools = configData
          ? {
              normalPool: configData.normalPool as SpinPoolCounts,
              mondayPool: configData.mondayPool as SpinPoolCounts,
              fridayPool: configData.fridayPool as SpinPoolCounts,
            }
          : null;

        const basePool = getInitialPoolForDayType(dhaka.dayType, configPools);
        const baseStats = computePoolStats(basePool);
        const maxSlots = Math.trunc(
          sessionData
            ? Math.min(SPIN_MAX_DAILY_PARTICIPANTS, Number(sessionData.maxSlots || baseStats.totalSlots))
            : Math.min(SPIN_MAX_DAILY_PARTICIPANTS, baseStats.totalSlots)
        );
        const maxBudgetBdt = Math.trunc(
          sessionData
            ? Math.min(
                SPIN_MAX_DAILY_BUDGET_BDT,
                Number(sessionData.maxBudgetBdt ?? baseStats.totalBudgetBdt)
              )
            : Math.min(SPIN_MAX_DAILY_BUDGET_BDT, baseStats.totalBudgetBdt)
        );

        const prevParticipants = Math.trunc(
          sessionData ? Number(sessionData.participantsCount || 0) : 0
        );
        if (prevParticipants >= maxSlots) {
          throw new Error(SPIN_MESSAGES_BN.slotsFull);
        }

        const currentPool: SpinPoolCounts = sessionData
          ? {
              p0: Math.trunc(Number(sessionData.remainingPool?.p0 ?? 0)),
              p5: Math.trunc(Number(sessionData.remainingPool?.p5 ?? 0)),
              p10: Math.trunc(Number(sessionData.remainingPool?.p10 ?? 0)),
              p20: Math.trunc(Number(sessionData.remainingPool?.p20 ?? 0)),
              p50: Math.trunc(Number(sessionData.remainingPool?.p50 ?? 0)),
              p100: Math.trunc(Number(sessionData.remainingPool?.p100 ?? 0)),
            }
          : basePool;

        const { prizeAmount, nextPool } = selectRandomPrizeFromPool(currentPool);
        const intPrize = Math.trunc(prizeAmount) as typeof prizeAmount;
        const prizeLabel = getSpinPrizeLabelBn(intPrize);
        const isWinner = intPrize > 0;
        const nextParticipants = prevParticipants + 1;
        const prevWinners = Math.trunc(sessionData ? Number(sessionData.winnerCount || 0) : 0);
        const prevPayout = Math.trunc(sessionData ? Number(sessionData.totalPayoutBdt || 0) : 0);

        if (prevPayout + intPrize > maxBudgetBdt) {
          throw new Error(SPIN_MESSAGES_BN.slotsFull);
        }

        activeStepPath = `spinRecords/${recordId}`;

        const uData = userSnap.data();
        const memberId = sanitizeMemberCode(uData.memberId);
        const memberName = String(uData.fullName || 'Member').slice(0, 300) || 'Member';
        const photoAssetId = sanitizeFirestoreId(uData.photoAssetId, '');
        const actorRole =
          uData.role === 'admin' || uData.role === 'assistant_admin' ? uData.role : 'member';

        if (sessionData) {
          tx.update(sessionRef, {
            isEnabled: true,
            participantsCount: nextParticipants,
            winnerCount: prevWinners + (isWinner ? 1 : 0),
            totalPayoutBdt: prevPayout + intPrize,
            remainingPool: nextPool,
            lastRecordId: recordId,
            lastSpinnerUid: uid,
            updatedAt: serverTimestamp(),
          });
        } else {
          tx.set(sessionRef, {
            sessionDate: dhaka.sessionDate,
            dayType: dhaka.dayType,
            isEnabled: true,
            maxSlots,
            maxBudgetBdt,
            participantsCount: nextParticipants,
            winnerCount: isWinner ? 1 : 0,
            totalPayoutBdt: intPrize,
            remainingPool: nextPool,
            lastRecordId: recordId,
            lastSpinnerUid: uid,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }

        const recordPayload = {
          recordId,
          sessionDate: dhaka.sessionDate,
          userId: uid,
          memberId,
          memberName,
          photoAssetId,
          dayType: dhaka.dayType,
          prizeAmount: intPrize,
          prizeLabel,
          isWinner,
          slotNumber: nextParticipants,
          walletCredited: isWinner,
          transactionId: isWinner ? txId : '',
          spunAtDhaka: dhaka.formattedDhakaDateTime,
          createdAt: serverTimestamp(),
        };

        tx.set(recordRef, recordPayload);

        tx.set(doc(db, 'spinAuditLogs', logId), {
          logId,
          actorUid: uid,
          actorRole,
          action: 'spin_played',
          sessionDate: dhaka.sessionDate,
          recordId,
          prizeAmount: intPrize,
          walletTransactionId: isWinner ? txId : '',
          summary: `${memberId} (${memberName}) spun slot #${nextParticipants}/${maxSlots} on ${dhaka.sessionDate} (${dhaka.dayType}) -> ${intPrize} BDT`.slice(
            0,
            480
          ),
          createdAt: serverTimestamp(),
        });

        if (isWinner) {
          activeStepPath = `spinRecords/${recordId} (wallet ${uid}, +${intPrize} BDT)`;
          tx.set(doc(db, 'transactions', txId), {
            transactionId: txId,
            userId: uid,
            memberId,
            type: 'spin_win',
            amount: prizeAmount,
            feeAmount: 0,
            netAmount: prizeAmount,
            direction: 'credit',
            description: `ডেইলি স্পিন ও জিতুন পুরস্কার (${dhaka.sessionDate}): ৳${prizeAmount}`,
            referenceId: recordId,
            taskCode: dhaka.sessionDate,
            taskName: `Daily Spin (${dhaka.dayType})`,
            submissionId: recordId,
            approvedAt: nowIso,
            createdAt: serverTimestamp(),
          });

          if (walletSnap.exists()) {
            const wData = walletSnap.data();
            tx.update(walletRef, {
              availableBalance: Number(wData.availableBalance || 0) + prizeAmount,
              totalEarnings: Number(wData.totalEarnings || 0) + prizeAmount,
              lastCreditedSubmissionId: recordId,
              updatedAt: serverTimestamp(),
            });
          } else {
            tx.set(walletRef, {
              userId: uid,
              memberId,
              availableBalance: prizeAmount,
              totalEarnings: prizeAmount,
              totalWithdrawals: 0,
              totalWithdrawalFees: 0,
              reservedWithdrawals: 0,
              lastWithdrawalId: '',
              lastCreditedSubmissionId: recordId,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
          }

          tx.update(userRef, {
            totalEarnings: Number(uData.totalEarnings || 0) + prizeAmount,
            updatedAt: serverTimestamp(),
          });
        }

        return {
          record: recordPayload,
          messageBn: isWinner
            ? SPIN_MESSAGES_BN.winResult(prizeAmount)
            : SPIN_MESSAGES_BN.thanksResult,
        };
      });

      return {
        ok: true,
        record: outcome.record,
        messageBn: outcome.messageBn,
      } as unknown as T;
    } catch (err) {
      if (err instanceof Error && err.message.includes('Missing or insufficient permissions')) {
        if (dhaka.hour === 22 && dhaka.minute <= 1) {
          throw new Error(
            'রাত ১০:০০ টা সবে শুরু হয়েছে বা আপনার ফোনের ঘড়ি কয়েক সেকেন্ড এগিয়ে আছে। কয়েক সেকেন্ড পর আবার চেষ্টা করুন।'
          );
        }
      }
      wrapPermError(err, OperationType.WRITE, activeStepPath);
    }
  }

  // 28. Main Admin: POST /api/admin/spin/config
  if (method === 'POST' && path === '/api/admin/spin/config') {
    if (!currentUser.emailVerified) {
      throw new Error('Verified Main Admin authentication required.');
    }

    const isEnabled = Boolean(body.isEnabled);
    const normalPool = validateStrictSpinPool(body.normalPool as Partial<SpinPoolCounts>, 'Normal Days');
    const mondayPool = validateStrictSpinPool(body.mondayPool as Partial<SpinPoolCounts>, 'Monday Special');
    const fridayPool = validateStrictSpinPool(body.fridayPool as Partial<SpinPoolCounts>, 'Friday Mega');

    const dhaka = getDhakaSpinDateParts(Date.now());
    const logId = randomDocId('spinlog');

    try {
      const [adminSnap, callerSnap] = await Promise.all([
        getDoc(doc(db, 'admins', uid)),
        getDoc(doc(db, 'users', uid)),
      ]);
      const isMainAdmin =
        isInitialAdmin ||
        adminSnap.exists() ||
        (callerSnap.exists() && callerSnap.data().role === 'admin');
      if (!isMainAdmin) {
        throw new Error('Only the Main Admin can update Daily Spin & Win configuration.');
      }

      await runTransaction(db, async (tx) => {
        const cfgRef = doc(db, 'spinConfig', 'global');
        const sessionRef = doc(db, 'spinSessions', dhaka.sessionDate);
        const [cfgSnap, sessionSnap] = await Promise.all([tx.get(cfgRef), tx.get(sessionRef)]);

        const cfgPayload = {
          configId: 'global' as const,
          isEnabled,
          openHourDhaka: SPIN_OPEN_HOUR_DHAKA,
          maxDailyParticipants: SPIN_MAX_DAILY_PARTICIPANTS,
          maxDailyBudgetBdt: SPIN_MAX_DAILY_BUDGET_BDT,
          normalPool: normalizeSpinPool(normalPool, normalPool),
          mondayPool: normalizeSpinPool(mondayPool, mondayPool),
          fridayPool: normalizeSpinPool(fridayPool, fridayPool),
          updatedBy: uid,
          createdAt: cfgSnap.exists()
            ? preservedOrServerTimestamp(cfgSnap.data().createdAt)
            : serverTimestamp(),
          updatedAt: serverTimestamp(),
        };

        tx.set(cfgRef, cfgPayload);

        if (sessionSnap.exists() && Boolean(sessionSnap.data().isEnabled) !== isEnabled) {
          tx.update(sessionRef, {
            isEnabled,
            updatedAt: serverTimestamp(),
          });
        }

        tx.set(doc(db, 'spinAuditLogs', logId), {
          logId,
          actorUid: uid,
          actorRole: 'admin',
          action: 'config_updated',
          sessionDate: dhaka.sessionDate,
          recordId: 'global',
          prizeAmount: 0,
          walletTransactionId: '',
          summary: `Main Admin updated Daily Spin & Win config (enabled=${isEnabled})`.slice(0, 480),
          createdAt: serverTimestamp(),
        });
      });

      return { ok: true } as unknown as T;
    } catch (err) {
      wrapPermError(err, OperationType.WRITE, 'spinConfig/global');
    }
  }

  throw new Error(`Unsupported operation (${method} ${path}).`);
}

