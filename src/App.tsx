/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { Component, useEffect, useRef, useState } from 'react';
import { collection, doc, getDoc, getDocs, onSnapshot, query, where } from 'firebase/firestore';
import {
  Award,
  FileCheck2,
  FilePlus2,
  Home,
  Layers,
  LogOut,
  Send,
  ShieldCheck,
  Sparkles,
  Trophy,
  UserCheck,
  UserCircle2,
  Users,
  Wallet,
} from 'lucide-react';
import { AuthProvider, useAuth } from './context/AuthContext';
import {
  db,
  FIREBASE_DATABASE_ID,
  FIREBASE_PROJECT_ID,
  OperationType,
  handleFirestoreError,
} from './lib/firebase';
import { apiRequest, formatBdt, toMillis } from './lib/api';
import {
  BEST10_AUTO_SETTLE_START_MONTH,
  getDhakaMonthKey,
  getEndedDhakaMonthKeysToSettle,
  getPreviousDhakaMonthKey,
} from './lib/leaderboard';
import {
  AccountApprovalGate,
  AuthPortal,
  BrandLogoMark,
  BrandWordmark,
  CompleteRegistrationScreen,
} from './components/AuthViews';
import {
  CompletedTasksView,
  CustomTaskSubmissionView,
  MemberDashboardView,
  MemberProfileView,
  MemberTasksView,
  MemberWalletView,
  MemberWithdrawView,
  ProofSubmissionsView,
} from './components/MemberViews';
import { Best10View } from './components/Best10View';
import { SpinWheelView } from './components/SpinWheelView';
import { AdminPanel, AdminTab } from './components/AdminPanel';
import { AssistantAdminPanel, AssistantAdminTab } from './components/AssistantAdminPanel';
import { AvatarDisplay } from './components/MediaView';
import { OfflineIndicator, PWAInstallButton } from './components/PWAInstallPrompt';
import {
  CustomTaskSubmission,
  MemberPageTab,
  TaskItem,
  TaskSubmission,
  UserProfile,
  WalletTransaction,
  WithdrawalRequest,
} from './types';

interface ErrorBoundaryState {
  error: Error | null;
}

class AppErrorBoundary extends Component<{ children: React.ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  render() {
    if (this.state.error) {
      const msg = this.state.error.message || '';
      const isQuota = msg.includes('Quota exceeded');
      const upgradeUrl = `https://console.firebase.google.com/project/${FIREBASE_PROJECT_ID}/firestore/databases/${FIREBASE_DATABASE_ID}/data?openUpgradeDialog=true`;

      return (
        <div className="min-h-dvh flex items-center justify-center p-4">
          <div className="max-w-lg w-full rounded-3xl bg-[#0D1730] border border-rose-400/30 p-6 sm:p-8 space-y-4">
            <h1 className="text-xl font-bold text-white">
              {isQuota ? 'Daily Database Quota Reached' : 'Application Error'}
            </h1>
            <p className="text-sm text-sky-200/80 leading-relaxed">
              {isQuota
                ? 'Your Firestore free-tier daily quota has been reached and will reset tomorrow. You can inspect quota details or upgrade in Firebase Console.'
                : 'An unexpected error occurred while communicating with the service.'}
            </p>
            {isQuota && (
              <a
                href={upgradeUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-block text-xs font-semibold text-teal-300 underline"
              >
                Open Firebase Database Console
              </a>
            )}
            <div>
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="min-h-[44px] px-4 rounded-xl bg-teal-500 text-slate-950 text-xs font-semibold"
              >
                Reload Application
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function AdminOnlyWorkspace({
  profile,
  onLogout,
}: {
  profile: UserProfile;
  onLogout: () => Promise<void>;
}) {
  const [adminTab, setAdminTab] = useState<AdminTab>('overview');
  const [dhakaMonthKey, setDhakaMonthKey] = useState<string>(() => getDhakaMonthKey());
  const autoSettlingRef = useRef<boolean>(false);

  // Detect Asia/Dhaka midnight month rollover even if Main Admin stays logged in
  useEffect(() => {
    const timer = window.setInterval(() => {
      const nextKey = getDhakaMonthKey();
      setDhakaMonthKey((prev) => (prev !== nextKey ? nextKey : prev));
    }, 30000);
    return () => window.clearInterval(timer);
  }, []);

  // Automatically settle & credit rewards for ended months (>= 2026-11) with minimal quota
  useEffect(() => {
    if (profile.role !== 'admin') return;
    const endedMonths = getEndedDhakaMonthKeysToSettle(2);
    if (endedMonths.length === 0 || autoSettlingRef.current) return;

    const unsetCacheKey = endedMonths.find((mKey) => {
      try {
        return window.localStorage.getItem(`mts_best10_settled_v3_${mKey}`) !== '1';
      } catch {
        return true;
      }
    });
    if (!unsetCacheKey) return;

    let cancelled = false;
    autoSettlingRef.current = true;

    (async () => {
      try {
        let needsSettle = false;
        const alreadyFullySettledMonths: string[] = [];

        for (const mKey of endedMonths) {
          const [pSnap, wSnap] = await Promise.all([
            getDoc(doc(db, 'leaderboardPeriods', mKey)),
            getDocs(query(collection(db, 'leaderboardWinners'), where('monthKey', '==', mKey))),
          ]);

          const isFinalized = pSnap.exists() && pSnap.data()?.status === 'finalized';
          const winnerCount = Number(pSnap.data()?.winnerCount ?? 0);
          const hasMissingWinners = isFinalized && wSnap.empty && winnerCount !== 0;
          const hasUncreditedWinners = wSnap.docs.some((d) => {
            const st = String(d.data()?.rewardStatus || '');
            return st === 'pending' || st === 'approved';
          });

          if (isFinalized && !hasMissingWinners && !hasUncreditedWinners) {
            alreadyFullySettledMonths.push(mKey);
          } else {
            needsSettle = true;
          }
        }

        for (const mKey of alreadyFullySettledMonths) {
          try {
            window.localStorage.setItem(`mts_best10_settled_v3_${mKey}`, '1');
          } catch {
            // Ignore storage quota issues
          }
        }

        if (needsSettle && !cancelled) {
          await apiRequest('/api/admin/leaderboard/auto-settle', { method: 'POST' });
          for (const mKey of endedMonths) {
            try {
              window.localStorage.setItem(`mts_best10_settled_v3_${mKey}`, '1');
            } catch {
              // Ignore storage quota issues
            }
          }
        }
      } catch {
        // Silent retry on next admin visit or month rollover
      } finally {
        autoSettlingRef.current = false;
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [profile.role, dhakaMonthKey]);

  const adminSidebarLinks: {
    id: AdminTab;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
  }[] = [
    { id: 'overview', label: 'Overview', icon: ShieldCheck },
    { id: 'best_10', label: 'Best 10 Leaderboard', icon: Trophy },
    { id: 'spin', label: 'Daily Spin & Win', icon: Sparkles },
    { id: 'members', label: 'Members', icon: Users },
    { id: 'assistants', label: 'Assistant Admins', icon: UserCheck },
    { id: 'tasks', label: 'Manage Tasks', icon: Layers },
    { id: 'submissions', label: 'Proof Reviews', icon: FileCheck2 },
    { id: 'custom_tasks', label: 'Custom Tasks', icon: FilePlus2 },
    { id: 'withdrawals', label: 'Withdrawals', icon: Send },
    { id: 'ledger', label: 'Wallet Ledger', icon: Wallet },
  ];

  const adminBottomTabs: {
    id: AdminTab;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
  }[] = [
    { id: 'overview', label: 'Overview', icon: ShieldCheck },
    { id: 'members', label: 'Members', icon: Users },
    { id: 'submissions', label: 'Proofs', icon: FileCheck2 },
    { id: 'custom_tasks', label: 'Custom', icon: FilePlus2 },
    { id: 'withdrawals', label: 'Payouts', icon: Send },
  ];

  return (
    <div className="min-h-dvh flex flex-col lg:flex-row">
      {/* Desktop Admin-Only Left Sidebar */}
      <aside className="hidden lg:flex lg:flex-col lg:w-64 lg:shrink-0 bg-[#081024]/95 border-r border-white/10 p-5 justify-between sticky top-0 h-dvh">
        <div className="space-y-6 overflow-y-auto">
          <BrandWordmark size="sm" />

          <nav className="space-y-1" aria-label="Admin sections">
            {adminSidebarLinks.map((item) => {
              const Icon = item.icon;
              const active = adminTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setAdminTab(item.id)}
                  className={`w-full min-h-[42px] px-3.5 rounded-xl flex items-center gap-3 text-sm font-medium transition-colors whitespace-nowrap ${
                    active
                      ? 'bg-teal-500 text-slate-950 font-semibold'
                      : 'text-sky-200/75 hover:text-white hover:bg-white/6'
                  }`}
                >
                  <Icon className="w-4 h-4 shrink-0" />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>

          <PWAInstallButton />
        </div>

        <div className="pt-3 border-t border-white/10 space-y-2.5">
          <div className="flex items-center gap-3 px-1">
            <AvatarDisplay
              photoAssetId={profile.photoAssetId}
              fullName={profile.fullName}
              sizeClass="w-9 h-9 text-xs"
            />
            <div className="min-w-0 flex-1">
              <p className="text-xs font-semibold text-white truncate">{profile.fullName}</p>
              <p className="text-[11px] text-teal-300 truncate">Administrator</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void onLogout()}
            className="w-full min-h-[40px] px-3.5 rounded-xl bg-white/[0.05] hover:bg-rose-500/15 border border-white/10 text-xs font-semibold text-sky-100 hover:text-rose-200 flex items-center justify-center gap-2 transition-colors"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span>Sign Out</span>
          </button>
        </div>
      </aside>

      {/* Mobile Admin-Only Top App Bar */}
      <header className="lg:hidden sticky top-0 z-30 h-12 px-4 bg-[#070E20]/90 backdrop-blur-md border-b border-white/10 flex items-center justify-between gap-3">
        <button
          type="button"
          onClick={() => setAdminTab('overview')}
          className="text-sm font-bold tracking-tight text-white whitespace-nowrap shrink-0 flex items-center gap-2"
        >
          <BrandLogoMark className="w-7 h-7 rounded-full text-[10px]" />
          <span>MTS Admin</span>
        </button>

        <div className="flex items-center gap-2 shrink-0">
          <PWAInstallButton compact />
          <button
            type="button"
            onClick={() => void onLogout()}
            className="min-h-[38px] px-3 rounded-lg bg-white/[0.06] hover:bg-rose-500/20 border border-white/10 text-xs font-semibold text-sky-100 inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span>Sign Out</span>
          </button>
        </div>
      </header>

      {/* Dedicated Admin Main Content */}
      <main className="flex-1 w-full max-w-6xl mx-auto px-4 py-5 sm:px-6 lg:px-8 lg:py-8 pb-24 lg:pb-10">
        <AdminPanel
          currentAdmin={profile}
          activeTab={adminTab}
          onTabChange={setAdminTab}
        />
      </main>

      {/* Mobile Admin-Only Bottom Navigation Bar */}
      <nav
        aria-label="Admin mobile navigation"
        className="lg:hidden fixed bottom-0 left-0 right-0 z-40 h-14 bg-[#070E20]/95 backdrop-blur-md border-t border-white/10 grid grid-cols-5 items-center px-1"
      >
        {adminBottomTabs.map((tab) => {
          const Icon = tab.icon;
          const isActive =
            adminTab === tab.id ||
            (tab.id === 'overview' &&
              (adminTab === 'tasks' ||
                adminTab === 'assistants' ||
                adminTab === 'best_10' ||
                adminTab === 'spin'));
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setAdminTab(tab.id)}
              className={`min-h-[48px] flex flex-col items-center justify-center transition-colors ${
                isActive ? 'text-teal-300' : 'text-sky-200/65 hover:text-white'
              }`}
            >
              <Icon className="w-5 h-5" />
              <span className="text-[10px] font-medium tracking-tight mt-0.5 whitespace-nowrap">
                {tab.label}
              </span>
            </button>
          );
        })}
      </nav>
    </div>
  );
}

function AssistantAdminWorkspace({
  profile,
  onLogout,
}: {
  profile: UserProfile;
  onLogout: () => Promise<void>;
}) {
  const [assistantTab, setAssistantTab] = useState<AssistantAdminTab>('overview');

  const assistantSidebarLinks: {
    id: AssistantAdminTab;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
  }[] = [
    { id: 'overview', label: 'Overview', icon: UserCheck },
    { id: 'submissions', label: 'Official Proofs', icon: FileCheck2 },
    { id: 'custom_tasks', label: 'Custom Tasks', icon: FilePlus2 },
    { id: 'profile', label: 'Assistant Profile', icon: UserCircle2 },
  ];

  const assistantBottomTabs: {
    id: AssistantAdminTab;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
  }[] = [
    { id: 'overview', label: 'Overview', icon: UserCheck },
    { id: 'submissions', label: 'Proofs', icon: FileCheck2 },
    { id: 'custom_tasks', label: 'Custom', icon: FilePlus2 },
    { id: 'profile', label: 'Profile', icon: UserCircle2 },
  ];

  return (
    <div className="min-h-dvh flex flex-col lg:flex-row">
      {/* Desktop Assistant Admin Sidebar */}
      <aside className="hidden lg:flex lg:flex-col lg:w-64 lg:shrink-0 bg-[#081024]/95 border-r border-white/10 p-5 justify-between sticky top-0 h-dvh">
        <div className="space-y-6 overflow-y-auto">
          <BrandWordmark size="sm" />

          <nav className="space-y-1" aria-label="Assistant Admin sections">
            {assistantSidebarLinks.map((item) => {
              const Icon = item.icon;
              const active = assistantTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setAssistantTab(item.id)}
                  className={`w-full min-h-[42px] px-3.5 rounded-xl flex items-center gap-3 text-sm font-medium transition-colors whitespace-nowrap ${
                    active
                      ? 'bg-teal-500 text-slate-950 font-semibold'
                      : 'text-sky-200/75 hover:text-white hover:bg-white/6'
                  }`}
                >
                  <Icon className="w-4 h-4 shrink-0" />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>

          <PWAInstallButton />
        </div>

        <div className="pt-3 border-t border-white/10 space-y-2.5">
          <div className="flex items-center gap-3 px-1">
            <AvatarDisplay
              photoAssetId={profile.photoAssetId}
              fullName={profile.fullName}
              sizeClass="w-9 h-9 text-xs"
            />
            <div className="min-w-0 flex-1">
              <p className="text-xs font-semibold text-white truncate">{profile.fullName}</p>
              <p className="text-[11px] text-teal-300 truncate">
                Assistant Admin · {profile.memberId}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void onLogout()}
            className="w-full min-h-[40px] px-3.5 rounded-xl bg-white/[0.05] hover:bg-rose-500/15 border border-white/10 text-xs font-semibold text-sky-100 hover:text-rose-200 flex items-center justify-center gap-2 transition-colors"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span>Sign Out</span>
          </button>
        </div>
      </aside>

      {/* Mobile Assistant Admin Top Bar */}
      <header className="lg:hidden sticky top-0 z-30 h-12 px-4 bg-[#070E20]/90 backdrop-blur-md border-b border-white/10 flex items-center justify-between gap-3">
        <button
          type="button"
          onClick={() => setAssistantTab('overview')}
          className="text-sm font-bold tracking-tight text-white whitespace-nowrap shrink-0 flex items-center gap-2"
        >
          <BrandLogoMark className="w-7 h-7 rounded-full text-[10px]" />
          <span>Assistant Admin</span>
        </button>

        <div className="flex items-center gap-2 shrink-0">
          <PWAInstallButton compact />
          <button
            type="button"
            onClick={() => void onLogout()}
            className="min-h-[38px] px-3 rounded-lg bg-white/[0.06] hover:bg-rose-500/20 border border-white/10 text-xs font-semibold text-sky-100 inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span>Sign Out</span>
          </button>
        </div>
      </header>

      {/* Dedicated Assistant Admin Main Content */}
      <main className="flex-1 w-full max-w-6xl mx-auto px-4 py-5 sm:px-6 lg:px-8 lg:py-8 pb-24 lg:pb-10">
        <AssistantAdminPanel
          currentAssistant={profile}
          activeTab={assistantTab}
          onTabChange={setAssistantTab}
          onLogout={onLogout}
        />
      </main>

      {/* Mobile Assistant Admin Bottom Navigation */}
      <nav
        aria-label="Assistant Admin mobile navigation"
        className="lg:hidden fixed bottom-0 left-0 right-0 z-40 h-14 bg-[#070E20]/95 backdrop-blur-md border-t border-white/10 grid grid-cols-4 items-center px-1"
      >
        {assistantBottomTabs.map((tab) => {
          const Icon = tab.icon;
          const isActive = assistantTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setAssistantTab(tab.id)}
              className={`min-h-[48px] flex flex-col items-center justify-center transition-colors ${
                isActive ? 'text-teal-300' : 'text-sky-200/65 hover:text-white'
              }`}
            >
              <Icon className="w-5 h-5" />
              <span className="text-[10px] font-medium tracking-tight mt-0.5 whitespace-nowrap">
                {tab.label}
              </span>
            </button>
          );
        })}
      </nav>
    </div>
  );
}

function MemberOnlyWorkspace({
  profile,
  wallet,
  onLogout,
}: {
  profile: UserProfile;
  wallet: ReturnType<typeof useAuth>['wallet'];
  onLogout: () => Promise<void>;
}) {
  const [activeTab, setActiveTab] = useState<MemberPageTab>('home');

  const [tasks, setTasks] = useState<TaskItem[]>([]);
  const [submissions, setSubmissions] = useState<TaskSubmission[]>([]);
  const [customTasks, setCustomTasks] = useState<CustomTaskSubmission[]>([]);
  const [transactions, setTransactions] = useState<WalletTransaction[]>([]);
  const [withdrawals, setWithdrawals] = useState<WithdrawalRequest[]>([]);
  const [memberMonthKey, setMemberMonthKey] = useState<string>(() => getDhakaMonthKey());

  useEffect(() => {
    const timer = window.setInterval(() => {
      const nextKey = getDhakaMonthKey();
      setMemberMonthKey((prev) => (prev !== nextKey ? nextKey : prev));
    }, 30000);
    return () => window.clearInterval(timer);
  }, []);

  // Automatically claim any finalized ended-month Best 10 reward owed to this member (>= 2026-11)
  useEffect(() => {
    if (profile.status !== 'approved' || profile.role !== 'member') return;
    const prevMonthKey = getPreviousDhakaMonthKey();
    if (prevMonthKey < BEST10_AUTO_SETTLE_START_MONTH) return;

    const storageKey = `mts_best10_claimed_v2_${prevMonthKey}_${profile.uid}`;
    try {
      if (window.localStorage.getItem(storageKey) === '1') return;
    } catch {
      // Ignore storage access errors
    }

    let cancelled = false;
    (async () => {
      try {
        const periodSnap = await getDoc(doc(db, 'leaderboardPeriods', prevMonthKey));
        if (!periodSnap.exists() || periodSnap.data()?.status !== 'finalized') return;

        const winSnap = await getDocs(
          query(collection(db, 'leaderboardWinners'), where('monthKey', '==', prevMonthKey))
        );
        const myWinner = winSnap.docs
          .map((d) => d.data() as { userId?: string; rewardStatus?: string })
          .find((w) => w.userId === profile.uid);

        if (!myWinner) {
          return;
        }
        if (myWinner.rewardStatus === 'awarded' || myWinner.rewardStatus === 'cancelled') {
          try {
            window.localStorage.setItem(storageKey, '1');
          } catch {
            // Ignore
          }
          return;
        }

        if (!cancelled) {
          await apiRequest('/api/member/leaderboard/claim', {
            method: 'POST',
            body: { monthKey: prevMonthKey },
          });
          try {
            window.localStorage.setItem(storageKey, '1');
          } catch {
            // Ignore
          }
        }
      } catch {
        // Retry automatically on next visit or Best 10 view
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [profile.status, profile.role, profile.uid, memberMonthKey]);

  const needsTasks = activeTab === 'home' || activeTab === 'tasks';
  const needsSubmissions =
    activeTab === 'home' ||
    activeTab === 'tasks' ||
    activeTab === 'completed' ||
    activeTab === 'proof' ||
    activeTab === 'profile';
  const needsCustomTasks = activeTab === 'home' || activeTab === 'custom_task';
  const needsTransactions =
    activeTab !== 'best_10' && activeTab !== 'withdraw' && activeTab !== 'spin';
  const needsWithdrawals = activeTab === 'home' || activeTab === 'withdraw';

  useEffect(() => {
    if (profile.status !== 'approved' || !needsTasks) return;
    return onSnapshot(
      query(collection(db, 'tasks'), where('isActive', '==', true)),
      (snap) => {
        const list = snap.docs.map((d) => d.data() as TaskItem);
        list.sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
        setTasks(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'tasks')
    );
  }, [profile.status, needsTasks]);

  useEffect(() => {
    if (profile.status !== 'approved' || !needsSubmissions) return;
    return onSnapshot(
      query(collection(db, 'submissions'), where('userId', '==', profile.uid)),
      (snap) => {
        const list = snap.docs.map((d) => d.data() as TaskSubmission);
        list.sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
        setSubmissions(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'submissions')
    );
  }, [profile.status, profile.uid, needsSubmissions]);

  useEffect(() => {
    if (profile.status !== 'approved' || !needsCustomTasks) return;
    return onSnapshot(
      query(collection(db, 'customTasks'), where('userId', '==', profile.uid)),
      (snap) => {
        const list = snap.docs.map((d) => d.data() as CustomTaskSubmission);
        list.sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
        setCustomTasks(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'customTasks')
    );
  }, [profile.status, profile.uid, needsCustomTasks]);

  useEffect(() => {
    if (profile.status !== 'approved' || !needsTransactions) return;
    return onSnapshot(
      query(collection(db, 'transactions'), where('userId', '==', profile.uid)),
      (snap) => {
        const list = snap.docs.map((d) => d.data() as WalletTransaction);
        list.sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
        setTransactions(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'transactions')
    );
  }, [profile.status, profile.uid, needsTransactions]);

  useEffect(() => {
    if (profile.status !== 'approved' || !needsWithdrawals) return;
    return onSnapshot(
      query(collection(db, 'withdrawals'), where('userId', '==', profile.uid)),
      (snap) => {
        const list = snap.docs.map((d) => d.data() as WithdrawalRequest);
        list.sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
        setWithdrawals(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'withdrawals')
    );
  }, [profile.status, profile.uid, needsWithdrawals]);

  const sidebarLinks: {
    id: MemberPageTab;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
  }[] = [
    { id: 'home', label: 'Dashboard', icon: Home },
    { id: 'best_10', label: 'Best 10', icon: Trophy },
    { id: 'spin', label: 'Daily Spin (স্পিন)', icon: Sparkles },
    { id: 'tasks', label: 'Available Tasks', icon: Layers },
    { id: 'custom_task', label: 'Custom Task Submission', icon: FilePlus2 },
    { id: 'completed', label: 'Completed Tasks', icon: Award },
    { id: 'proof', label: 'Proof Submissions', icon: FileCheck2 },
    { id: 'wallet', label: 'Wallet & Earnings', icon: Wallet },
    { id: 'withdraw', label: 'Withdraw Funds', icon: Send },
    { id: 'profile', label: 'Profile & Settings', icon: UserCircle2 },
  ];

  const mobileBottomTabs: {
    id: MemberPageTab;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
  }[] = [
    { id: 'home', label: 'Home', icon: Home },
    { id: 'tasks', label: 'Tasks', icon: Layers },
    { id: 'proof', label: 'Proof', icon: FileCheck2 },
    { id: 'wallet', label: 'Wallet', icon: Wallet },
    { id: 'withdraw', label: 'Withdraw', icon: Send },
  ];

  return (
    <div className="min-h-dvh flex flex-col lg:flex-row">
      {/* Desktop Left Sidebar */}
      <aside className="hidden lg:flex lg:flex-col lg:w-64 lg:shrink-0 bg-[#081024]/95 border-r border-white/10 p-5 justify-between sticky top-0 h-dvh">
        <div className="space-y-6">
          <BrandWordmark size="sm" />

          <nav className="space-y-1">
            {sidebarLinks.map((item) => {
              const Icon = item.icon;
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  className={`w-full min-h-[44px] px-3.5 rounded-xl flex items-center gap-3 text-sm font-medium transition-colors whitespace-nowrap ${
                    active
                      ? 'bg-teal-500 text-slate-950 font-semibold'
                      : 'text-sky-200/75 hover:text-white hover:bg-white/6'
                  }`}
                >
                  <Icon className="w-4 h-4 shrink-0" />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>

          <PWAInstallButton />
        </div>

        <button
          type="button"
          onClick={() => setActiveTab('profile')}
          className="w-full p-3 rounded-2xl bg-white/[0.04] hover:bg-white/[0.08] border border-white/10 flex items-center gap-3 text-left transition-colors"
        >
          <AvatarDisplay
            photoAssetId={profile.photoAssetId}
            fullName={profile.fullName}
            sizeClass="w-10 h-10 text-xs"
          />
          <div className="min-w-0 flex-1">
            <p className="text-xs font-semibold text-white truncate">{profile.fullName}</p>
            <p className="text-[11px] font-mono tabular-nums text-teal-300 truncate">
              {formatBdt(wallet?.availableBalance ?? 0)} · {profile.memberId}
            </p>
          </div>
        </button>
      </aside>

      {/* Mobile Compact Top App Bar */}
      <header className="lg:hidden sticky top-0 z-30 h-12 px-3 bg-[#070E20]/90 backdrop-blur-md border-b border-white/10 flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setActiveTab('home')}
          className="text-sm font-bold tracking-tight text-white flex items-center gap-2 min-w-0"
        >
          <BrandLogoMark className="w-7 h-7 rounded-full text-[10px] shrink-0" />
          <span className="truncate">MTS Freelancing Zone</span>
        </button>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => setActiveTab('spin')}
            className={`min-h-[34px] px-2 rounded-lg border text-[11px] font-semibold inline-flex items-center gap-1 transition-colors whitespace-nowrap ${
              activeTab === 'spin'
                ? 'bg-pink-500 text-white border-pink-400'
                : 'bg-pink-500/15 hover:bg-pink-500/25 border-pink-400/35 text-pink-200'
            }`}
            aria-label="Open Daily Spin and Win"
          >
            <Sparkles className="w-3 h-3" />
            <span>স্পিন</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('best_10')}
            className={`min-h-[34px] px-2 rounded-lg border text-[11px] font-semibold inline-flex items-center gap-1 transition-colors whitespace-nowrap ${
              activeTab === 'best_10'
                ? 'bg-amber-400 text-slate-950 border-amber-300'
                : 'bg-amber-400/15 hover:bg-amber-400/25 border-amber-400/35 text-amber-200'
            }`}
            aria-label="Open Best 10 Monthly Leaderboard"
          >
            <Trophy className="w-3 h-3" />
            <span>Best 10</span>
          </button>
          <PWAInstallButton compact />
          <button
            type="button"
            onClick={() => setActiveTab('profile')}
            className="min-h-[44px] min-w-[44px] flex items-center justify-center -mr-2"
            aria-label="Open profile and settings"
          >
            <AvatarDisplay
              photoAssetId={profile.photoAssetId}
              fullName={profile.fullName}
              sizeClass="w-8 h-8 text-xs"
            />
          </button>
        </div>
      </header>

      {/* Main Responsive Content Container */}
      <main className="flex-1 w-full max-w-6xl mx-auto px-4 py-5 sm:px-6 lg:px-8 lg:py-8 pb-24 lg:pb-10">
        {activeTab === 'best_10' ? (
          <Best10View currentUserUid={profile.uid} onNavigate={setActiveTab} />
        ) : activeTab === 'spin' ? (
          <SpinWheelView profile={profile} wallet={wallet} onNavigate={setActiveTab} />
        ) : activeTab === 'tasks' ? (
          <MemberTasksView
            tasks={tasks}
            submissions={submissions}
            transactions={transactions}
            onNavigate={setActiveTab}
          />
        ) : activeTab === 'custom_task' ? (
          <CustomTaskSubmissionView
            customTasks={customTasks}
            notifications={[]}
            transactions={transactions}
          />
        ) : activeTab === 'completed' ? (
          <CompletedTasksView
            submissions={submissions}
            transactions={transactions}
            onNavigate={setActiveTab}
          />
        ) : activeTab === 'proof' ? (
          <ProofSubmissionsView
            submissions={submissions}
            transactions={transactions}
            onNavigate={setActiveTab}
          />
        ) : activeTab === 'wallet' ? (
          <MemberWalletView
            wallet={wallet}
            transactions={transactions}
            onNavigate={setActiveTab}
          />
        ) : activeTab === 'withdraw' ? (
          <MemberWithdrawView
            profile={profile}
            wallet={wallet}
            withdrawals={withdrawals}
          />
        ) : activeTab === 'profile' ? (
          <MemberProfileView
            profile={profile}
            wallet={wallet}
            submissions={submissions}
            transactions={transactions}
            onLogout={onLogout}
          />
        ) : (
          <MemberDashboardView
            profile={profile}
            wallet={wallet}
            tasks={tasks}
            submissions={submissions}
            customTasks={customTasks}
            notifications={[]}
            transactions={transactions}
            withdrawals={withdrawals}
            passwordRequests={[]}
            onNavigate={setActiveTab}
          />
        )}
      </main>

      {/* Mobile Bottom Navigation Bar (Home, Tasks, Proof, Wallet, Withdraw) */}
      <nav
        aria-label="Primary mobile navigation"
        className="lg:hidden fixed bottom-0 left-0 right-0 z-40 h-14 bg-[#070E20]/95 backdrop-blur-md border-t border-white/10 grid grid-cols-5 items-center px-1"
      >
        {mobileBottomTabs.map((tab) => {
          const Icon = tab.icon;
          const isActive =
            activeTab === tab.id ||
            (tab.id === 'tasks' && (activeTab === 'completed' || activeTab === 'custom_task'));
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`min-h-[48px] flex flex-col items-center justify-center transition-colors ${
                isActive ? 'text-teal-300' : 'text-sky-200/65 hover:text-white'
              }`}
            >
              <Icon className="w-5 h-5" />
              <span className="text-[10px] font-medium tracking-tight mt-0.5 whitespace-nowrap">
                {tab.label}
              </span>
            </button>
          );
        })}
      </nav>
    </div>
  );
}

function AuthenticatedWorkspace() {
  const { profile, wallet, logout } = useAuth();
  if (!profile) return null;

  if (profile.role === 'admin') {
    return <AdminOnlyWorkspace profile={profile} onLogout={logout} />;
  }

  if (profile.role === 'assistant_admin') {
    return <AssistantAdminWorkspace profile={profile} onLogout={logout} />;
  }

  return <MemberOnlyWorkspace profile={profile} wallet={wallet} onLogout={logout} />;
}

function AppGateRouter() {
  const { firebaseUser, profile, authReady, profileLoading, quotaError } = useAuth();

  if (quotaError) {
    throw new Error(quotaError);
  }

  if (!authReady || profileLoading) {
    return (
      <div className="min-h-dvh flex flex-col items-center justify-center gap-3 p-4">
        <BrandWordmark />
        <p className="text-xs text-sky-200/70">Connecting to secure workspace...</p>
      </div>
    );
  }

  if (!firebaseUser) {
    return <AuthPortal />;
  }

  if (!profile) {
    return <CompleteRegistrationScreen />;
  }

  if (profile.status !== 'approved' && profile.role !== 'admin') {
    return <AccountApprovalGate />;
  }

  return <AuthenticatedWorkspace />;
}

export default function App() {
  return (
    <AppErrorBoundary>
      <AuthProvider>
        <OfflineIndicator />
        <AppGateRouter />
      </AuthProvider>
    </AppErrorBoundary>
  );
}
