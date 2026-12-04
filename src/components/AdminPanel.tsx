import React, { useEffect, useMemo, useState } from 'react';
import { collection, onSnapshot, query, where } from 'firebase/firestore';
import {
  CheckCircle2,
  Clock,
  Edit3,
  ExternalLink,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  Trophy,
  UserCheck,
  UserPlus,
  X,
  XCircle,
} from 'lucide-react';
import { db, OperationType, handleFirestoreError } from '../lib/firebase';
import {
  apiRequest,
  formatBdt,
  formatDateTime,
  formatShortDate,
  getTaskRemainingTime,
  isTaskActiveAndAvailable,
  isTaskExpired,
  toMillis,
} from '../lib/api';
import {
  computeMonthlyLeaderboardFromTransactions,
  getDhakaMonthBounds,
  getDhakaMonthKey,
  getUnreversedRewardTransactions,
} from '../lib/leaderboard';
import { AdminBest10Section } from './AdminBest10Section';
import { AdminSpinSection } from './AdminSpinSection';
import { AdminInspectedMemberModal } from './AdminInspectedMemberModal';
import { AvatarDisplay, ProofScreenshotViewer } from './MediaView';
import {
  AssistantAdminRecord,
  BD_MOBILE_PATTERN,
  CustomTaskAssistantStatus,
  CustomTaskSubmission,
  MAX_NAME_LENGTH,
  MAX_REASON_LENGTH,
  MAX_TASK_INSTRUCTIONS_LENGTH,
  MAX_TASK_TITLE_LENGTH,
  MemberWallet,
  MonthlyMemberEarning,
  TaskItem,
  TaskSubmission,
  UserProfile,
  WalletTransaction,
  WithdrawalRequest,
} from '../types';

export type AdminTab =
  | 'overview'
  | 'best_10'
  | 'spin'
  | 'members'
  | 'assistants'
  | 'tasks'
  | 'submissions'
  | 'custom_tasks'
  | 'withdrawals'
  | 'ledger';

export function AdminPanel({
  currentAdmin,
  activeTab: controlledTab,
  onTabChange,
}: {
  currentAdmin: UserProfile;
  activeTab?: AdminTab;
  onTabChange?: (tab: AdminTab) => void;
}) {
  const [internalTab, setInternalTab] = useState<AdminTab>('overview');
  const activeTab = controlledTab ?? internalTab;
  const setActiveTab = (tab: AdminTab) => {
    if (onTabChange) {
      onTabChange(tab);
    } else {
      setInternalTab(tab);
    }
  };

  const [users, setUsers] = useState<UserProfile[]>([]);
  const [assistantRecords, setAssistantRecords] = useState<AssistantAdminRecord[]>([]);
  const [wallets, setWallets] = useState<MemberWallet[]>([]);
  const [tasks, setTasks] = useState<TaskItem[]>([]);
  const [submissions, setSubmissions] = useState<TaskSubmission[]>([]);
  const [customTasks, setCustomTasks] = useState<CustomTaskSubmission[]>([]);
  const [withdrawals, setWithdrawals] = useState<WithdrawalRequest[]>([]);
  const [transactions, setTransactions] = useState<WalletTransaction[]>([]);
  const [currentMonthEntries, setCurrentMonthEntries] = useState<MonthlyMemberEarning[]>([]);
  const [transactionsLoaded, setTransactionsLoaded] = useState(false);
  const [purgingApproved, setPurgingApproved] = useState(false);

  const [banner, setBanner] = useState<{ type: 'error' | 'success'; text: string } | null>(null);
  const [cardError, setCardError] = useState<{ id: string; text: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [busyDecision, setBusyDecision] = useState<string | null>(null);

  // Member filters & details drawer
  const [memberFilter, setMemberFilter] = useState<'pending' | 'approved' | 'rejected' | 'all'>('pending');
  const [memberSearch, setMemberSearch] = useState('');
  const [rejectingMemberUid, setRejectingMemberUid] = useState<string | null>(null);
  const [memberRejectReason, setMemberRejectReason] = useState('');
  const [inspectedMember, setInspectedMember] = useState<UserProfile | null>(null);
  const [inspectorRejectSubId, setInspectorRejectSubId] = useState<string | null>(null);
  const [inspectorRejectReason, setInspectorRejectReason] = useState('');

  // Assistant Admin creation & management state
  const [asstFullName, setAsstFullName] = useState('');
  const [asstEmail, setAsstEmail] = useState('');
  const [asstPassword, setAsstPassword] = useState('');
  const [asstPhone, setAsstPhone] = useState('');
  const [promoteSearch, setPromoteSearch] = useState('');

  // Task creation & editing
  const [taskModalOpen, setTaskModalOpen] = useState(false);
  const [editingTask, setEditingTask] = useState<TaskItem | null>(null);
  const [taskTitle, setTaskTitle] = useState('');
  const [taskInstructions, setTaskInstructions] = useState('');
  const [taskLink, setTaskLink] = useState('');
  const [taskReward, setTaskReward] = useState('20');
  const [taskActive, setTaskActive] = useState(true);

  // Proof submission review state
  const [subFilter, setSubFilter] = useState<'pending' | 'rejected'>('pending');
  const [rejectingSubId, setRejectingSubId] = useState<string | null>(null);
  const [subRejectReason, setSubRejectReason] = useState('');

  // Custom task review & payment state
  const [ctFilter, setCtFilter] = useState<'pending' | 'rejected'>('pending');
  const [ctSearch, setCtSearch] = useState('');
  const [ctApprovedAmounts, setCtApprovedAmounts] = useState<Record<string, string>>({});
  const [rejectingCtId, setRejectingCtId] = useState<string | null>(null);
  const [ctRejectReason, setCtRejectReason] = useState('');

  // Ledger search
  const [ledgerSearch, setLedgerSearch] = useState('');

  // Withdrawal review state
  const [wdrFilter, setWdrFilter] = useState<'pending' | 'paid' | 'rejected'>('pending');
  const [actionWithdrawal, setActionWithdrawal] = useState<{
    item: WithdrawalRequest;
    mode: 'paid' | 'rejected';
  } | null>(null);
  const [wdrPaymentRef, setWdrPaymentRef] = useState('');
  const [wdrAdminNote, setWdrAdminNote] = useState('');
  const [wdrModalError, setWdrModalError] = useState<string | null>(null);

  const hasInspectedMember = Boolean(inspectedMember);
  const needsTasks = activeTab === 'overview' || activeTab === 'tasks';
  const needsAssistants =
    activeTab === 'overview' || activeTab === 'assistants' || activeTab === 'members';
  const needsWallets =
    activeTab === 'members' ||
    activeTab === 'withdrawals' ||
    activeTab === 'ledger' ||
    hasInspectedMember;
  const needsTransactions =
    activeTab === 'ledger' || activeTab === 'best_10' || hasInspectedMember;
  const needsSubmissions =
    activeTab === 'overview' || activeTab === 'submissions' || hasInspectedMember;
  const effectiveSubStatus = activeTab === 'submissions' ? subFilter : 'pending';
  const needsCustomTasks = activeTab === 'overview' || activeTab === 'custom_tasks';
  const effectiveCtStatus = activeTab === 'custom_tasks' ? ctFilter : 'pending';
  const needsWithdrawals =
    activeTab === 'overview' || activeTab === 'withdrawals' || hasInspectedMember;
  const effectiveWdrStatus = activeTab === 'withdrawals' ? wdrFilter : 'pending';

  // Core users listener (lightweight 1 doc per member, cached via IndexedDB)
  useEffect(() => {
    if (currentAdmin.role !== 'admin') return;
    return onSnapshot(
      collection(db, 'users'),
      (snap) => {
        const list = snap.docs.map((d) => d.data() as UserProfile);
        list.sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
        setUsers(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'users')
    );
  }, [currentAdmin.role]);

  useEffect(() => {
    if (currentAdmin.role !== 'admin' || !needsTasks) return;
    return onSnapshot(
      collection(db, 'tasks'),
      (snap) => {
        const list = snap.docs.map((d) => d.data() as TaskItem);
        list.sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
        setTasks(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'tasks')
    );
  }, [currentAdmin.role, needsTasks]);

  useEffect(() => {
    if (currentAdmin.role !== 'admin' || !needsAssistants) return;
    return onSnapshot(
      collection(db, 'assistantAdmins'),
      (snap) => {
        const list = snap.docs.map((d) => d.data() as AssistantAdminRecord);
        list.sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
        setAssistantRecords(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'assistantAdmins')
    );
  }, [currentAdmin.role, needsAssistants]);

  useEffect(() => {
    if (currentAdmin.role !== 'admin' || !needsWallets) return;
    return onSnapshot(
      collection(db, 'wallets'),
      (snap) => {
        setWallets(snap.docs.map((d) => d.data() as MemberWallet));
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'wallets')
    );
  }, [currentAdmin.role, needsWallets]);

  useEffect(() => {
    if (currentAdmin.role !== 'admin' || !needsSubmissions) return;
    const q = hasInspectedMember
      ? collection(db, 'submissions')
      : query(collection(db, 'submissions'), where('status', '==', effectiveSubStatus));
    return onSnapshot(
      q,
      (snap) => {
        const list = snap.docs.map((d) => d.data() as TaskSubmission);
        list.sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
        setSubmissions(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'submissions')
    );
  }, [currentAdmin.role, needsSubmissions, hasInspectedMember, effectiveSubStatus]);

  useEffect(() => {
    if (currentAdmin.role !== 'admin' || !needsCustomTasks) return;
    return onSnapshot(
      query(collection(db, 'customTasks'), where('status', '==', effectiveCtStatus)),
      (snap) => {
        const list = snap.docs.map((d) => d.data() as CustomTaskSubmission);
        list.sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
        setCustomTasks(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'customTasks')
    );
  }, [currentAdmin.role, needsCustomTasks, effectiveCtStatus]);

  useEffect(() => {
    if (currentAdmin.role !== 'admin' || !needsWithdrawals) return;
    const q = hasInspectedMember
      ? collection(db, 'withdrawals')
      : query(collection(db, 'withdrawals'), where('status', '==', effectiveWdrStatus));
    return onSnapshot(
      q,
      (snap) => {
        const list = snap.docs.map((d) => d.data() as WithdrawalRequest);
        list.sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
        setWithdrawals(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'withdrawals')
    );
  }, [currentAdmin.role, needsWithdrawals, hasInspectedMember, effectiveWdrStatus]);

  useEffect(() => {
    if (currentAdmin.role !== 'admin' || !needsTransactions) return;
    return onSnapshot(
      collection(db, 'transactions'),
      (snap) => {
        const list = snap.docs.map((d) => d.data() as WalletTransaction);
        list.sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
        setTransactions(list);
        setTransactionsLoaded(true);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'transactions')
    );
  }, [currentAdmin.role, needsTransactions]);

  useEffect(() => {
    if (currentAdmin.role !== 'admin' || activeTab !== 'overview') return;
    return onSnapshot(
      query(
        collection(db, 'monthlyMemberEarnings'),
        where('monthKey', '==', getDhakaMonthKey())
      ),
      (snap) => {
        setCurrentMonthEntries(snap.docs.map((d) => d.data() as MonthlyMemberEarning));
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'monthlyMemberEarnings')
    );
  }, [currentAdmin.role, activeTab]);

  const currentDhakaMonthKey = useMemo(() => getDhakaMonthKey(), []);
  const currentDhakaBounds = useMemo(
    () => getDhakaMonthBounds(currentDhakaMonthKey),
    [currentDhakaMonthKey]
  );
  const currentMonthLeaderboard = useMemo(
    () => computeMonthlyLeaderboardFromTransactions(currentDhakaMonthKey, transactions, users),
    [currentDhakaMonthKey, transactions, users]
  );

  const walletByUid = useMemo(() => {
    const map = new Map<string, MemberWallet>();
    for (const w of wallets) map.set(w.userId, w);
    return map;
  }, [wallets]);

  const userByUid = useMemo(() => {
    const map = new Map<string, UserProfile>();
    for (const u of users) map.set(u.uid, u);
    return map;
  }, [users]);

  const activeAssistantUidSet = useMemo(() => {
    const set = new Set<string>();
    for (const a of assistantRecords) set.add(a.uid);
    return set;
  }, [assistantRecords]);

  const unreversedRewards = useMemo(
    () => getUnreversedRewardTransactions(transactions),
    [transactions]
  );

  const legacyApprovedCount = 0;

  const stats = useMemo(() => {
    const membersOnly = users.filter((u) => u.role === 'member');
    const assistantUsers = users.filter((u) => u.role === 'assistant_admin');
    const activeAssistantsCount = assistantUsers.filter(
      (u) => u.status === 'approved' && activeAssistantUidSet.has(u.uid)
    ).length;
    const pendingMembers = membersOnly.filter((u) => u.status === 'pending').length;
    const approvedMembers = membersOnly.filter((u) => u.status === 'approved').length;
    const activeTasks = tasks.filter((t) => isTaskActiveAndAvailable(t)).length;
    const expiredTasks = tasks.filter((t) => isTaskExpired(t)).length;
    const pendingProofs = submissions.filter((s) => s.status === 'pending').length;
    const approvedProofs = transactionsLoaded
      ? unreversedRewards.rewards.filter((t) => t.type === 'task_reward').length
      : membersOnly.reduce((acc, u) => acc + Number(u.completedTasksCount || 0), 0);
    const pendingCustomTasks = customTasks.filter((c) => c.status === 'pending').length;
    const approvedCustomTasks = transactionsLoaded
      ? unreversedRewards.rewards.filter((t) => t.type === 'custom_task_reward').length
      : 0;
    const pendingWithdrawals = withdrawals.filter((w) => w.status === 'pending');
    const paidWithdrawals = withdrawals.filter((w) => w.status === 'paid');

    const totalRewardsCredited =
      wallets.length > 0
        ? wallets.reduce((acc, w) => acc + Number(w.totalEarnings || 0), 0)
        : membersOnly.reduce((acc, u) => acc + Number(u.totalEarnings || 0), 0);
    const totalPaidGross = paidWithdrawals.reduce((acc, w) => acc + Number(w.grossAmount || 0), 0);
    const totalPaidNet = paidWithdrawals.reduce((acc, w) => acc + Number(w.netAmount || 0), 0);
    const totalFeesCollected = paidWithdrawals.reduce((acc, w) => acc + Number(w.feeAmount || 0), 0);
    const pendingReservedBdt = pendingWithdrawals.reduce(
      (acc, w) => acc + Number(w.grossAmount || 0),
      0
    );
    const best10Count = transactionsLoaded
      ? currentMonthLeaderboard.top10.length
      : Math.min(10, currentMonthEntries.filter((e) => e.eligibleEarnings > 0).length);

    return {
      totalMembers: membersOnly.length,
      totalAssistants: assistantUsers.length,
      activeAssistantsCount,
      pendingMembers,
      approvedMembers,
      activeTasks,
      expiredTasks,
      pendingProofs,
      approvedProofs,
      pendingCustomTasks,
      approvedCustomTasks,
      pendingWithdrawalsCount: pendingWithdrawals.length,
      pendingReservedBdt,
      totalRewardsCredited,
      totalPaidGross,
      totalPaidNet,
      totalFeesCollected,
      best10Count,
    };
  }, [
    users,
    activeAssistantUidSet,
    wallets,
    tasks,
    submissions,
    customTasks,
    transactionsLoaded,
    unreversedRewards.rewards,
    withdrawals,
    currentMonthLeaderboard.top10.length,
    currentMonthEntries,
  ]);

  async function handlePurgeApproved() {
    setPurgingApproved(true);
    setBanner(null);
    try {
      const res = await apiRequest<{
        deletedSubmissions: number;
        deletedCustomTasks: number;
        deletedScreenshots: number;
        deletedAvatars?: number;
        deletedLogsAndExtras?: number;
      }>('/api/admin/submissions/purge-approved', {
        method: 'POST',
        body: {},
      });
      setBanner({
        type: 'success',
        text: `স্পেস খালি হয়েছে: ${res.deletedSubmissions}টি পুরাতন টাস্ক, ${res.deletedCustomTasks}টি কাস্টম টাস্ক, ${res.deletedScreenshots}টি স্ক্রিনশট, ${res.deletedAvatars ?? 0}টি প্রোফাইল ছবি এবং ${res.deletedLogsAndExtras ?? 0}টি পুরাতন লগ/নোটিফিকেশন ডিলিট করা হয়েছে।`,
      });
    } catch (err: any) {
      setBanner({
        type: 'error',
        text: err?.message || 'Failed to clean up database storage.',
      });
    } finally {
      setPurgingApproved(false);
    }
  }

  useEffect(() => {
    if (!banner || banner.type !== 'success') return;
    const timer = window.setTimeout(() => {
      setBanner(null);
    }, 4500);
    return () => window.clearTimeout(timer);
  }, [banner]);

  // Handlers
  const handleReviewMember = async (targetUid: string, decision: 'approved' | 'rejected') => {
    setBanner(null);
    setCardError(null);
    const reasonText =
      decision === 'rejected'
        ? memberRejectReason.trim().slice(0, MAX_REASON_LENGTH) ||
          'Application did not meet verification requirements'
        : '';

    setBusyId(targetUid);
    setBusyDecision(decision);
    try {
      await apiRequest(`/api/admin/members/${targetUid}/review`, {
        method: 'POST',
        body: {
          decision,
          rejectionReason: reasonText,
        },
      });
      setRejectingMemberUid(null);
      setMemberRejectReason('');
      setBanner({
        type: 'success',
        text: `Member registration ${decision === 'approved' ? 'approved' : 'rejected'} successfully.`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Member review action failed.';
      setCardError({ id: targetUid, text: msg });
      setBanner({
        type: 'error',
        text: msg,
      });
    } finally {
      setBusyId(null);
      setBusyDecision(null);
    }
  };

  const openCreateTask = () => {
    setEditingTask(null);
    setTaskTitle('');
    setTaskInstructions('');
    setTaskLink('https://');
    setTaskReward('20');
    setTaskActive(true);
    setTaskModalOpen(true);
  };

  const openEditTask = (task: TaskItem) => {
    setEditingTask(task);
    setTaskTitle(task.title);
    setTaskInstructions(task.instructions);
    setTaskLink(task.externalLink);
    setTaskReward(String(task.rewardAmount));
    setTaskActive(task.isActive);
    setTaskModalOpen(true);
  };

  const handleRepublishTask = (task: TaskItem) => {
    setEditingTask(null);
    setTaskTitle(task.title);
    setTaskInstructions(task.instructions);
    setTaskLink(task.externalLink);
    setTaskReward(String(task.rewardAmount));
    setTaskActive(true);
    setTaskModalOpen(true);
    setBanner({
      type: 'success',
      text: `"${task.title}" কাজটি নতুন করে ৪৮ ঘণ্টার জন্য প্রকাশ করতে নিচে ফর্মটি Save করুন।`,
    });
  };

  const handleSaveTask = async (e: React.FormEvent) => {
    e.preventDefault();
    setBanner(null);
    const reward = Number(taskReward);
    if (!Number.isInteger(reward) || reward < 1) {
      setBanner({ type: 'error', text: 'Reward must be a whole Taka integer >= ৳1.' });
      return;
    }

    setBusyId('save_task');
    try {
      if (editingTask) {
        await apiRequest(`/api/admin/tasks/${editingTask.taskId}`, {
          method: 'PUT',
          body: {
            title: taskTitle.trim().slice(0, MAX_TASK_TITLE_LENGTH),
            instructions: taskInstructions.trim().slice(0, MAX_TASK_INSTRUCTIONS_LENGTH),
            externalLink: taskLink.trim(),
            rewardAmount: reward,
            isActive: taskActive,
          },
        });
        setBanner({ type: 'success', text: `Task ${editingTask.taskCode} updated.` });
      } else {
        await apiRequest('/api/admin/tasks', {
          method: 'POST',
          body: {
            title: taskTitle.trim().slice(0, MAX_TASK_TITLE_LENGTH),
            instructions: taskInstructions.trim().slice(0, MAX_TASK_INSTRUCTIONS_LENGTH),
            externalLink: taskLink.trim(),
            rewardAmount: reward,
            isActive: taskActive,
          },
        });
        setBanner({ type: 'success', text: 'New task published to approved members.' });
      }
      setTaskModalOpen(false);
    } catch (err) {
      setBanner({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to save task.',
      });
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleTaskStatus = async (task: TaskItem) => {
    setBusyId(task.taskId);
    setBanner(null);
    try {
      await apiRequest(`/api/admin/tasks/${task.taskId}`, {
        method: 'PUT',
        body: {
          title: task.title,
          instructions: task.instructions,
          externalLink: task.externalLink,
          rewardAmount: task.rewardAmount,
          isActive: !task.isActive,
        },
      });
      setBanner({
        type: 'success',
        text: `Task ${task.taskCode} is now ${!task.isActive ? 'Active' : 'Inactive'}.`,
      });
    } catch (err) {
      setBanner({
        type: 'error',
        text: err instanceof Error ? err.message : 'Could not update task status.',
      });
    } finally {
      setBusyId(null);
    }
  };

  const handleReviewSubmission = async (
    submissionId: string,
    decision: 'approved' | 'rejected',
    overrideReason?: string
  ) => {
    setBanner(null);
    setCardError(null);
    const trimmedReason = (overrideReason !== undefined ? overrideReason : subRejectReason)
      .trim()
      .slice(0, MAX_REASON_LENGTH);

    if (decision === 'rejected' && trimmedReason.length < 3) {
      const msg = 'Please enter a rejection reason (at least 3 characters) when rejecting a task.';
      setCardError({ id: submissionId, text: msg });
      setBanner({ type: 'error', text: msg });
      return;
    }

    setBusyId(submissionId);
    setBusyDecision(decision);
    try {
      await apiRequest(`/api/admin/submissions/${submissionId}/review`, {
        method: 'POST',
        body: {
          decision,
          rejectionReason: decision === 'rejected' ? trimmedReason : '',
        },
      });
      setRejectingSubId(null);
      setSubRejectReason('');
      setInspectorRejectSubId(null);
      setInspectorRejectReason('');
      setBanner({
        type: 'success',
        text:
          decision === 'approved'
            ? 'Proof approved and task reward credited to member wallet.'
            : 'Proof rejected and reason recorded.',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Submission review failed.';
      setCardError({ id: submissionId, text: msg });
      setBanner({
        type: 'error',
        text: msg,
      });
    } finally {
      setBusyId(null);
      setBusyDecision(null);
    }
  };

  const handleCustomTaskDecision = async (
    ct: CustomTaskSubmission,
    decision: 'approved' | 'rejected'
  ) => {
    setBanner(null);
    setCardError(null);

    const rawAmountStr =
      ctApprovedAmounts[ct.customTaskId] !== undefined
        ? ctApprovedAmounts[ct.customTaskId]
        : String(ct.requestedAmount);
    const parsedAmount = Number(rawAmountStr);

    if (
      decision === 'approved' &&
      (!Number.isFinite(parsedAmount) ||
        !Number.isInteger(parsedAmount) ||
        parsedAmount < 1 ||
        parsedAmount > 100000)
    ) {
      const msg = 'Approved payment amount must be a whole Taka integer between ৳1 and ৳100,000.';
      setCardError({ id: ct.customTaskId, text: msg });
      setBanner({ type: 'error', text: msg });
      return;
    }

    const trimmedReason = ctRejectReason.trim().slice(0, MAX_REASON_LENGTH);
    if (decision === 'rejected' && trimmedReason.length < 3) {
      const msg =
        'Please enter a rejection reason (at least 3 characters) when rejecting a custom task.';
      setCardError({ id: ct.customTaskId, text: msg });
      setBanner({ type: 'error', text: msg });
      return;
    }

    setBusyId(ct.customTaskId);
    setBusyDecision(decision);
    try {
      await apiRequest(`/api/admin/custom-tasks/${ct.customTaskId}/decision`, {
        method: 'POST',
        body: {
          decision,
          approvedAmount: decision === 'approved' ? parsedAmount : 0,
          rejectionReason: decision === 'rejected' ? trimmedReason : '',
        },
      });
      setRejectingCtId(null);
      setCtRejectReason('');
      setBanner({
        type: 'success',
        text:
          decision === 'approved'
            ? `Custom task ${ct.customTaskCode} approved and ${formatBdt(parsedAmount)} credited to ${ct.memberName}'s wallet.`
            : `Custom task ${ct.customTaskCode} rejected and member notified.`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Custom task decision failed.';
      setCardError({ id: ct.customTaskId, text: msg });
      setBanner({ type: 'error', text: msg });
    } finally {
      setBusyId(null);
      setBusyDecision(null);
    }
  };

  const handleCreateAssistantAdmin = async (e: React.FormEvent) => {
    e.preventDefault();
    setBanner(null);

    const cleanName = asstFullName.trim().slice(0, MAX_NAME_LENGTH);
    const cleanEmail = asstEmail.trim().toLowerCase();
    const cleanPhone = asstPhone.trim();

    if (cleanName.length < 2) {
      setBanner({ type: 'error', text: 'Full Name must be at least 2 characters.' });
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      setBanner({ type: 'error', text: 'Enter a valid email address.' });
      return;
    }
    if (asstPassword.length < 6) {
      setBanner({ type: 'error', text: 'Password must be at least 6 characters.' });
      return;
    }
    if (cleanPhone && !BD_MOBILE_PATTERN.test(cleanPhone)) {
      setBanner({
        type: 'error',
        text: 'Enter a valid Bangladeshi mobile number (e.g., 01712345678) or leave blank.',
      });
      return;
    }

    setBusyId('create_assistant');
    try {
      const res = await apiRequest<{ memberId?: string }>('/api/admin/assistants', {
        method: 'POST',
        body: {
          fullName: cleanName,
          email: cleanEmail,
          password: asstPassword,
          phone: cleanPhone,
        },
      });
      setAsstFullName('');
      setAsstEmail('');
      setAsstPassword('');
      setAsstPhone('');
      setBanner({
        type: 'success',
        text: `Assistant Admin account ${res.memberId ? `(${res.memberId}) ` : ''}created! They can now log in directly to the Assistant Admin Dashboard.`,
      });
    } catch (err) {
      setBanner({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to create Assistant Admin account.',
      });
    } finally {
      setBusyId(null);
    }
  };

  const handleManageAssistantRole = async (
    targetUid: string,
    action: 'promote' | 'suspend' | 'reactivate' | 'demote'
  ) => {
    setBanner(null);
    setBusyId(targetUid);
    setBusyDecision(action);
    try {
      await apiRequest(`/api/admin/assistants/${targetUid}/role`, {
        method: 'POST',
        body: { action },
      });
      setPromoteSearch('');
      setBanner({
        type: 'success',
        text:
          action === 'promote'
            ? 'Account promoted to Assistant Admin.'
            : action === 'suspend'
            ? 'Assistant Admin access suspended.'
            : action === 'reactivate'
            ? 'Assistant Admin access reactivated.'
            : 'Account returned to standard Member role.',
      });
    } catch (err) {
      setBanner({
        type: 'error',
        text: err instanceof Error ? err.message : 'Could not update Assistant Admin role.',
      });
    } finally {
      setBusyId(null);
      setBusyDecision(null);
    }
  };

  const handleProcessWithdrawal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!actionWithdrawal) return;
    setBanner(null);
    setWdrModalError(null);

    const { item, mode } = actionWithdrawal;
    if (mode === 'rejected' && wdrAdminNote.trim().length < 3) {
      const msg = 'Enter a rejection reason (at least 3 characters) for the full refund ledger.';
      setWdrModalError(msg);
      setBanner({ type: 'error', text: msg });
      return;
    }

    setBusyId(item.withdrawalId);
    try {
      await apiRequest(`/api/admin/withdrawals/${item.withdrawalId}/process`, {
        method: 'POST',
        body: {
          decision: mode,
          paymentReference: mode === 'paid' ? wdrPaymentRef.trim() : '',
          adminNote: wdrAdminNote.trim().slice(0, MAX_REASON_LENGTH),
        },
      });
      setActionWithdrawal(null);
      setWdrPaymentRef('');
      setWdrAdminNote('');
      setWdrModalError(null);
      setBanner({
        type: 'success',
        text:
          mode === 'paid'
            ? `Withdrawal ${item.transactionCode} marked Paid (Sent ${formatBdt(
                item.netAmount
              )}, no extra fee charged).`
            : `Withdrawal ${item.transactionCode} rejected and full ${formatBdt(
                item.grossAmount
              )} refunded to member wallet.`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Withdrawal processing failed.';
      setWdrModalError(msg);
      setBanner({
        type: 'error',
        text: msg,
      });
    } finally {
      setBusyId(null);
    }
  };

  const filteredMembers = useMemo(() => {
    const q = memberSearch.trim().toLowerCase();
    return users
      .filter((u) => (memberFilter === 'all' ? true : u.status === memberFilter))
      .filter(
        (u) =>
          !q ||
          u.fullName.toLowerCase().includes(q) ||
          u.memberId.toLowerCase().includes(q) ||
          u.email.toLowerCase().includes(q) ||
          (u.phone || '').toLowerCase().includes(q)
      );
  }, [users, memberFilter, memberSearch]);

  const filteredLedger = useMemo(() => {
    const q = ledgerSearch.trim().toLowerCase();
    return transactions.filter(
      (t) =>
        !q ||
        t.memberId.toLowerCase().includes(q) ||
        t.description.toLowerCase().includes(q) ||
        t.type.toLowerCase().includes(q) ||
        (t.taskName || '').toLowerCase().includes(q) ||
        (t.submissionId || '').toLowerCase().includes(q) ||
        (t.referenceId || '').toLowerCase().includes(q)
    );
  }, [transactions, ledgerSearch]);

  const filteredCustomTasks = useMemo(() => {
    const q = ctSearch.trim().toLowerCase();
    return customTasks
      .filter((c) => c.status === ctFilter)
      .filter(
        (c) =>
          !q ||
          c.memberName.toLowerCase().includes(q) ||
          c.memberId.toLowerCase().includes(q) ||
          c.customTaskCode.toLowerCase().includes(q) ||
          c.taskName.toLowerCase().includes(q) ||
          c.taskDetails.toLowerCase().includes(q)
      );
  }, [customTasks, ctFilter, ctSearch]);

  const assistantUsers = useMemo(
    () => users.filter((u) => u.role === 'assistant_admin'),
    [users]
  );

  const promotableMembers = useMemo(() => {
    const q = promoteSearch.trim().toLowerCase();
    if (!q) return [];
    return users
      .filter((u) => u.role === 'member' && u.status === 'approved')
      .filter(
        (u) =>
          u.fullName.toLowerCase().includes(q) ||
          u.memberId.toLowerCase().includes(q) ||
          u.email.toLowerCase().includes(q)
      )
      .slice(0, 6);
  }, [users, promoteSearch]);

  const formatAssistantBadge = (status: CustomTaskAssistantStatus) => {
    switch (status) {
      case 'recommended_approve':
        return {
          label: 'Assistant Recommended Approval',
          cls: 'bg-emerald-500/15 border-emerald-400/35 text-emerald-300',
        };
      case 'recommended_reject':
        return {
          label: 'Assistant Recommended Rejection',
          cls: 'bg-rose-500/15 border-rose-400/35 text-rose-300',
        };
      case 'reviewed':
        return {
          label: 'Assistant Reviewed',
          cls: 'bg-sky-500/15 border-sky-400/35 text-sky-200',
        };
      default:
        return {
          label: 'Unreviewed by Assistant',
          cls: 'bg-white/6 border-white/12 text-sky-200/70',
        };
    }
  };

  const navItems: { id: AdminTab; label: string }[] = [
    { id: 'overview', label: 'Overview' },
    { id: 'best_10', label: `Best 10 (${stats.best10Count})` },
    { id: 'spin', label: 'Daily Spin' },
    { id: 'members', label: `Members (${stats.pendingMembers})` },
    { id: 'assistants', label: `Assistant Admins (${stats.activeAssistantsCount})` },
    { id: 'tasks', label: `Tasks (${tasks.length})` },
    { id: 'submissions', label: `Proofs (${stats.pendingProofs})` },
    { id: 'custom_tasks', label: `Custom Tasks (${stats.pendingCustomTasks})` },
    { id: 'withdrawals', label: `Withdrawals (${stats.pendingWithdrawalsCount})` },
    { id: 'ledger', label: 'Ledger' },
  ];

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-teal-500/20 border border-teal-400/30 flex items-center justify-center text-teal-300 shrink-0">
            <ShieldCheck className="w-5 h-5" />
          </div>
          <div>
            <h1 className="text-xl sm:text-2xl font-bold text-white">Admin Control Panel</h1>
            <p className="text-xs text-sky-200/70">
              Authorized Administrator · {currentAdmin.email}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={openCreateTask}
          className="min-h-[44px] px-4 rounded-xl bg-teal-500 hover:bg-teal-400 text-slate-950 text-xs sm:text-sm font-semibold inline-flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
        >
          <Plus className="w-4 h-4" />
          <span>New Task</span>
        </button>
      </div>

      {/* Section Navigation */}
      <div className="flex items-center gap-1 p-1 rounded-xl bg-[#081022] border border-white/10 overflow-x-auto">
        {navItems.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => {
              setActiveTab(item.id);
              setBanner(null);
            }}
            className={`min-h-[42px] px-3.5 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
              activeTab === item.id
                ? 'bg-teal-500 text-slate-950'
                : 'text-sky-200/75 hover:text-white'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      {banner && (
        <div
          role="status"
          className={`fixed top-14 left-4 right-4 z-[70] max-w-lg mx-auto p-3.5 rounded-2xl border shadow-2xl backdrop-blur-md flex items-start justify-between gap-3 text-xs sm:text-sm ${
            banner.type === 'success'
              ? 'bg-[#072922]/95 border-emerald-400/40 text-emerald-100'
              : 'bg-[#2A0B14]/95 border-rose-400/40 text-rose-100'
          }`}
        >
          <span className="leading-relaxed font-medium">{banner.text}</span>
          <button
            type="button"
            onClick={() => setBanner(null)}
            className="min-h-[28px] min-w-[28px] flex items-center justify-center rounded-lg text-white/70 hover:text-white shrink-0"
            aria-label="Dismiss notification"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* 1. OVERVIEW STATS */}
      {activeTab === 'overview' && (
        <div className="space-y-6">
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            <button
              type="button"
              onClick={() => {
                setMemberFilter('pending');
                setActiveTab('members');
              }}
              className="text-left rounded-2xl bg-[#0D1730]/95 border border-amber-400/30 p-5"
            >
              <p className="text-xs text-sky-200/75">Pending Registrations</p>
              <p className="mt-2 text-2xl sm:text-3xl font-bold font-mono tabular-nums text-amber-300">
                {stats.pendingMembers}
              </p>
              <p className="mt-1 text-xs text-sky-200/60">
                {stats.approvedMembers} approved of {stats.totalMembers} members
              </p>
            </button>

            <button
              type="button"
              onClick={() => {
                setSubFilter('pending');
                setActiveTab('submissions');
              }}
              className="text-left rounded-2xl bg-[#0D1730]/95 border border-purple-400/30 p-5"
            >
              <p className="text-xs text-sky-200/75">Pending Proof Reviews</p>
              <p className="mt-2 text-2xl sm:text-3xl font-bold font-mono tabular-nums text-purple-300">
                {stats.pendingProofs}
              </p>
              <p className="mt-1 text-xs text-sky-200/60">
                {stats.approvedProofs} completed tasks credited
              </p>
            </button>

            <button
              type="button"
              onClick={() => {
                setWdrFilter('pending');
                setActiveTab('withdrawals');
              }}
              className="text-left rounded-2xl bg-[#0D1730]/95 border border-emerald-400/30 p-5"
            >
              <p className="text-xs text-sky-200/75">Pending Withdrawals</p>
              <p className="mt-2 text-2xl sm:text-3xl font-bold font-mono tabular-nums text-teal-300">
                {stats.pendingWithdrawalsCount}
              </p>
              <p className="mt-1 text-xs font-mono tabular-nums text-sky-200/60">
                {formatBdt(stats.pendingReservedBdt)} gross reserved
              </p>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('ledger')}
              className="text-left rounded-2xl bg-[#0D1730]/95 border border-blue-400/30 p-5"
            >
              <p className="text-xs text-sky-200/75">Total Rewards Credited</p>
              <p className="mt-2 text-2xl sm:text-3xl font-bold font-mono tabular-nums text-white">
                {formatBdt(stats.totalRewardsCredited)}
              </p>
              <p className="mt-1 text-xs font-mono tabular-nums text-sky-200/60">
                Paid Net: {formatBdt(stats.totalPaidNet)} · Fees: {formatBdt(stats.totalFeesCollected)}
              </p>
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
            <button
              type="button"
              onClick={() => setActiveTab('best_10')}
              className="text-left rounded-2xl bg-[#0D1730]/95 border border-amber-400/35 p-5 flex items-center justify-between gap-4"
            >
              <div>
                <p className="text-xs text-sky-200/75 inline-flex items-center gap-1.5">
                  <Trophy className="w-3.5 h-3.5 text-amber-300" />
                  <span>Best 10 ({currentDhakaBounds.monthLabel})</span>
                </p>
                <p className="mt-1.5 text-2xl font-bold font-mono tabular-nums text-amber-300">
                  {stats.best10Count} / 10
                </p>
                <p className="mt-1 text-xs text-sky-200/60">
                  Configure prizes, finalize archives & track delivery
                </p>
              </div>
              <span className="min-h-[38px] px-3 rounded-xl bg-amber-400/15 text-amber-200 text-xs font-semibold inline-flex items-center shrink-0">
                Manage Best 10
              </span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('spin')}
              className="text-left rounded-2xl bg-[#0D1730]/95 border border-pink-400/35 p-5 flex items-center justify-between gap-4"
            >
              <div>
                <p className="text-xs text-sky-200/75 inline-flex items-center gap-1.5">
                  <Sparkles className="w-3.5 h-3.5 text-pink-300" />
                  <span>Daily Spin &amp; Win</span>
                </p>
                <p className="mt-1.5 text-xl font-bold font-mono tabular-nums text-pink-200">
                  10 PM · 30 Slots
                </p>
                <p className="mt-1 text-xs text-sky-200/60">
                  Live winners, reports, CSV export &amp; pool rules
                </p>
              </div>
              <span className="min-h-[38px] px-3 rounded-xl bg-pink-500/15 text-pink-200 text-xs font-semibold inline-flex items-center shrink-0">
                Manage Spin
              </span>
            </button>

            <button
              type="button"
              onClick={() => {
                setCtFilter('pending');
                setActiveTab('custom_tasks');
              }}
              className="text-left rounded-2xl bg-[#0D1730]/95 border border-teal-400/30 p-5 flex items-center justify-between gap-4"
            >
              <div>
                <p className="text-xs text-sky-200/75">Pending Custom Task Payments</p>
                <p className="mt-1.5 text-2xl font-bold font-mono tabular-nums text-teal-300">
                  {stats.pendingCustomTasks}
                </p>
                <p className="mt-1 text-xs text-sky-200/60">
                  Final Main Admin approval required
                </p>
              </div>
              <span className="min-h-[38px] px-3 rounded-xl bg-teal-500/15 text-teal-200 text-xs font-semibold inline-flex items-center shrink-0">
                Review Custom Tasks
              </span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('assistants')}
              className="text-left rounded-2xl bg-[#0D1730]/95 border border-sky-400/30 p-5 flex items-center justify-between gap-4"
            >
              <div>
                <p className="text-xs text-sky-200/75">Assistant Admins</p>
                <p className="mt-1.5 text-2xl font-bold font-mono tabular-nums text-white">
                  {stats.activeAssistantsCount}
                </p>
                <p className="mt-1 text-xs text-sky-200/60">
                  {stats.totalAssistants} total accounts · Create & manage reviewers
                </p>
              </div>
              <span className="min-h-[38px] px-3 rounded-xl bg-white/8 text-sky-100 text-xs font-semibold inline-flex items-center shrink-0">
                Manage Assistants
              </span>
            </button>
          </div>

          {/* Deep Database Space & Quota Cleanup Card */}
          <div className="rounded-2xl bg-[#0D1730]/95 border border-teal-400/25 p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="space-y-1">
              <h2 className="text-sm sm:text-base font-semibold text-white">
                ডাটাবেস স্পেস ও ডেইলি কোটা সেভার (Deep Space Cleanup)
              </h2>
              <p className="text-xs text-sky-200/70 leading-relaxed max-w-2xl">
                পুরাতন Approved/Rejected টাস্কের স্ক্রিনশট, প্রোফাইল ছবি, অডিট লগ, নোটিফিকেশন এবং পাসওয়ার্ড রিকোয়েস্ট এক ক্লিকে মুছে ফেলে ডাটাবেসের জায়গা খালি করুন। মেম্বারদের ওয়ালেট ব্যালেন্স ও Best 10 হিসাব সম্পূর্ণ অক্ষত থাকবে।
              </p>
            </div>
            <button
              type="button"
              disabled={purgingApproved}
              onClick={handlePurgeApproved}
              className="min-h-[44px] px-4 rounded-xl bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/40 text-amber-200 text-xs sm:text-sm font-semibold inline-flex items-center justify-center gap-2 shrink-0 whitespace-nowrap transition-colors disabled:opacity-50"
            >
              <Trash2 className="w-4 h-4" />
              <span>
                {purgingApproved
                  ? 'স্পেস খালি করা হচ্ছে...'
                  : 'ডাটাবেস স্পেস খালি করুন (Clean Space)'}
              </span>
            </button>
          </div>
        </div>
      )}

      {/* 2. MEMBERS MANAGEMENT */}
      {activeTab === 'members' && (
        <div className="space-y-4">
          <div className="flex flex-col sm:flex-row gap-3 justify-between">
            <div className="flex items-center gap-1 p-1 rounded-xl bg-[#081022] border border-white/10 overflow-x-auto">
              {(['pending', 'approved', 'rejected', 'all'] as const).map((st) => (
                <button
                  key={st}
                  type="button"
                  onClick={() => setMemberFilter(st)}
                  className={`min-h-[38px] px-3.5 rounded-lg text-xs font-semibold capitalize whitespace-nowrap shrink-0 ${
                    memberFilter === st
                      ? 'bg-teal-500 text-slate-950'
                      : 'text-sky-200/75 hover:text-white'
                  }`}
                >
                  {st}
                </button>
              ))}
            </div>

            <div className="relative flex-1 sm:max-w-xs">
              <Search className="w-4 h-4 text-sky-200/50 absolute left-3.5 top-1/2 -translate-y-1/2" />
              <input
                type="search"
                value={memberSearch}
                onChange={(e) => setMemberSearch(e.target.value)}
                placeholder="Search ID, name, email, phone..."
                className="w-full min-h-[42px] pl-10 pr-3 rounded-xl bg-[#0D1730] border border-white/12 text-xs sm:text-sm text-white"
              />
            </div>
          </div>

          {filteredMembers.length === 0 ? (
            <div className="rounded-2xl bg-[#0D1730]/90 border border-white/10 p-10 text-center text-sm text-sky-200/70">
              No member accounts match this filter.
            </div>
          ) : (
            <div className="rounded-2xl bg-[#0D1730]/95 border border-white/10 divide-y divide-white/8 overflow-hidden">
              {filteredMembers.map((m) => {
                const mWallet = walletByUid.get(m.uid);
                return (
                  <div key={m.uid} className="p-5 space-y-3">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                      <div className="flex items-center gap-3.5 min-w-0">
                        <AvatarDisplay
                          photoAssetId={m.photoAssetId}
                          fullName={m.fullName}
                          sizeClass="w-14 h-14 text-sm"
                          zoomable
                        />
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5 text-xs text-sky-200/70">
                            <span className="font-mono tabular-nums text-teal-300 font-semibold">
                              {m.memberId}
                            </span>
                            <span aria-hidden="true">·</span>
                            <span className="capitalize">{m.status}</span>
                            <span aria-hidden="true">·</span>
                            <span>{formatShortDate(m.createdAt)}</span>
                            <span aria-hidden="true">·</span>
                            <span className={m.photoAssetId ? 'text-emerald-300' : 'text-sky-200/50'}>
                              {m.photoAssetId ? 'Photo Uploaded' : 'No Photo'}
                            </span>
                          </div>
                          <p className="text-base font-bold text-white truncate">{m.fullName}</p>
                          <p className="text-xs text-sky-200/70 truncate">
                            {m.email}
                            {m.phone ? ` · ${m.phone}` : ''}
                            {` · Balance ${formatBdt(mWallet?.availableBalance ?? 0)}`}
                          </p>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={() => setInspectedMember(m)}
                          className="min-h-[40px] px-3.5 rounded-xl bg-white/8 hover:bg-white/12 border border-white/12 text-xs font-semibold text-white whitespace-nowrap"
                        >
                          View Full Info
                        </button>

                        {m.role !== 'admin' && m.status !== 'approved' && (
                          <button
                            type="button"
                            disabled={busyId === m.uid}
                            onClick={() => handleReviewMember(m.uid, 'approved')}
                            className="min-h-[40px] px-3.5 rounded-xl bg-teal-500 hover:bg-teal-400 disabled:opacity-50 text-slate-950 text-xs font-semibold cursor-pointer"
                          >
                            {busyId === m.uid && busyDecision === 'approved'
                              ? 'Approving...'
                              : 'Approve'}
                          </button>
                        )}

                        {m.role !== 'admin' && m.status !== 'rejected' && (
                          <button
                            type="button"
                            disabled={busyId === m.uid}
                            onClick={() => {
                              setRejectingMemberUid(m.uid);
                              setMemberRejectReason(m.rejectionReason || '');
                              setCardError(null);
                            }}
                            className="min-h-[40px] px-3.5 rounded-xl bg-rose-500/15 hover:bg-rose-500/25 disabled:opacity-50 text-rose-300 text-xs font-semibold cursor-pointer"
                          >
                            Reject
                          </button>
                        )}
                      </div>
                    </div>

                    {cardError?.id === m.uid && (
                      <div className="p-3 rounded-xl bg-rose-500/12 border border-rose-400/30 text-xs text-rose-200">
                        {cardError.text}
                      </div>
                    )}

                    {rejectingMemberUid === m.uid && (
                      <div className="p-3.5 rounded-xl bg-rose-500/10 border border-rose-400/25 space-y-2.5">
                        <input
                          type="text"
                          maxLength={MAX_REASON_LENGTH}
                          value={memberRejectReason}
                          onChange={(e) => setMemberRejectReason(e.target.value)}
                          placeholder="Optional rejection reason (or tap Confirm Reject directly)..."
                          className="w-full min-h-[42px] px-3 rounded-xl bg-[#070E20] border border-white/15 text-xs sm:text-sm text-white"
                        />
                        <div className="flex items-center justify-end gap-2">
                          <button
                            type="button"
                            disabled={busyId === m.uid}
                            onClick={() => {
                              setRejectingMemberUid(null);
                              setMemberRejectReason('');
                            }}
                            className="min-h-[40px] px-3.5 rounded-xl bg-white/8 hover:bg-white/12 text-xs font-medium text-white"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            disabled={busyId === m.uid}
                            onClick={() => handleReviewMember(m.uid, 'rejected')}
                            className="min-h-[40px] px-4 rounded-xl bg-rose-500 hover:bg-rose-400 disabled:opacity-50 text-slate-950 text-xs font-semibold whitespace-nowrap cursor-pointer"
                          >
                            {busyId === m.uid && busyDecision === 'rejected'
                              ? 'Rejecting...'
                              : 'Confirm Reject'}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* 3. TASK MANAGEMENT */}
      {activeTab === 'tasks' && (
        <div className="space-y-4">
          <div className="rounded-2xl bg-[#0D1730]/90 border border-white/10 p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-base font-bold text-white">Official Tasks Management</h2>
                <span className="text-xs bg-teal-500/15 border border-teal-400/30 text-teal-300 font-semibold px-2 py-0.5 rounded-md">
                  ৪৮ ঘণ্টা অটো-ডিজেবল নীতি
                </span>
              </div>
              <p className="text-xs text-sky-200/70 mt-1 leading-relaxed">
                প্রতিটি কাজ পোস্টের পর মেম্বারদের জন্য ৪৮ ঘণ্টা সক্রিয় থাকে এবং ৪৮ ঘণ্টা পর স্বয়ংক্রিয়ভাবে ডিজেবল হয়ে যায়।
              </p>
              <div className="flex flex-wrap items-center gap-3 mt-2 text-xs font-mono">
                <span className="text-sky-200/60">
                  মোট টাস্ক: <strong className="text-white font-sans">{tasks.length}</strong>
                </span>
                <span className="text-sky-200/60">·</span>
                <span className="text-emerald-400 font-sans">
                  সক্রিয় (৪৮ ঘণ্টার মধ্যে): <strong>{stats.activeTasks}</strong>
                </span>
                <span className="text-sky-200/60">·</span>
                <span className="text-amber-400 font-sans">
                  মেয়াদ শেষ (ডিজেবল): <strong>{stats.expiredTasks}</strong>
                </span>
              </div>
            </div>

            <button
              type="button"
              onClick={openCreateTask}
              className="min-h-[44px] px-4 rounded-xl bg-teal-500 hover:bg-teal-400 text-slate-950 text-xs sm:text-sm font-semibold inline-flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
            >
              <Plus className="w-4 h-4" />
              <span>Create New Task</span>
            </button>
          </div>

          {tasks.length === 0 ? (
            <div className="rounded-2xl bg-[#0D1730]/90 border border-white/10 p-10 text-center space-y-3">
              <p className="text-base font-semibold text-white">No tasks created yet</p>
              <button
                type="button"
                onClick={openCreateTask}
                className="min-h-[44px] px-4 rounded-xl bg-teal-500 text-slate-950 text-xs font-semibold"
              >
                Create First Task
              </button>
            </div>
          ) : (
            <div className="rounded-2xl bg-[#0D1730]/95 border border-white/10 divide-y divide-white/8 overflow-hidden">
              {tasks.map((task) => {
                const rem = getTaskRemainingTime(task);
                const expired = isTaskExpired(task);
                return (
                  <div
                    key={task.taskId}
                    className="p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2 text-xs font-mono tabular-nums">
                        <span className="text-teal-300 font-semibold">{task.taskCode}</span>
                        <span aria-hidden="true">·</span>
                        {expired ? (
                          <span className="text-amber-300 bg-amber-400/10 border border-amber-400/25 px-2 py-0.5 rounded text-[11px] font-sans font-semibold inline-flex items-center gap-1">
                            <Clock className="w-3 h-3 text-amber-400" />
                            মেয়াদ শেষ (Expired - 48h over)
                          </span>
                        ) : task.isActive ? (
                          <span className="text-emerald-400 bg-emerald-500/10 border border-emerald-500/25 px-2 py-0.5 rounded text-[11px] font-sans font-semibold inline-flex items-center gap-1">
                            <Clock className="w-3 h-3 text-emerald-400" />
                            Active · {rem.formatted}
                          </span>
                        ) : (
                          <span className="text-sky-200/50 bg-white/5 px-2 py-0.5 rounded text-[11px] font-sans">
                            Inactive (বন্ধ)
                          </span>
                        )}
                        <span aria-hidden="true">·</span>
                        <span className="text-sky-200/60 font-sans">পোস্ট: {formatShortDate(task.createdAt)}</span>
                      </div>
                      <h3 className="text-base font-bold text-white">{task.title}</h3>
                      <p className="text-xs text-sky-200/75 line-clamp-2">{task.instructions}</p>
                      <a
                        href={task.externalLink}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-xs text-teal-300 hover:underline"
                      >
                        <span className="truncate max-w-xs">{task.externalLink}</span>
                        <ExternalLink className="w-3 h-3 shrink-0" />
                      </a>
                    </div>

                    <div className="flex flex-wrap items-center gap-2.5 shrink-0">
                      <span className="text-lg font-bold font-mono tabular-nums text-white mr-2">
                        {formatBdt(task.rewardAmount)}
                      </span>
                      {expired && (
                        <button
                          type="button"
                          onClick={() => handleRepublishTask(task)}
                          className="min-h-[40px] px-3.5 rounded-xl bg-teal-500 hover:bg-teal-400 text-slate-950 text-xs font-semibold inline-flex items-center gap-1.5 transition-colors"
                          title="এই কাজটিকে নতুন করে ৪৮ ঘণ্টার জন্য প্রকাশ করুন"
                        >
                          <RefreshCw className="w-3.5 h-3.5" />
                          <span>পুনরায় ৪৮ ঘণ্টা চালু করুন</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => openEditTask(task)}
                        className="min-h-[40px] px-3 rounded-xl bg-white/8 hover:bg-white/12 text-xs font-medium text-white inline-flex items-center gap-1.5"
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                        <span>Edit</span>
                      </button>
                      <button
                        type="button"
                        disabled={busyId === task.taskId}
                        onClick={() => handleToggleTaskStatus(task)}
                        className={`min-h-[40px] px-3.5 rounded-xl text-xs font-semibold ${
                          task.isActive
                            ? 'bg-amber-500/15 text-amber-300 hover:bg-amber-500/25'
                            : 'bg-emerald-500/20 text-emerald-300 hover:bg-emerald-500/30'
                        }`}
                      >
                        {task.isActive ? 'Deactivate' : 'Activate'}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* 4. PROOF SUBMISSIONS REVIEW */}
      {activeTab === 'submissions' && (
        <div className="space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-1 p-1 rounded-xl bg-[#081022] border border-white/10 w-fit">
              {(['pending', 'rejected'] as const).map((st) => (
                <button
                  key={st}
                  type="button"
                  onClick={() => setSubFilter(st)}
                  className={`min-h-[38px] px-3.5 rounded-lg text-xs font-semibold capitalize whitespace-nowrap ${
                    subFilter === st
                      ? 'bg-teal-500 text-slate-950'
                      : 'text-sky-200/75 hover:text-white'
                  }`}
                >
                  {st === 'pending' ? `Pending Review (${stats.pendingProofs})` : 'Rejected'}
                </button>
              ))}
            </div>

            {legacyApprovedCount > 0 && (
              <button
                type="button"
                disabled={purgingApproved}
                onClick={handlePurgeApproved}
                className="min-h-[40px] px-3.5 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-400/30 text-amber-200 text-xs font-semibold inline-flex items-center gap-2 w-fit"
              >
                <Trash2 className="w-3.5 h-3.5" />
                {purgingApproved
                  ? 'Cleaning Old Approved Proofs...'
                  : `Delete Old Approved Proof(s) & Screenshots (${legacyApprovedCount})`}
              </button>
            )}
          </div>

          <p className="text-xs text-sky-200/65">
            Approved task submissions and proof screenshots are automatically deleted right after crediting the member&apos;s wallet to save database quota.
          </p>

          {submissions.filter((s) => s.status === subFilter).length === 0 ? (
            <div className="rounded-2xl bg-[#0D1730]/90 border border-white/10 p-10 text-center text-sm text-sky-200/70">
              No proof submissions in this status.
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {submissions
                .filter((s) => s.status === subFilter)
                .map((sub) => {
                  const subMember = userByUid.get(sub.userId);
                  return (
                  <div
                    key={sub.submissionId}
                    className="rounded-2xl bg-[#0D1730]/95 border border-white/10 p-5 flex flex-col justify-between gap-4"
                  >
                    <div className="space-y-3">
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex items-start gap-3 min-w-0">
                          <AvatarDisplay
                            photoAssetId={subMember?.photoAssetId}
                            fullName={sub.memberName}
                            sizeClass="w-10 h-10 text-xs"
                            zoomable
                          />
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-1.5 text-xs font-mono tabular-nums text-sky-200/70">
                              <span>{sub.taskCode}</span>
                              <span aria-hidden="true">·</span>
                              <button
                                type="button"
                                onClick={() => subMember && setInspectedMember(subMember)}
                                className="text-teal-300 hover:underline font-semibold text-left"
                              >
                                {sub.memberId} ({sub.memberName})
                              </button>
                            </div>
                            <h3 className="text-base font-bold text-white mt-0.5">{sub.taskTitle}</h3>
                            <p className="text-[11px] font-mono tabular-nums text-sky-200/55">
                              Submitted {formatDateTime(sub.createdAt)}
                            </p>
                          </div>
                        </div>
                        <span className="text-lg font-bold font-mono tabular-nums text-teal-300 shrink-0">
                          {formatBdt(sub.rewardAmount)}
                        </span>
                      </div>

                      <ProofScreenshotViewer
                        assetId={sub.screenshotAssetId}
                        title={`${sub.memberName} (${sub.memberId}) · ${sub.taskTitle}`}
                      />

                      {sub.proofLink && (
                        <div className="p-3 rounded-xl bg-teal-500/10 border border-teal-400/25 flex items-center justify-between gap-2">
                          <div className="min-w-0">
                            <p className="text-[11px] text-sky-200/70">Shared Proof Link</p>
                            <a
                              href={sub.proofLink}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="text-xs font-medium text-teal-300 hover:underline truncate block"
                            >
                              {sub.proofLink}
                            </a>
                          </div>
                          <a
                            href={sub.proofLink}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="min-h-[36px] px-3 rounded-lg bg-teal-500 hover:bg-teal-400 text-slate-950 text-xs font-semibold inline-flex items-center gap-1 shrink-0 whitespace-nowrap"
                          >
                            <span>Open Link</span>
                            <ExternalLink className="w-3.5 h-3.5" />
                          </a>
                        </div>
                      )}

                      {sub.submissionNote && (
                        <p className="text-xs text-sky-100 bg-white/[0.03] p-3 rounded-xl">
                          Member note: {sub.submissionNote}
                        </p>
                      )}

                      {sub.status !== 'pending' && (
                        <div className="p-3 rounded-xl bg-[#070E20] border border-white/10 space-y-1 text-xs">
                          <p
                            className={`font-semibold inline-flex items-center gap-1.5 ${
                              sub.status === 'approved' ? 'text-emerald-400' : 'text-rose-400'
                            }`}
                          >
                            {sub.status === 'approved' ? (
                              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                            ) : (
                              <XCircle className="w-3.5 h-3.5 shrink-0" />
                            )}
                            <span className="capitalize">
                              {sub.reviewAction || sub.status} ·{' '}
                              {sub.status === 'approved'
                                ? `Credited ${formatBdt(sub.rewardAmount)}`
                                : 'No Wallet Credit'}
                            </span>
                          </p>
                          {(sub.reviewerId || sub.reviewedBy) && (
                            <p className="text-[11px] font-mono tabular-nums text-sky-200/65">
                              Reviewer: {sub.reviewerId || sub.reviewedBy}
                              {sub.reviewerName ? ` (${sub.reviewerName})` : ''}
                              {sub.reviewerRole
                                ? ` · ${sub.reviewerRole === 'admin' ? 'Main Admin' : 'Assistant Admin'}`
                                : ''}
                            </p>
                          )}
                          {sub.reviewedAt && (
                            <p className="text-[11px] font-mono tabular-nums text-sky-200/55">
                              Reviewed At: {formatDateTime(sub.reviewedAt)}
                            </p>
                          )}
                          {sub.status === 'rejected' && sub.rejectionReason && (
                            <p className="text-xs text-rose-300 pt-1">
                              Reason: {sub.rejectionReason}
                            </p>
                          )}
                        </div>
                      )}
                    </div>

                    {sub.status === 'pending' && (
                      <div className="pt-3 border-t border-white/10 space-y-3">
                        {cardError?.id === sub.submissionId && (
                          <div className="p-3 rounded-xl bg-rose-500/12 border border-rose-400/30 text-xs text-rose-200">
                            {cardError.text}
                          </div>
                        )}

                        <div className="grid grid-cols-2 gap-2.5">
                          <button
                            type="button"
                            disabled={busyId === sub.submissionId}
                            onClick={() => handleReviewSubmission(sub.submissionId, 'approved')}
                            className="min-h-[46px] px-3 rounded-xl bg-teal-500 hover:bg-teal-400 active:scale-[0.99] disabled:opacity-50 text-slate-950 text-xs font-semibold transition-all cursor-pointer"
                          >
                            {busyId === sub.submissionId && busyDecision === 'approved'
                              ? 'Approving...'
                              : `Approve & Credit ${formatBdt(sub.rewardAmount)}`}
                          </button>
                          <button
                            type="button"
                            disabled={busyId === sub.submissionId}
                            onClick={() => {
                              setRejectingSubId(sub.submissionId);
                              setSubRejectReason('');
                              setCardError(null);
                            }}
                            className={`min-h-[46px] px-3 rounded-xl text-xs font-semibold transition-all disabled:opacity-50 cursor-pointer ${
                              rejectingSubId === sub.submissionId
                                ? 'bg-rose-500/30 border border-rose-400/40 text-rose-200'
                                : 'bg-rose-500/15 hover:bg-rose-500/25 text-rose-300'
                            }`}
                          >
                            Reject Proof
                          </button>
                        </div>

                        {rejectingSubId === sub.submissionId && (
                          <div className="p-3.5 rounded-xl bg-rose-500/10 border border-rose-400/25 space-y-2.5">
                            <input
                              type="text"
                              required
                              maxLength={MAX_REASON_LENGTH}
                              value={subRejectReason}
                              onChange={(e) => setSubRejectReason(e.target.value)}
                              placeholder="Required rejection reason (minimum 3 characters)..."
                              className="w-full min-h-[42px] px-3 rounded-xl bg-[#070E20] border border-white/15 text-xs text-white"
                            />
                            <div className="grid grid-cols-2 gap-2">
                              <button
                                type="button"
                                disabled={busyId === sub.submissionId}
                                onClick={() => {
                                  setRejectingSubId(null);
                                  setSubRejectReason('');
                                }}
                                className="min-h-[42px] px-3 rounded-xl bg-white/8 hover:bg-white/12 text-xs font-medium text-white"
                              >
                                Cancel
                              </button>
                              <button
                                type="button"
                                disabled={busyId === sub.submissionId}
                                onClick={() => handleReviewSubmission(sub.submissionId, 'rejected')}
                                className="min-h-[42px] px-3.5 rounded-xl bg-rose-500 hover:bg-rose-400 disabled:opacity-50 text-slate-950 text-xs font-semibold whitespace-nowrap cursor-pointer"
                              >
                                {busyId === sub.submissionId && busyDecision === 'rejected'
                                  ? 'Rejecting...'
                                  : 'Confirm Reject'}
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                  );
                })}
            </div>
          )}
        </div>
      )}

      {/* 4B. CUSTOM TASKS REVIEW & FINAL PAYMENT APPROVAL */}
      {activeTab === 'custom_tasks' && (
        <div className="space-y-4">
          <div className="flex flex-col sm:flex-row gap-3 justify-between">
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-1 p-1 rounded-xl bg-[#081022] border border-white/10 w-fit overflow-x-auto">
                {(['pending', 'rejected'] as const).map((st) => (
                  <button
                    key={st}
                    type="button"
                    onClick={() => setCtFilter(st)}
                    className={`min-h-[38px] px-3.5 rounded-lg text-xs font-semibold capitalize whitespace-nowrap ${
                      ctFilter === st
                        ? 'bg-teal-500 text-slate-950'
                        : 'text-sky-200/75 hover:text-white'
                    }`}
                  >
                    {st === 'pending'
                      ? `Pending Payment (${stats.pendingCustomTasks})`
                      : 'Rejected'}
                  </button>
                ))}
              </div>

              {legacyApprovedCount > 0 && (
                <button
                  type="button"
                  disabled={purgingApproved}
                  onClick={handlePurgeApproved}
                  className="min-h-[38px] px-3 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-400/30 text-amber-200 text-xs font-semibold inline-flex items-center gap-1.5"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  {purgingApproved
                    ? 'Cleaning...'
                    : `Delete Old Approved (${legacyApprovedCount})`}
                </button>
              )}
            </div>

            <div className="relative flex-1 sm:max-w-xs">
              <Search className="w-4 h-4 text-sky-200/50 absolute left-3.5 top-1/2 -translate-y-1/2" />
              <input
                type="search"
                value={ctSearch}
                onChange={(e) => setCtSearch(e.target.value)}
                placeholder="Search member, ID, custom task..."
                className="w-full min-h-[42px] pl-10 pr-3 rounded-xl bg-[#0D1730] border border-white/12 text-xs sm:text-sm text-white"
              />
            </div>
          </div>

          <p className="text-xs text-sky-200/65">
            Approved custom task requests and proof screenshots are automatically deleted right after crediting the member&apos;s wallet.
          </p>

          {filteredCustomTasks.length === 0 ? (
            <div className="rounded-2xl bg-[#0D1730]/90 border border-white/10 p-10 text-center text-sm text-sky-200/70">
              No custom task submissions in this status.
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {filteredCustomTasks.map((ct) => {
                const ctMember = userByUid.get(ct.userId);
                const badge = formatAssistantBadge(ct.assistantStatus);
                const currentAmountStr =
                  ctApprovedAmounts[ct.customTaskId] !== undefined
                    ? ctApprovedAmounts[ct.customTaskId]
                    : String(ct.requestedAmount);

                return (
                  <div
                    key={ct.customTaskId}
                    className="rounded-2xl bg-[#0D1730]/95 border border-white/10 p-5 flex flex-col justify-between gap-4"
                  >
                    <div className="space-y-3">
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex items-start gap-3 min-w-0">
                          <AvatarDisplay
                            photoAssetId={ctMember?.photoAssetId}
                            fullName={ct.memberName}
                            sizeClass="w-10 h-10 text-xs"
                            zoomable
                          />
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-1.5 text-xs font-mono tabular-nums text-sky-200/70">
                              <span className="text-teal-300 font-semibold">
                                {ct.customTaskCode}
                              </span>
                              <span aria-hidden="true">·</span>
                              <button
                                type="button"
                                onClick={() => ctMember && setInspectedMember(ctMember)}
                                className="text-white hover:underline font-semibold text-left"
                              >
                                {ct.memberId} ({ct.memberName})
                              </button>
                            </div>
                            <h3 className="text-base font-bold text-white mt-0.5">{ct.taskName}</h3>
                            <p className="text-[11px] font-mono tabular-nums text-sky-200/55">
                              Submitted {formatDateTime(ct.createdAt)}
                            </p>
                          </div>
                        </div>

                        <div className="text-right shrink-0">
                          <p className="text-[11px] text-sky-200/65">Requested</p>
                          <p className="text-lg font-bold font-mono tabular-nums text-amber-300">
                            {formatBdt(ct.requestedAmount)}
                          </p>
                        </div>
                      </div>

                      <div className="p-3.5 rounded-xl bg-white/[0.03] border border-white/8 space-y-1">
                        <p className="text-[11px] font-semibold text-sky-200/70">Task Details</p>
                        <p className="text-xs sm:text-sm text-sky-100 whitespace-pre-line leading-relaxed">
                          {ct.taskDetails}
                        </p>
                      </div>

                      {ct.screenshotAssetId ? (
                        <ProofScreenshotViewer
                          assetId={ct.screenshotAssetId}
                          title={`${ct.memberName} (${ct.memberId}) · ${ct.taskName}`}
                        />
                      ) : (
                        <div className="p-3 rounded-xl bg-[#070E20] border border-white/10 text-xs text-sky-200/60 text-center">
                          No screenshot uploaded (Optional proof)
                        </div>
                      )}

                      {/* Assistant Admin Inspection Summary */}
                      <div className="p-3 rounded-xl bg-[#070E20]/80 border border-white/10 space-y-1.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span
                            className={`px-2.5 py-1 rounded-lg border text-[11px] font-semibold ${badge.cls}`}
                          >
                            {badge.label}
                          </span>
                          {ct.assistantReviewedAt && (
                            <span className="text-[11px] font-mono tabular-nums text-sky-200/60">
                              {ct.assistantReviewerId || 'Assistant'}{' '}
                              {ct.assistantReviewerName ? `(${ct.assistantReviewerName})` : ''} ·{' '}
                              {formatDateTime(ct.assistantReviewedAt)}
                            </span>
                          )}
                        </div>
                        {ct.assistantNote && (
                          <p className="text-xs text-sky-100/85">
                            Assistant Note: {ct.assistantNote}
                          </p>
                        )}
                      </div>

                      {ct.status !== 'pending' && (
                        <div className="p-3 rounded-xl bg-[#070E20] border border-white/10 space-y-1 text-xs">
                          <p
                            className={`font-semibold inline-flex items-center gap-1.5 ${
                              ct.status === 'approved' ? 'text-emerald-400' : 'text-rose-400'
                            }`}
                          >
                            {ct.status === 'approved' ? (
                              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                            ) : (
                              <XCircle className="w-3.5 h-3.5 shrink-0" />
                            )}
                            <span>
                              {ct.status === 'approved'
                                ? `Approved & Credited ${formatBdt(ct.approvedAmount)}`
                                : 'Rejected — No Wallet Credit'}
                            </span>
                          </p>
                          <p className="text-[11px] font-mono tabular-nums text-sky-200/65">
                            Main Admin: {ct.reviewerId || 'ADMIN'}
                            {ct.reviewerName ? ` (${ct.reviewerName})` : ''} ·{' '}
                            {formatDateTime(ct.reviewedAt)}
                          </p>
                          {ct.transactionId && (
                            <p className="text-[11px] font-mono tabular-nums text-teal-300/85">
                              Ledger Ref: {ct.transactionId}
                            </p>
                          )}
                          {ct.status === 'rejected' && ct.rejectionReason && (
                            <p className="text-xs text-rose-300 pt-1">
                              Reason: {ct.rejectionReason}
                            </p>
                          )}
                        </div>
                      )}
                    </div>

                    {ct.status === 'pending' && (
                      <div className="pt-3 border-t border-white/10 space-y-3">
                        {cardError?.id === ct.customTaskId && (
                          <div className="p-3 rounded-xl bg-rose-500/12 border border-rose-400/30 text-xs text-rose-200">
                            {cardError.text}
                          </div>
                        )}

                        <div>
                          <label className="block text-[11px] font-medium text-sky-200/80 mb-1">
                            Approved Payment Amount (BDT)
                          </label>
                          <input
                            type="number"
                            min={1}
                            max={100000}
                            step={1}
                            value={currentAmountStr}
                            onChange={(e) =>
                              setCtApprovedAmounts((prev) => ({
                                ...prev,
                                [ct.customTaskId]: e.target.value,
                              }))
                            }
                            className="w-full min-h-[42px] px-3.5 rounded-xl bg-[#070E20] border border-white/15 text-sm font-mono tabular-nums font-bold text-teal-300"
                          />
                        </div>

                        <div className="grid grid-cols-2 gap-2.5">
                          <button
                            type="button"
                            disabled={busyId === ct.customTaskId}
                            onClick={() => handleCustomTaskDecision(ct, 'approved')}
                            className="min-h-[46px] px-3 rounded-xl bg-teal-500 hover:bg-teal-400 active:scale-[0.99] disabled:opacity-50 text-slate-950 text-xs font-semibold transition-all cursor-pointer"
                          >
                            {busyId === ct.customTaskId && busyDecision === 'approved'
                              ? 'Crediting...'
                              : `Approve & Pay ৳${currentAmountStr || ct.requestedAmount}`}
                          </button>
                          <button
                            type="button"
                            disabled={busyId === ct.customTaskId}
                            onClick={() => {
                              setRejectingCtId(ct.customTaskId);
                              setCtRejectReason(
                                ct.assistantStatus === 'recommended_reject' ? ct.assistantNote : ''
                              );
                              setCardError(null);
                            }}
                            className={`min-h-[46px] px-3 rounded-xl text-xs font-semibold transition-all disabled:opacity-50 cursor-pointer ${
                              rejectingCtId === ct.customTaskId
                                ? 'bg-rose-500/30 border border-rose-400/40 text-rose-200'
                                : 'bg-rose-500/15 hover:bg-rose-500/25 text-rose-300'
                            }`}
                          >
                            Reject Request
                          </button>
                        </div>

                        {rejectingCtId === ct.customTaskId && (
                          <div className="p-3.5 rounded-xl bg-rose-500/10 border border-rose-400/25 space-y-2.5">
                            <input
                              type="text"
                              required
                              maxLength={MAX_REASON_LENGTH}
                              value={ctRejectReason}
                              onChange={(e) => setCtRejectReason(e.target.value)}
                              placeholder="Required rejection reason for member notification..."
                              className="w-full min-h-[42px] px-3 rounded-xl bg-[#070E20] border border-white/15 text-xs text-white"
                            />
                            <div className="grid grid-cols-2 gap-2">
                              <button
                                type="button"
                                disabled={busyId === ct.customTaskId}
                                onClick={() => {
                                  setRejectingCtId(null);
                                  setCtRejectReason('');
                                }}
                                className="min-h-[42px] px-3 rounded-xl bg-white/8 hover:bg-white/12 text-xs font-medium text-white"
                              >
                                Cancel
                              </button>
                              <button
                                type="button"
                                disabled={busyId === ct.customTaskId}
                                onClick={() => handleCustomTaskDecision(ct, 'rejected')}
                                className="min-h-[42px] px-3.5 rounded-xl bg-rose-500 hover:bg-rose-400 disabled:opacity-50 text-slate-950 text-xs font-semibold whitespace-nowrap cursor-pointer"
                              >
                                {busyId === ct.customTaskId && busyDecision === 'rejected'
                                  ? 'Rejecting...'
                                  : 'Confirm Reject'}
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* 4C. ASSISTANT ADMIN ACCOUNTS MANAGEMENT */}
      {activeTab === 'assistants' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Left: Create New Assistant Admin + Promote Existing */}
          <div className="lg:col-span-5 space-y-5">
            <form
              onSubmit={handleCreateAssistantAdmin}
              className="rounded-2xl bg-[#0D1730]/95 border border-white/10 p-5 sm:p-6 space-y-4"
            >
              <div className="flex items-center gap-2.5">
                <UserPlus className="w-5 h-5 text-teal-300 shrink-0" />
                <div>
                  <h2 className="text-base font-bold text-white">Create Assistant Admin</h2>
                  <p className="text-xs text-sky-200/70">
                    Provision login credentials for the dedicated Assistant Admin Dashboard.
                  </p>
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-sky-200/80 mb-1">Full Name</label>
                <input
                  type="text"
                  required
                  maxLength={MAX_NAME_LENGTH}
                  value={asstFullName}
                  onChange={(e) => setAsstFullName(e.target.value)}
                  placeholder="e.g., Assistant Reviewer"
                  className="w-full min-h-[44px] px-3.5 rounded-xl bg-[#070E20] border border-white/15 text-sm text-white"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-sky-200/80 mb-1">
                  Login Email Address
                </label>
                <input
                  type="email"
                  required
                  maxLength={150}
                  value={asstEmail}
                  onChange={(e) => setAsstEmail(e.target.value)}
                  placeholder="assistant@example.com"
                  className="w-full min-h-[44px] px-3.5 rounded-xl bg-[#070E20] border border-white/15 text-sm text-white"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-sky-200/80 mb-1">
                  Initial Password (min 6 characters)
                </label>
                <input
                  type="password"
                  required
                  minLength={6}
                  maxLength={128}
                  value={asstPassword}
                  onChange={(e) => setAsstPassword(e.target.value)}
                  placeholder="Enter strong password"
                  className="w-full min-h-[44px] px-3.5 rounded-xl bg-[#070E20] border border-white/15 text-sm text-white"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-sky-200/80 mb-1">
                  Mobile Number (Optional)
                </label>
                <input
                  type="tel"
                  maxLength={15}
                  value={asstPhone}
                  onChange={(e) => setAsstPhone(e.target.value)}
                  placeholder="01712345678"
                  className="w-full min-h-[44px] px-3.5 rounded-xl bg-[#070E20] border border-white/15 text-sm font-mono tabular-nums text-white"
                />
              </div>

              <button
                type="submit"
                disabled={busyId === 'create_assistant'}
                className="w-full min-h-[46px] px-4 rounded-xl bg-teal-500 hover:bg-teal-400 disabled:opacity-50 text-slate-950 font-semibold text-sm transition-colors"
              >
                {busyId === 'create_assistant'
                  ? 'Creating Assistant Account...'
                  : 'Create Assistant Admin Account'}
              </button>
            </form>

            {/* Promote Existing Registered Member */}
            <div className="rounded-2xl bg-[#0D1730]/95 border border-white/10 p-5 space-y-3">
              <h3 className="text-sm font-bold text-white">Promote Existing Member</h3>
              <p className="text-xs text-sky-200/70">
                Search an existing approved member by ID, name, or email to assign Assistant Admin
                access.
              </p>
              <div className="relative">
                <Search className="w-4 h-4 text-sky-200/50 absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  type="search"
                  value={promoteSearch}
                  onChange={(e) => setPromoteSearch(e.target.value)}
                  placeholder="Search member ID, name, or email..."
                  className="w-full min-h-[42px] pl-10 pr-3 rounded-xl bg-[#070E20] border border-white/15 text-xs sm:text-sm text-white"
                />
              </div>

              {promotableMembers.length > 0 && (
                <div className="divide-y divide-white/8 rounded-xl bg-[#070E20] border border-white/10 px-3">
                  {promotableMembers.map((m) => (
                    <div
                      key={m.uid}
                      className="py-2.5 flex items-center justify-between gap-2 text-xs"
                    >
                      <div className="min-w-0">
                        <p className="text-white font-semibold truncate">
                          {m.fullName} ({m.memberId})
                        </p>
                        <p className="text-sky-200/65 truncate">{m.email}</p>
                      </div>
                      <button
                        type="button"
                        disabled={busyId === m.uid}
                        onClick={() => handleManageAssistantRole(m.uid, 'promote')}
                        className="min-h-[36px] px-3 rounded-lg bg-teal-500 hover:bg-teal-400 disabled:opacity-50 text-slate-950 font-semibold shrink-0"
                      >
                        Promote
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* Right: Manage Existing Assistant Admins */}
          <div className="lg:col-span-7 rounded-2xl bg-[#0D1730]/95 border border-white/10 overflow-hidden">
            <div className="px-5 py-4 border-b border-white/10 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <UserCheck className="w-4 h-4 text-teal-300" />
                <h2 className="text-base font-semibold text-white">
                  Assistant Admin Accounts ({assistantUsers.length})
                </h2>
              </div>
              <span className="text-xs font-mono tabular-nums text-teal-300">
                {stats.activeAssistantsCount} Active
              </span>
            </div>

            {assistantUsers.length === 0 ? (
              <div className="p-10 text-center space-y-2">
                <p className="text-sm font-semibold text-white">No Assistant Admins created yet</p>
                <p className="text-xs text-sky-200/65 max-w-md mx-auto">
                  Use the form on the left to create an Assistant Admin account. Assistant Admins
                  can review official task proofs and inspect custom task requests without access to
                  withdrawals, manual wallet edits, or admin creation.
                </p>
              </div>
            ) : (
              <div className="divide-y divide-white/8">
                {assistantUsers.map((asst) => {
                  const isActive =
                    asst.status === 'approved' && activeAssistantUidSet.has(asst.uid);

                  return (
                    <div key={asst.uid} className="p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                      <div className="flex items-center gap-3.5 min-w-0">
                        <AvatarDisplay
                          photoAssetId={asst.photoAssetId}
                          fullName={asst.fullName}
                          sizeClass="w-12 h-12 text-sm"
                        />
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5 text-xs font-mono tabular-nums">
                            <span className="text-teal-300 font-semibold">{asst.memberId}</span>
                            <span aria-hidden="true" className="text-sky-200/50">
                              ·
                            </span>
                            <span
                              className={
                                isActive
                                  ? 'text-emerald-400 font-semibold'
                                  : 'text-rose-300 font-semibold'
                              }
                            >
                              {isActive ? 'Active Assistant Admin' : 'Suspended'}
                            </span>
                          </div>
                          <p className="text-sm sm:text-base font-bold text-white truncate">
                            {asst.fullName}
                          </p>
                          <p className="text-xs text-sky-200/70 truncate">
                            {asst.email}
                            {asst.phone ? ` · ${asst.phone}` : ''}
                          </p>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        {isActive ? (
                          <button
                            type="button"
                            disabled={busyId === asst.uid}
                            onClick={() => handleManageAssistantRole(asst.uid, 'suspend')}
                            className="min-h-[38px] px-3.5 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 disabled:opacity-50 text-amber-300 text-xs font-semibold"
                          >
                            {busyId === asst.uid && busyDecision === 'suspend'
                              ? 'Suspending...'
                              : 'Suspend'}
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={busyId === asst.uid}
                            onClick={() => handleManageAssistantRole(asst.uid, 'reactivate')}
                            className="min-h-[38px] px-3.5 rounded-xl bg-teal-500 hover:bg-teal-400 disabled:opacity-50 text-slate-950 text-xs font-semibold"
                          >
                            {busyId === asst.uid && busyDecision === 'reactivate'
                              ? 'Activating...'
                              : 'Reactivate'}
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={busyId === asst.uid}
                          onClick={() => handleManageAssistantRole(asst.uid, 'demote')}
                          className="min-h-[38px] px-3.5 rounded-xl bg-rose-500/15 hover:bg-rose-500/25 disabled:opacity-50 text-rose-300 text-xs font-semibold"
                        >
                          {busyId === asst.uid && busyDecision === 'demote'
                            ? 'Updating...'
                            : 'Demote to Member'}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* 6. WITHDRAWAL REQUESTS & PAYOUT PROCESSING */}
      {activeTab === 'withdrawals' && (
        <div className="space-y-4">
          <div className="flex items-center gap-1 p-1 rounded-xl bg-[#081022] border border-white/10 w-fit">
            {(['pending', 'paid', 'rejected'] as const).map((st) => (
              <button
                key={st}
                type="button"
                onClick={() => setWdrFilter(st)}
                className={`min-h-[38px] px-3.5 rounded-lg text-xs font-semibold capitalize whitespace-nowrap ${
                  wdrFilter === st
                    ? 'bg-teal-500 text-slate-950'
                    : 'text-sky-200/75 hover:text-white'
                }`}
              >
                {st}
              </button>
            ))}
          </div>

          {withdrawals.filter((w) => w.status === wdrFilter).length === 0 ? (
            <div className="rounded-2xl bg-[#0D1730]/90 border border-white/10 p-10 text-center text-sm text-sky-200/70">
              No withdrawal requests in this status.
            </div>
          ) : (
            <div className="rounded-2xl bg-[#0D1730]/95 border border-white/10 divide-y divide-white/8 overflow-hidden">
              {withdrawals
                .filter((w) => w.status === wdrFilter)
                .map((w) => {
                  const wMember = userByUid.get(w.userId);
                  return (
                  <div key={w.withdrawalId} className="p-5 space-y-3">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div className="flex items-start gap-3 min-w-0">
                        <AvatarDisplay
                          photoAssetId={wMember?.photoAssetId}
                          fullName={w.memberName}
                          sizeClass="w-11 h-11 text-xs"
                          zoomable
                        />
                        <div className="space-y-1 min-w-0">
                          <p className="text-xs font-mono tabular-nums text-sky-200/70">
                            <span className="text-teal-300 font-semibold">{w.transactionCode}</span>
                            <span aria-hidden="true"> · </span>
                            <button
                              type="button"
                              onClick={() => wMember && setInspectedMember(wMember)}
                              className="text-white hover:underline font-semibold"
                            >
                              {w.memberId} · {w.memberName}
                            </button>
                          </p>
                          <p className="text-sm font-bold text-white font-mono tabular-nums">
                            {w.payoutMethod} Account: {w.accountNumber}
                          </p>
                          <p className="text-xs text-sky-200/60 font-mono tabular-nums">
                            Requested {formatDateTime(w.createdAt)}
                          </p>
                        </div>
                      </div>

                      <div className="sm:text-right font-mono tabular-nums space-y-0.5 shrink-0">
                        <p className="text-xs text-sky-200/75">
                          Gross {formatBdt(w.grossAmount)} · Fee {formatBdt(w.feeAmount)}
                        </p>
                        <p className="text-lg font-bold text-teal-300">
                          Send Net: {formatBdt(w.netAmount)}
                        </p>
                      </div>
                    </div>

                    {w.paymentReference && (
                      <p className="text-xs font-mono tabular-nums text-emerald-300">
                        Paid Reference (TrxID): {w.paymentReference}
                      </p>
                    )}
                    {w.adminNote && <p className="text-xs text-sky-200/75">Note: {w.adminNote}</p>}

                    {w.status === 'pending' && (
                      <div className="pt-2 flex flex-wrap gap-2.5">
                        <button
                          type="button"
                          onClick={() => {
                            setActionWithdrawal({ item: w, mode: 'paid' });
                            setWdrPaymentRef('');
                            setWdrAdminNote('');
                            setWdrModalError(null);
                          }}
                          className="min-h-[42px] px-4 rounded-xl bg-teal-500 hover:bg-teal-400 text-slate-950 text-xs font-semibold"
                        >
                          Mark Paid (Sent {formatBdt(w.netAmount)})
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setActionWithdrawal({ item: w, mode: 'rejected' });
                            setWdrPaymentRef('');
                            setWdrAdminNote('');
                            setWdrModalError(null);
                          }}
                          className="min-h-[42px] px-4 rounded-xl bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 text-xs font-semibold"
                        >
                          Reject & Refund {formatBdt(w.grossAmount)}
                        </button>
                      </div>
                    )}
                  </div>
                  );
                })}
            </div>
          )}
        </div>
      )}

      {/* 7. WALLET TRANSACTION LEDGER */}
      {activeTab === 'ledger' && (
        <div className="space-y-4">
          <div className="relative max-w-sm">
            <Search className="w-4 h-4 text-sky-200/50 absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              type="search"
              value={ledgerSearch}
              onChange={(e) => setLedgerSearch(e.target.value)}
              placeholder="Search member ID or description..."
              className="w-full min-h-[42px] pl-10 pr-3 rounded-xl bg-[#0D1730] border border-white/12 text-xs sm:text-sm text-white"
            />
          </div>

          <div className="rounded-2xl bg-[#0D1730]/95 border border-white/10 divide-y divide-white/8 overflow-hidden">
            {filteredLedger.length === 0 ? (
              <div className="p-10 text-center text-sm text-sky-200/70">No transactions found.</div>
            ) : (
              filteredLedger.map((tx) => (
                <div
                  key={tx.transactionId}
                  className="px-5 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                >
                  <div>
                    <p className="text-xs sm:text-sm font-medium text-white">{tx.description}</p>
                    <p className="text-[11px] font-mono tabular-nums text-sky-200/60">
                      {tx.memberId} · {tx.type} · {formatDateTime(tx.approvedAt || tx.createdAt)}
                      {tx.submissionId ? ` · Submission ${tx.submissionId}` : ''}
                    </p>
                  </div>
                  <span
                    className={`font-mono tabular-nums font-bold text-sm shrink-0 ${
                      tx.direction === 'credit'
                        ? 'text-emerald-400'
                        : tx.direction === 'debit'
                        ? 'text-amber-300'
                        : 'text-teal-300'
                    }`}
                  >
                    {tx.direction === 'credit'
                      ? `+${formatBdt(tx.amount)}`
                      : tx.direction === 'debit'
                      ? `-${formatBdt(tx.amount)}`
                      : `Settled ${formatBdt(tx.netAmount)}`}
                  </span>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* 10. BEST 10 MONTHLY LEADERBOARD MANAGEMENT */}
      {activeTab === 'best_10' && (
        <AdminBest10Section
          users={users}
          transactions={transactions}
          onBanner={setBanner}
        />
      )}

      {/* 11. DAILY SPIN & WIN CONTROL PANEL */}
      {activeTab === 'spin' && <AdminSpinSection onBanner={setBanner} />}

      {/* MODAL: Create / Edit Task */}
      {taskModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4"
          onClick={() => setTaskModalOpen(false)}
        >
          <div
            className="w-full sm:max-w-lg rounded-t-3xl sm:rounded-3xl bg-[#0C1630] border-t sm:border border-white/15 p-6 max-h-[90dvh] overflow-y-auto space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h2 className="text-lg font-bold text-white">
                {editingTask ? `Edit ${editingTask.taskCode}` : 'Create New Task'}
              </h2>
              <button
                type="button"
                onClick={() => setTaskModalOpen(false)}
                className="min-h-[44px] min-w-[44px] -mr-2 flex items-center justify-center text-sky-200/75 hover:text-white"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-3 rounded-xl bg-teal-500/10 border border-teal-400/20 text-xs text-teal-200 flex items-start gap-2">
              <Clock className="w-4 h-4 shrink-0 text-teal-300 mt-0.5" />
              <span>
                <strong>৪৮ ঘণ্টা অটো-ডিজেবল নীতি:</strong> প্রতিটি টাস্ক তৈরি বা প্রকাশ করার পর থেকে মেম্বারদের জন্য ঠিক ৪৮ ঘণ্টা সক্রিয় থাকবে এবং ৪৮ ঘণ্টা পর এটি স্বয়ংক্রিয়ভাবে ডিজেবল হয়ে যাবে।
              </span>
            </div>

            <form onSubmit={handleSaveTask} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-sky-200/80 mb-1">Task Title</label>
                <input
                  type="text"
                  required
                  maxLength={MAX_TASK_TITLE_LENGTH}
                  value={taskTitle}
                  onChange={(e) => setTaskTitle(e.target.value)}
                  placeholder="e.g., Follow Official Page & Screenshot Confirmation"
                  className="w-full min-h-[44px] px-3.5 rounded-xl bg-[#070E20] border border-white/15 text-sm text-white"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-sky-200/80 mb-1">
                    Reward Amount (৳)
                  </label>
                  <input
                    type="number"
                    required
                    min={1}
                    step={1}
                    value={taskReward}
                    onChange={(e) => setTaskReward(e.target.value)}
                    className="w-full min-h-[44px] px-3.5 rounded-xl bg-[#070E20] border border-white/15 text-sm font-mono tabular-nums text-white"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-sky-200/80 mb-1">Status</label>
                  <button
                    type="button"
                    onClick={() => setTaskActive((v) => !v)}
                    className={`w-full min-h-[44px] px-3.5 rounded-xl border text-xs font-semibold ${
                      taskActive
                        ? 'bg-emerald-500/15 border-emerald-400/40 text-emerald-300'
                        : 'bg-white/5 border-white/15 text-sky-200/70'
                    }`}
                  >
                    {taskActive ? 'Active (Visible to Members)' : 'Inactive (Hidden)'}
                  </button>
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-sky-200/80 mb-1">
                  External Task Link
                </label>
                <input
                  type="url"
                  required
                  value={taskLink}
                  onChange={(e) => setTaskLink(e.target.value)}
                  placeholder="https://..."
                  className="w-full min-h-[44px] px-3.5 rounded-xl bg-[#070E20] border border-white/15 text-sm text-white"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-sky-200/80 mb-1">
                  Step-by-Step Instructions
                </label>
                <textarea
                  rows={4}
                  required
                  maxLength={MAX_TASK_INSTRUCTIONS_LENGTH}
                  value={taskInstructions}
                  onChange={(e) => setTaskInstructions(e.target.value)}
                  placeholder="Describe clearly what the member must complete and what must be visible in the screenshot..."
                  className="w-full p-3.5 rounded-xl bg-[#070E20] border border-white/15 text-sm text-white"
                />
              </div>

              <button
                type="submit"
                disabled={busyId === 'save_task'}
                className="w-full min-h-[48px] px-4 rounded-xl bg-teal-500 hover:bg-teal-400 text-slate-950 font-semibold text-sm"
              >
                {busyId === 'save_task'
                  ? 'Saving Task...'
                  : editingTask
                  ? 'Update Task'
                  : 'Publish Task'}
              </button>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: Process Withdrawal (Mark Paid or Reject & Refund) */}
      {actionWithdrawal && (
        <div
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4"
          onClick={() => setActionWithdrawal(null)}
        >
          <div
            className="w-full sm:max-w-md rounded-t-3xl sm:rounded-3xl bg-[#0C1630] border-t sm:border border-white/15 p-6 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 className="text-lg font-bold text-white">
              {actionWithdrawal.mode === 'paid'
                ? `Mark ${actionWithdrawal.item.transactionCode} Paid`
                : `Reject & Refund ${actionWithdrawal.item.transactionCode}`}
            </h2>

            <div className="divide-y divide-white/10 border-t border-b border-white/10 text-xs sm:text-sm font-mono tabular-nums">
              <div className="py-2 flex justify-between">
                <span className="font-sans text-sky-200/75">Account</span>
                <span className="text-white">
                  {actionWithdrawal.item.payoutMethod} · {actionWithdrawal.item.accountNumber}
                </span>
              </div>
              <div className="py-2 flex justify-between">
                <span className="font-sans text-sky-200/75">Gross Reserved</span>
                <span className="text-white">{formatBdt(actionWithdrawal.item.grossAmount)}</span>
              </div>
              <div className="py-2 flex justify-between">
                <span className="font-sans text-sky-200/75">Fixed Fee</span>
                <span className="text-amber-300">{formatBdt(actionWithdrawal.item.feeAmount)}</span>
              </div>
              <div className="py-2 flex justify-between">
                <span className="font-sans text-white font-semibold">
                  {actionWithdrawal.mode === 'paid' ? 'Net Sent to Member' : 'Full Refund Amount'}
                </span>
                <span className="text-teal-300 font-bold">
                  {actionWithdrawal.mode === 'paid'
                    ? formatBdt(actionWithdrawal.item.netAmount)
                    : formatBdt(actionWithdrawal.item.grossAmount)}
                </span>
              </div>
            </div>

            <form onSubmit={handleProcessWithdrawal} className="space-y-3">
              {actionWithdrawal.mode === 'paid' && (
                <div>
                  <label className="block text-xs text-sky-200/80 mb-1">
                    {actionWithdrawal.item.payoutMethod} TrxID / Reference (Optional)
                  </label>
                  <input
                    type="text"
                    maxLength={100}
                    value={wdrPaymentRef}
                    onChange={(e) => setWdrPaymentRef(e.target.value)}
                    placeholder="e.g., BKS98472A1"
                    className="w-full min-h-[44px] px-3 rounded-xl bg-[#070E20] border border-white/15 text-sm font-mono text-white"
                  />
                </div>
              )}

              <div>
                <label className="block text-xs text-sky-200/80 mb-1">
                  {actionWithdrawal.mode === 'paid'
                    ? 'Admin Note (Optional)'
                    : 'Rejection & Refund Reason (Required)'}
                </label>
                <input
                  type="text"
                  required={actionWithdrawal.mode === 'rejected'}
                  maxLength={MAX_REASON_LENGTH}
                  value={wdrAdminNote}
                  onChange={(e) => setWdrAdminNote(e.target.value)}
                  placeholder={
                    actionWithdrawal.mode === 'paid'
                      ? 'Payment sent to personal wallet'
                      : 'e.g., Invalid bKash number — full gross refunded'
                  }
                  className="w-full min-h-[44px] px-3 rounded-xl bg-[#070E20] border border-white/15 text-sm text-white"
                />
              </div>

              {wdrModalError && (
                <div className="p-3 rounded-xl bg-rose-500/15 border border-rose-400/40 text-xs text-rose-200 leading-relaxed">
                  {wdrModalError}
                </div>
              )}

              <div className="grid grid-cols-2 gap-3 pt-2">
                <button
                  type="button"
                  disabled={busyId === actionWithdrawal.item.withdrawalId}
                  onClick={() => {
                    setActionWithdrawal(null);
                    setWdrModalError(null);
                  }}
                  className="min-h-[44px] rounded-xl bg-white/8 disabled:opacity-50 text-sm text-white"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={busyId === actionWithdrawal.item.withdrawalId}
                  className={`min-h-[44px] rounded-xl text-sm font-semibold text-slate-950 disabled:opacity-60 ${
                    actionWithdrawal.mode === 'paid'
                      ? 'bg-teal-500 hover:bg-teal-400'
                      : 'bg-rose-500 hover:bg-rose-400'
                  }`}
                >
                  {busyId === actionWithdrawal.item.withdrawalId
                    ? 'Processing...'
                    : actionWithdrawal.mode === 'paid'
                    ? 'Confirm Paid'
                    : 'Reject & Refund'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: Inspect Complete Member Profile, Photo & Activity */}
      {inspectedMember && (() => {
        const liveMember = userByUid.get(inspectedMember.uid) || inspectedMember;
        const w = walletByUid.get(liveMember.uid);
        const memberSubs = submissions.filter((s) => s.userId === liveMember.uid);
        const memberWdrs = withdrawals.filter((wd) => wd.userId === liveMember.uid);
        const memberCreditedCount = unreversedRewards.rewards.filter((tx) => tx.userId === liveMember.uid).length;
        const approvedCount = Math.max(Number(liveMember.completedTasksCount || 0), memberCreditedCount);
        return (
          <AdminInspectedMemberModal
            liveMember={liveMember}
            wallet={w}
            memberSubs={memberSubs}
            memberWdrs={memberWdrs}
            approvedCount={approvedCount}
            busyId={busyId}
            busyDecision={busyDecision}
            inspectorRejectSubId={inspectorRejectSubId}
            inspectorRejectReason={inspectorRejectReason}
            setInspectorRejectSubId={setInspectorRejectSubId}
            setInspectorRejectReason={setInspectorRejectReason}
            onClose={() => setInspectedMember(null)}
            onReviewMember={handleReviewMember}
            onReviewSubmission={handleReviewSubmission}
          />
        );
      })()}
    </div>
  );
}
