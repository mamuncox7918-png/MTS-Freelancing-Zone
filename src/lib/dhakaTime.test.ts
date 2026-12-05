import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractTimestampMs,
  getDhakaCalendarParts,
  getDhakaWithdrawalWindowState,
  getUnreversedRewardTransactions,
} from './dhakaTime.ts';
import type { WalletTransaction } from '../types.ts';

test('getDhakaCalendarParts converts UTC instants to Asia/Dhaka (UTC+6)', () => {
  // 2026-11-30 18:30:00 UTC == 2026-12-01 00:30:00 +06:00
  const utcMs = Date.UTC(2026, 10, 30, 18, 30, 0);
  const parts = getDhakaCalendarParts(utcMs);
  assert.equal(parts.year, 2026);
  assert.equal(parts.month, 12);
  assert.equal(parts.day, 1);
  assert.equal(parts.monthKey, '2026-12');
  assert.equal(parts.dateStr, '2026-12-01');
});

test('getDhakaWithdrawalWindowState allows days 1, 2, 3 and closes day 4+ in Dhaka time', () => {
  // 2026-12-01 00:05 Asia/Dhaka (2026-11-30 18:05 UTC)
  assert.equal(getDhakaWithdrawalWindowState(Date.UTC(2026, 10, 30, 18, 5, 0)).isOpen, true);
  // 2026-12-03 23:59 Asia/Dhaka (2026-12-03 17:59 UTC)
  assert.equal(getDhakaWithdrawalWindowState(Date.UTC(2026, 11, 3, 17, 59, 0)).isOpen, true);
  // 2026-12-04 00:00 Asia/Dhaka (2026-12-03 18:00 UTC)
  const day4 = getDhakaWithdrawalWindowState(Date.UTC(2026, 11, 3, 18, 0, 0));
  assert.equal(day4.isOpen, false);
  assert.equal(day4.dhakaDay, 4);
  assert.equal(day4.nextWindowLabel, 'January 1–3, 2027');

  // 2026-12-05 midday Asia/Dhaka
  const day5 = getDhakaWithdrawalWindowState(Date.UTC(2026, 11, 5, 6, 0, 0));
  assert.equal(day5.isOpen, false);
  assert.equal(day5.dhakaDay, 5);
});

test('getUnreversedRewardTransactions excludes reversed earnings and tracks completed task IDs/codes', () => {
  const txs: WalletTransaction[] = [
    {
      transactionId: 'tx1',
      userId: 'u1',
      memberId: 'MTS-100001',
      type: 'task_reward',
      direction: 'credit',
      amount: 10,
      feeAmount: 0,
      netAmount: 10,
      referenceId: 'sub1',
      taskId: 'tsk1',
      taskCode: 'TSK-10001',
      submissionId: 'sub1',
      description: 'Task A',
      createdAt: 1000,
    },
    {
      transactionId: 'tx2',
      userId: 'u1',
      memberId: 'MTS-100001',
      type: 'custom_task_reward',
      direction: 'credit',
      amount: 15,
      feeAmount: 0,
      netAmount: 15,
      referenceId: 'ctk2',
      taskCode: 'CTK-10002',
      submissionId: 'ctk2',
      description: 'Task B',
      createdAt: 2000,
    },
    {
      transactionId: 'tx_rev_tx1',
      userId: 'u1',
      memberId: 'MTS-100001',
      type: 'earning_reversal',
      direction: 'debit',
      amount: 10,
      feeAmount: 0,
      netAmount: 10,
      referenceId: 'tx1',
      submissionId: 'sub1',
      description: 'Reversal',
      createdAt: 3000,
    },
  ];
  const summary = getUnreversedRewardTransactions(txs);
  assert.equal(summary.allRewards.length, 1);
  assert.equal(summary.customRewards.length, 1);
  assert.equal(summary.officialRewards.length, 0);
  assert.equal(summary.allRewards[0].transactionId, 'tx2');
  assert.equal(summary.completedTaskIds.has('tsk1'), false);
  assert.equal(extractTimestampMs({ seconds: 5, nanoseconds: 500_000_000 }), 5500);
});
