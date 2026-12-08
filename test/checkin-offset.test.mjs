// test/checkin-offset.test.mjs
// 覆盖随机偏移（checkinOffset）的完整语义：
//   1. 偏移解析与归一化；
//   2. 确定性随机目标时刻（同一天稳定、不同日期/账号变化、双向随机、当天边界 clamp）；
//   3. 到点窗口判定 [target, target+60)，次日 00:00 不误命中；
//   4. scheduled() 端到端：目标分钟前不签到，到点才签。

import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../src/index.js';
import {
  accountsDueAt,
  beijingParts,
  checkinTargetMinute,
  checkinTargetWindow,
  DEFAULT_CHECKIN_OFFSET,
  MAX_CHECKIN_OFFSET,
  minuteText,
  normalizeCheckinOffset,
  parseCheckinOffset,
} from '../src/schedule.js';
import { createMemoryKv } from './helpers/memkv.mjs';
import {
  createUpstreamMock,
  DAILY_PATH,
  jsonRes,
  makeAccount,
  STATUS_PATH,
} from './helpers/harness.mjs';

const DATE = '2026-11-14';

/** 北京时间当天分钟 -> UTC 毫秒（北京 00:00 = UTC 前一日 16:00）。 */
function beijingMinuteToUtc(date, minuteOfDay) {
  const [y, mo, d] = date.split('-').map(Number);
  return Date.UTC(y, mo - 1, d, 0, minuteOfDay - 480, 0, 0);
}

/** 找一个目标分钟落在安全区间内的账号，便于测试窗口左右边界。 */
function findCase(hour = 12, offset = 60) {
  const account = { id: 'acc_1', enabled: true, checkinHour: hour, checkinOffset: offset };
  for (let d = 1; d <= 28; d += 1) {
    const date = `2026-11-${String(d).padStart(2, '0')}`;
    const target = checkinTargetMinute(account, date);
    if (target > 60 && target + 60 < 1440) return { account, date, target };
  }
  throw new Error('找不到边界安全的测试日期');
}

/** 默认上游：今天没签到，签到成功。 */
function okUpstream() {
  return createUpstreamMock((call) => {
    if (call.path === STATUS_PATH) return jsonRes({ code: 0, data: { today_checked_in: false, streak_days: 3 } });
    if (call.path === DAILY_PATH) return jsonRes({ code: 0, data: { credit: 10, streak_days: 4 } });
    throw new Error(`[mock] 未预期端点 ${call.path}`);
  });
}

/** 用打桩的全局 fetch 跑一次 scheduled。 */
async function runCron(kv, scheduledTime, fetchImpl) {
  const original = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    await worker.scheduled({ cron: '* * * * *', scheduledTime }, { WB_KV: kv });
  } finally {
    globalThis.fetch = original;
  }
  return fetchImpl;
}

// ============ 解析与归一化 ============

test('parseCheckinOffset：只接受 0~720 的整数', () => {
  assert.equal(parseCheckinOffset(0), 0);
  assert.equal(parseCheckinOffset(60), 60);
  assert.equal(parseCheckinOffset(720), MAX_CHECKIN_OFFSET);
  assert.equal(parseCheckinOffset('60'), 60, '纯数字字符串应被接受（表单传值）');
  for (const bad of [-1, 721, 5.5, NaN, Infinity, 'abc', '', null, undefined, {}, []]) {
    assert.equal(parseCheckinOffset(bad), null, `${JSON.stringify(bad)} 应判非法`);
  }
});

test('normalizeCheckinOffset：非法/缺失回落 0', () => {
  assert.equal(normalizeCheckinOffset(undefined), DEFAULT_CHECKIN_OFFSET);
  assert.equal(normalizeCheckinOffset('abc'), 0);
  assert.equal(normalizeCheckinOffset(99), 99);
});

// ============ 北京时间分钟 ============

test('beijingParts：返回分钟与当天分钟数', () => {
  const parts = beijingParts(Date.UTC(2026, 10, 14, 4, 36, 0)); // 北京 11-14 12:36
  assert.equal(parts.date, DATE);
  assert.equal(parts.hour, 12);
  assert.equal(parts.minute, 36);
  assert.equal(parts.minuteOfDay, 756);
});

test('minuteText：分钟数格式化为 HH:MM', () => {
  assert.equal(minuteText(0), '00:00');
  assert.equal(minuteText(756), '12:36');
  assert.equal(minuteText(1439), '23:59');
  assert.equal(minuteText(NaN), '00:00');
});

// ============ 确定性随机目标 ============

test('checkinTargetMinute：offset=0 时目标就是整点', () => {
  const account = { id: 'acc_x', enabled: true, checkinHour: 12, checkinOffset: 0 };
  assert.equal(checkinTargetMinute(account, DATE), 720);
  assert.deepEqual(checkinTargetWindow(account, DATE), { target: 720, end: 780, base: 720, offset: 0 });
});

test('checkinTargetMinute：同一账号同一天结果固定，改日期/账号会变', () => {
  const account = { id: 'acc_x', enabled: true, checkinHour: 12, checkinOffset: 60 };
  const first = checkinTargetMinute(account, DATE);
  assert.equal(checkinTargetMinute(account, DATE), first, '同一天必须稳定');

  const dates = new Set();
  for (let d = 1; d <= 20; d += 1) {
    dates.add(checkinTargetMinute(account, `2026-11-${String(d).padStart(2, '0')}`));
  }
  assert.ok(dates.size > 1, '不同日期应产生不同目标');

  const others = new Set();
  for (let i = 0; i < 20; i += 1) {
    others.add(checkinTargetMinute({ ...account, id: `acc_${i}` }, DATE));
  }
  assert.ok(others.size > 1, '不同账号应产生不同目标');
});

test('checkinTargetMinute：偏移落在 ±offset 内，且双向随机', () => {
  const account = { id: 'acc_x', enabled: true, checkinHour: 12, checkinOffset: 60 };
  let hasNegative = false;
  let hasPositive = false;
  for (let d = 1; d <= 40; d += 1) {
    const date = `2026-11-${String(d).padStart(2, '0')}`;
    const delta = checkinTargetMinute(account, date) - 720;
    assert.ok(delta >= -60 && delta <= 60, `${date} 的偏移 ${delta} 超出 ±60`);
    if (delta < 0) hasNegative = true;
    if (delta > 0) hasPositive = true;
  }
  assert.equal(hasNegative && hasPositive, true, '应同时存在提前和延后的情况');
});

test('checkinTargetMinute：不早于当天 00:00，也不越过 23:59', () => {
  const atMidnight = { id: 'acc_midnight', enabled: true, checkinHour: 0, checkinOffset: 120 };
  const atLate = { id: 'acc_late', enabled: true, checkinHour: 23, checkinOffset: 120 };
  for (let d = 1; d <= 28; d += 1) {
    const date = `2026-11-${String(d).padStart(2, '0')}`;
    assert.ok(checkinTargetMinute(atMidnight, date) >= 0, '00:00 设置不得提前到前一天');
    assert.ok(checkinTargetMinute(atLate, date) <= 1439, '不得越过当天 23:59');
  }
  assert.ok(checkinTargetWindow(atLate, DATE).end <= 1440, '窗口不得跨到次日');
});

// ============ 到点窗口判定 ============

test('accountsDueAt：偏移账号只在 [target, target+60) 窗口内命中', () => {
  const { account, date, target } = findCase();
  assert.equal(accountsDueAt([account], beijingMinuteToUtc(date, target - 1)).length, 0, '目标前一分钟不到点');
  assert.equal(accountsDueAt([account], beijingMinuteToUtc(date, target)).length, 1, '目标分钟到点');
  assert.equal(accountsDueAt([account], beijingMinuteToUtc(date, target + 59)).length, 1, '窗口内仍到点');
  assert.equal(accountsDueAt([account], beijingMinuteToUtc(date, target + 60)).length, 0, '窗口结束后不到点');
});

test('accountsDueAt：次日 00:00 按新日期重新计算，不沿用前一天窗口', () => {
  const account = { id: 'acc_edge', enabled: true, checkinHour: 23, checkinOffset: 720 };
  const target = checkinTargetMinute(account, DATE);
  const win = checkinTargetWindow(account, DATE);
  // 无论当天窗口是否被截断，次日 00:00 的目标是「新日期」算出来的值
  assert.ok(target >= 0 && win.end <= 1440);
  const nextMinute = checkinTargetMinute(account, '2026-11-15');
  assert.equal(accountsDueAt([account], beijingMinuteToUtc('2026-11-15', 0)).length, nextMinute === 0 ? 1 : 0);
});

// ============ 端到端 scheduled ============

test('scheduled：随机偏移账号在目标分钟前不签到，到点才签到', async () => {
  const { account, date, target } = findCase();
  const kv = createMemoryKv();
  kv.seed('accounts', [{
    ...makeAccount(1),
    checkinHour: account.checkinHour,
    checkinOffset: account.checkinOffset,
  }]);

  const before = okUpstream();
  await runCron(kv, beijingMinuteToUtc(date, target - 1), before);
  assert.equal(before.calls.length, 0, '目标分钟前不应打上游');
  assert.equal(kv.json('checkin:day'), null);

  const at = okUpstream();
  await runCron(kv, beijingMinuteToUtc(date, target), at);
  assert.ok(at.calls.length > 0, '目标分钟应触发签到');
  const day = kv.json('checkin:day');
  assert.ok(day);
  assert.equal(day.date, date);
});
