import assert from 'node:assert/strict';
import {
  DEFAULT_FRIDAY_POOL,
  DEFAULT_MONDAY_POOL,
  DEFAULT_NORMAL_POOL,
  SPIN_MESSAGES_BN,
  aggregateSpinReports,
  buildSpinCsvReport,
  buildSpinRecordId,
  buildSpinTxId,
  computePoolStats,
  computeWheelTargetRotation,
  formatCountdownParts,
  getDhakaSpinDateParts,
  getEligiblePrizeBreakdown,
  getInitialPoolForDayType,
  getWheelSliceAtRotation,
  selectRandomPrizeFromPool,
  validateStrictSpinPool,
} from './spin';
import type { SpinPoolCounts, SpinRecord } from '../types';

export function runSpinUnitTests(): { passed: number; summary: string[] } {
  const summary: string[] = [];
  let passed = 0;

  // 1. Asia/Dhaka UTC+6 schedule checks: pre-10PM vs post-10PM vs midnight reset
  {
    // 2026-11-29 21:59:59 BST = 2026-11-29T15:59:59Z (Sunday -> normal)
    const preOpenMs = Date.parse('2026-11-29T15:59:59Z');
    const pre = getDhakaSpinDateParts(preOpenMs);
    assert.equal(pre.sessionDate, '2026-11-29');
    assert.equal(pre.dayType, 'normal');
    assert.equal(pre.hour, 21);
    assert.equal(pre.isOpenWindow, false);
    assert.equal(pre.msUntilTodayOpen, 1000);
    assert.equal(formatCountdownParts(pre.msUntilTodayOpen).seconds, '01');

    // 2026-11-29 22:00:00 BST = 2026-11-29T16:00:00Z (Sunday -> open)
    const openMs = Date.parse('2026-11-29T16:00:00Z');
    const open = getDhakaSpinDateParts(openMs);
    assert.equal(open.sessionDate, '2026-11-29');
    assert.equal(open.hour, 22);
    assert.equal(open.isOpenWindow, true);

    // 2026-11-30 00:00:00 BST = 2026-11-29T18:00:00Z (Monday midnight reset -> disabled until 10 PM Monday)
    const midnightResetMs = Date.parse('2026-11-29T18:00:00Z');
    const monMidnight = getDhakaSpinDateParts(midnightResetMs);
    assert.equal(monMidnight.sessionDate, '2026-11-30');
    assert.equal(monMidnight.dayType, 'monday');
    assert.equal(monMidnight.hour, 0);
    assert.equal(monMidnight.isOpenWindow, false);
    assert.equal(monMidnight.msUntilTodayOpen, 22 * 3600 * 1000);

    // 2026-12-04 22:15:00 BST = 2026-12-04T16:15:00Z (Friday -> Mega Spin)
    const fridayMs = Date.parse('2026-12-04T16:15:00Z');
    const fri = getDhakaSpinDateParts(fridayMs);
    assert.equal(fri.sessionDate, '2026-12-04');
    assert.equal(fri.dayType, 'friday');
    assert.equal(fri.isOpenWindow, true);

    summary.push('Asia/Dhaka UTC+6 schedule, weekday detection & midnight reset verified');
    passed++;
  }

  // 2. Exact Daily Prize Budgets & 30-Slot Exhaustion Tests (Normal, Monday, Friday)
  {
    const normStats = computePoolStats(DEFAULT_NORMAL_POOL);
    assert.deepEqual(normStats, { totalSlots: 30, cashSlots: 14, totalBudgetBdt: 100 });

    const monStats = computePoolStats(DEFAULT_MONDAY_POOL);
    assert.deepEqual(monStats, { totalSlots: 30, cashSlots: 2, totalBudgetBdt: 100 });

    const friStats = computePoolStats(DEFAULT_FRIDAY_POOL);
    assert.deepEqual(friStats, { totalSlots: 30, cashSlots: 1, totalBudgetBdt: 100 });

    // Simulate exhausting all 30 slots on Normal Day, Monday, and Friday
    const simulateFullDay = (initial: SpinPoolCounts) => {
      let pool: SpinPoolCounts = { ...initial };
      const won: number[] = [];
      for (let i = 0; i < 30; i++) {
        const res = selectRandomPrizeFromPool(pool);
        won.push(res.prizeAmount);
        pool = res.nextPool;
      }
      assert.throws(() => selectRandomPrizeFromPool(pool), (err: Error) => {
        return err.message === SPIN_MESSAGES_BN.slotsFull;
      });
      return won;
    };

    const normalWon = simulateFullDay(DEFAULT_NORMAL_POOL);
    assert.equal(normalWon.length, 30);
    assert.equal(normalWon.reduce((s, x) => s + x, 0), 100);
    assert.equal(normalWon.filter((x) => x === 0).length, 16);
    assert.equal(normalWon.filter((x) => x === 5).length, 10);
    assert.equal(normalWon.filter((x) => x === 10).length, 3);
    assert.equal(normalWon.filter((x) => x === 20).length, 1);

    const mondayWon = simulateFullDay(DEFAULT_MONDAY_POOL);
    assert.equal(mondayWon.length, 30);
    assert.equal(mondayWon.reduce((s, x) => s + x, 0), 100);
    assert.equal(mondayWon.filter((x) => x === 50).length, 2);
    assert.equal(mondayWon.filter((x) => x === 0).length, 28);

    const fridayWon = simulateFullDay(DEFAULT_FRIDAY_POOL);
    assert.equal(fridayWon.length, 30);
    assert.equal(fridayWon.reduce((s, x) => s + x, 0), 100);
    assert.equal(fridayWon.filter((x) => x === 100).length, 1);
    assert.equal(fridayWon.filter((x) => x === 0).length, 29);

    summary.push('Normal (16/10/3/1), Monday (28/2x50), Friday (29/1x100) 30-slot exhaustion = exact ৳100');
    passed++;
  }

  // 3. Strict Pool Validation Bounds & Day Eligibility Filter
  {
    assert.throws(() =>
      validateStrictSpinPool({ p0: 10, p5: 10, p10: 5, p20: 5, p50: 0, p100: 0 }, 'OverBudget')
    );
    assert.throws(() =>
      validateStrictSpinPool({ p0: 31, p5: 0, p10: 0, p20: 0, p50: 0, p100: 0 }, 'OverSlots')
    );
    const validCustom = validateStrictSpinPool(
      { p0: 25, p5: 4, p10: 1, p20: 0, p50: 0, p100: 0 },
      'CustomUnderBudget'
    );
    assert.equal(computePoolStats(validCustom).totalBudgetBdt, 30);

    const friRows = getEligiblePrizeBreakdown('friday', null, getInitialPoolForDayType('friday'));
    assert.deepEqual(
      friRows.map((r) => r.amount),
      [100, 0]
    );

    const monRows = getEligiblePrizeBreakdown('monday', null, getInitialPoolForDayType('monday'));
    assert.deepEqual(
      monRows.map((r) => r.amount),
      [50, 0]
    );

    summary.push('Strict <=30 slots & <=৳100 validation and per-day eligible prize display verified');
    passed++;
  }

  // 4. Deterministic IDs, Wheel Landing Angle & Report Aggregation / CSV
  {
    assert.equal(buildSpinRecordId('2026-11-30', 'uid_1'), 'spin_2026-11-30_uid_1');
    assert.equal(buildSpinTxId('2026-11-30', 'uid_1'), 'tx_spin_2026-11-30_uid_1');

    let rot = 0;
    for (const amt of [0, 5, 10, 20, 50, 100] as const) {
      rot = computeWheelTargetRotation(rot, amt, 0.45, 5);
      const landed = getWheelSliceAtRotation(rot);
      assert.equal(landed.amount, amt, `Expected wheel to land on ${amt}, got ${landed.amount}`);
    }

    const nowMs = Date.parse('2026-11-30T16:20:00Z'); // 2026-11-30 22:20 BST
    const recs: SpinRecord[] = [
      {
        recordId: 'spin_2026-11-30_u1',
        sessionDate: '2026-11-30',
        userId: 'u1',
        memberId: 'MTS-100001',
        memberName: 'Alice',
        photoAssetId: '',
        dayType: 'monday',
        prizeAmount: 50,
        prizeLabel: '৫০ টাকা',
        isWinner: true,
        slotNumber: 1,
        walletCredited: true,
        transactionId: 'tx_spin_2026-11-30_u1',
        spunAtDhaka: '2026-11-30 22:01:00 BST',
        createdAt: null,
      },
      {
        recordId: 'spin_2026-11-29_u2',
        sessionDate: '2026-11-29',
        userId: 'u2',
        memberId: 'MTS-100002',
        memberName: 'Bob',
        photoAssetId: '',
        dayType: 'normal',
        prizeAmount: 0,
        prizeLabel: 'Thanks',
        isWinner: false,
        slotNumber: 1,
        walletCredited: false,
        transactionId: '',
        spunAtDhaka: '2026-11-29 22:05:00 BST',
        createdAt: null,
      },
    ];
    const agg = aggregateSpinReports(recs, nowMs);
    assert.equal(agg.today.participants, 1);
    assert.equal(agg.today.totalPayoutBdt, 50);
    assert.equal(agg.monthly.participants, 2);
    assert.equal(agg.allTime.winners, 1);

    const csv = buildSpinCsvReport(recs);
    assert.ok(csv.includes('MTS-100001'));
    assert.ok(csv.includes('tx_spin_2026-11-30_u1'));

    summary.push('Deterministic IDs, wheel landing geometry, reports & CSV verified');
    passed++;
  }

  return { passed, summary };
}
