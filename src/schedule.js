// src/schedule.js
// 签到调度：把「每个账号各自的签到小时 + 随机偏移」翻译成「这一轮 cron 该跑哪些账号」。
//
// 设计要点：
//   1. **按账号独立设置**，没有全局签到时间。10 个账号可以分别落在 8、9、10… 点，
//      避免同一分钟集中打上游（扎堆既像脚本，也容易触发风控）。
//   2. Cloudflare Cron 只有到分钟的表达力，但触发并不保证准点（边缘调度 + 冷启动
//      可能带来分钟级延迟），单点触发一旦错过就整天不签。所以 wrangler.toml 固定
//      `* * * * *` 每分钟轮询，再按「目标分钟」判断归属：
//        - 目标时刻起的 60 分钟内都算这个窗口（左闭右开，次日 00:00 不误命中）；
//        - 第一次成功就把结果写进 KV，后面各轮直接跳过（零写）；
//        - 第一次失败则后续轮次自动成为重试机会，天然容错。
//   3. **随机偏移**（checkinOffset，单位分钟，0~720）：每天按「日期 + 账号 id +
//      基准小时 + 偏移」做确定性哈希，生成当天目标时刻 = 基准 ± offset。
//      例如 12:00 偏移 60 分钟，可能落在 11:05 或 12:36；同一账号同一天结果固定。
//      目标 clamp 到当天 [00:00, 23:59]，所以设 00:00 不会跑到前一天。
//      offset = 0（默认）时目标就是整点，完全兼容旧行为。
//   4. **时区**：面板填的是北京时间（Asia/Shanghai），存储的也是北京时刻，
//      **不做 UTC 存储**，避免来回换算引入错误。Cron 表达式是 UTC，但因为用的是
//      「每分钟」这种与时区无关的写法，真正的时区转换只发生在
//      「UTC 时间戳 -> 北京日期/分钟」这一步（beijingParts）。
//      北京不实行夏令时，所以不需要处理 DST 跳变。

/** 视为「今天这个账号已经不用再签」的结果集合。 */
export const DONE_RESULTS = Object.freeze(['checked_in', 'already_checked_in']);

/** 是否属于「已完成」集合。 */
const DONE_SET = new Set(DONE_RESULTS);

/** 默认签到小时（北京时间 8 点）。账号没设置时回落这个值。 */
export const DEFAULT_CHECKIN_HOUR = 8;

/** 自动分配签到小时的起点（新账号从 8 点开始往后找空位）。 */
const HOUR_SEARCH_START = 8;

/**
 * 把毫秒时间戳换算成北京时间的日期与小时。
 *
 * 这是全项目**唯一**的 UTC -> 北京时间转换点。云端的 `scheduledTime`、`Date.now()`
 * 都是 UTC 毫秒，面板上用户填的是北京整点，两边在这里对齐。
 * @param {number} ms
 * @returns {{date:string, hour:number, minute:number, minuteOfDay:number}}
 *   date 形如 `2026-11-14`，hour 为 0~23，minuteOfDay 为当天 0~1439 分钟
 */
export function beijingParts(ms) {
  const t = Number.isFinite(ms) ? ms : 0;
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date(t));
    const pick = (type) => (parts.find((item) => item.type === type)?.value || '');
    const year = pick('year');
    const month = pick('month');
    const day = pick('day');
    // 'en-CA' 的 hour 在 24 点场景会给出 '24'，归一成 0
    const rawHour = Number(pick('hour'));
    const hour = Number.isFinite(rawHour) ? (rawHour === 24 ? 0 : rawHour) : 0;
    const rawMinute = Number(pick('minute'));
    const minute = Number.isFinite(rawMinute) ? rawMinute : 0;
    const minuteOfDay = hour * 60 + minute;
    if (year && month && day) {
      return { date: `${year}-${month}-${day}`, hour, minute, minuteOfDay };
    }
  } catch {
    // Intl 不可用时走 UTC 兜底（不应发生，Workers 运行时带 full ICU）
  }
  const fallback = new Date(t);
  const iso = fallback.toISOString();
  const hour = fallback.getUTCHours();
  const minute = fallback.getUTCMinutes();
  return { date: iso.slice(0, 10), hour, minute, minuteOfDay: hour * 60 + minute };
}

/**
 * 严格解析签到小时：只接受 0~23 的整数（也接受纯数字字符串）。
 * @param {*} value
 * @returns {number|null} 非法返回 null
 */
export function parseCheckinHour(value) {
  if (typeof value === 'string' && value.trim() === '') return null;
  const n = typeof value === 'string' ? Number(value) : value;
  if (!Number.isFinite(n) || !Number.isInteger(n)) return null;
  if (n < 0 || n > 23) return null;
  return n;
}

/**
 * 读取账号的签到小时，非法/缺失时回落到默认 8 点。
 * @param {*} value
 * @returns {number}
 */
export function normalizeCheckinHour(value) {
  const parsed = parseCheckinHour(value);
  return parsed === null ? DEFAULT_CHECKIN_HOUR : parsed;
}

/** 随机偏移上限（分钟）：12 小时。0 表示不随机。 */
export const MAX_CHECKIN_OFFSET = 720;

/** 默认偏移：0，保持旧版「整点执行」行为。 */
export const DEFAULT_CHECKIN_OFFSET = 0;

/** 到点后的重试窗口（分钟，左闭右开）：目标时刻起 60 分钟内可继续补签。 */
export const CHECKIN_RETRY_MINUTES = 60;

/** 当天分钟数上限（不含）：23:59 之后即次日。 */
const MINUTES_PER_DAY = 24 * 60;

/**
 * 严格解析随机偏移：只接受 0~720 的整数（也接受纯数字字符串）。
 * @param {*} value
 * @returns {number|null} 非法返回 null
 */
export function parseCheckinOffset(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = typeof value === 'string' ? Number(value) : value;
  if (!Number.isFinite(n) || !Number.isInteger(n)) return null;
  if (n < 0 || n > MAX_CHECKIN_OFFSET) return null;
  return n;
}

/**
 * 读取账号的随机偏移，非法/缺失时回落到 0（不随机）。
 * @param {*} value
 * @returns {number}
 */
export function normalizeCheckinOffset(value) {
  const parsed = parseCheckinOffset(value);
  return parsed === null ? DEFAULT_CHECKIN_OFFSET : parsed;
}

/**
 * FNV-1a 32 位哈希：为「日期 + 账号」生成稳定的随机源。
 * 不依赖 Math.random，保证同一账号同一天在任何边缘节点、任何轮询轮次都得到同一结果。
 * @param {string} text
 * @returns {number} 0 ~ 4294967295
 */
function hashSeed(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * 计算某账号某天在本轮调度中的目标窗口。
 *
 * 目标分钟 = clamp(基准小时*60 + delta, 0, 1439)，其中
 * delta = hash(日期|账号id|基准小时|偏移) % (2*offset+1) - offset。
 * 因此 delta 均匀落在 [-offset, +offset]，且同一天完全确定。
 * 窗口为 [target, target + 60)，截断到当天 23:59，不跨日。
 *
 * @param {object} account
 * @param {string} date 北京时间日期 `YYYY-MM-DD`
 * @returns {{target:number, end:number, base:number, offset:number}}
 */
export function checkinTargetWindow(account, date) {
  const base = normalizeCheckinHour(account && account.checkinHour) * 60;
  const offset = normalizeCheckinOffset(account && account.checkinOffset);
  let target = base;
  if (offset > 0) {
    const id = account && typeof account.id === 'string' ? account.id : '';
    const seed = `${date}|${id}|${base}|${offset}`;
    const delta = (hashSeed(seed) % (offset * 2 + 1)) - offset;
    target = Math.max(0, Math.min(MINUTES_PER_DAY - 1, base + delta));
  }
  const end = Math.min(MINUTES_PER_DAY, target + CHECKIN_RETRY_MINUTES);
  return { target, end, base, offset };
}

/**
 * 只取目标分钟（便于展示与测试）。
 * @param {object} account
 * @param {string} date
 * @returns {number}
 */
export function checkinTargetMinute(account, date) {
  return checkinTargetWindow(account, date).target;
}

/**
 * 当天分钟数 -> HH:MM 文本。
 * @param {number} minute
 * @returns {string}
 */
export function minuteText(minute) {
  const m = Number.isFinite(minute)
    ? Math.max(0, Math.min(MINUTES_PER_DAY - 1, Math.floor(minute)))
    : 0;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

/**
 * 给新账号分配一个签到小时：优先用调用方指定的值，否则从 8 点起找第一个未被占用的整点。
 *
 * 目的：批量导入 10 个账号时不要全部压在 8 点。规则透明、可预测，用户随时能在卡片上改。
 * 24 个整点都被占满时回落默认值（超过 24 个账号本就不允许，上限是 10）。
 * @param {object[]} accounts 现有账号
 * @param {*} preferred 期望值（非法/缺失则自动分配）
 * @returns {number}
 */
export function pickNextCheckinHour(accounts, preferred) {
  const explicit = parseCheckinHour(preferred);
  if (explicit !== null) return explicit;
  const used = new Set();
  for (const account of Array.isArray(accounts) ? accounts : []) {
    if (!account || typeof account !== 'object') continue;
    if (account.checkinHour === undefined || account.checkinHour === null) continue;
    used.add(normalizeCheckinHour(account.checkinHour));
  }
  for (let i = 0; i < 24; i += 1) {
    const hour = (HOUR_SEARCH_START + i) % 24;
    if (!used.has(hour)) return hour;
  }
  return DEFAULT_CHECKIN_HOUR;
}

/**
 * 这一轮该处理哪些账号：已启用 + 当前北京分钟落在该账号的目标窗口内。
 *
 * 窗口由 checkinTargetWindow 根据签到小时与随机偏移算出：
 * 偏移为 0 时等价于旧版「当前小时 == 签到小时」；偏移大于 0 时，
 * 只有走到当天随机目标时刻（及其后 60 分钟重试窗口）才算到点。
 * @param {object[]} accounts
 * @param {number} ms
 * @returns {object[]}
 */
export function accountsDueAt(accounts, ms) {
  const { date, minuteOfDay } = beijingParts(ms);
  return (Array.isArray(accounts) ? accounts : []).filter((account) => {
    if (!account || typeof account !== 'object') return false;
    if (account.enabled !== true) return false;
    if (typeof account.id !== 'string' || !account.id) return false;
    const { target, end } = checkinTargetWindow(account, date);
    return minuteOfDay >= target && minuteOfDay < end;
  });
}

/**
 * 北京时间整点 -> 展示文本，如 8 -> `08:00`。
 * @param {number} hour
 * @returns {string}
 */
export function beijingHourText(hour) {
  return `${String(normalizeCheckinHour(hour)).padStart(2, '0')}:00`;
}

/**
 * 毫秒时间戳 -> 北京时间的日期时间文本 `YYYY-MM-DD HH:MM`（面向用户展示）。
 * @param {number} ms
 * @returns {string}
 */
export function beijingDateTimeText(ms) {
  const t = Number.isFinite(ms) ? ms : 0;
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date(t));
    const pick = (type) => (parts.find((item) => item.type === type)?.value || '');
    const year = pick('year');
    const month = pick('month');
    const day = pick('day');
    const rawHour = Number(pick('hour'));
    const hour = Number.isFinite(rawHour) ? (rawHour === 24 ? 0 : rawHour) : 0;
    const minute = pick('minute');
    if (year && month && day) {
      return `${year}-${month}-${day} ${String(hour).padStart(2, '0')}:${minute || '00'}`;
    }
  } catch {
    // Intl 不可用时走 UTC 兜底
  }
  return new Date(t).toISOString().replace('T', ' ').slice(0, 16);
}

/**
 * 北京时间整点 -> 对应的 UTC 整点文本（跨日只关心钟点，便于面板提示）。
 * 例：北京 08:00 -> UTC 00:00；北京 00:00 -> UTC 16:00（前一日）。
 * @param {number} hour
 * @returns {string}
 */
export function utcHourText(hour) {
  const utcHour = ((normalizeCheckinHour(hour) - 8) % 24 + 24) % 24;
  return `${String(utcHour).padStart(2, '0')}:00`;
}

/**
 * 算出这一轮需要签到的账号 id。
 * 规则：
 *   - 当天的记录日期不是今天 -> 全部待签；
 *   - 是今天 -> 排除已成功（checked_in / already_checked_in）的账号；
 *   - 失败结果不写入记录，所以失败账号天然会被重试。
 * @param {object[]} accounts 本轮到点的账号
 * @param {{date?:string, accounts?:Record<string,{result?:string}>}|null} dayRecord
 * @param {string} date 北京时间日期 `YYYY-MM-DD`
 * @returns {string[]}
 */
export function pendingAccountIds(accounts, dayRecord, date) {
  const list = Array.isArray(accounts) ? accounts.filter((item) => item && typeof item.id === 'string' && item.id) : [];
  const record = dayRecord && typeof dayRecord === 'object' ? dayRecord : null;
  const sameDay = Boolean(record && record.date === date);
  const doneMap = sameDay && record.accounts && typeof record.accounts === 'object' ? record.accounts : null;
  if (!doneMap) return list.map((account) => account.id);
  return list
    .filter((account) => {
      const hit = doneMap[account.id];
      return !(hit && typeof hit === 'object' && DONE_SET.has(hit.result));
    })
    .map((account) => account.id);
}

/**
 * 把本次 run 的成功结果合并进当日记录。
 * 只记成功：失败不入库，才会被后续几轮重试捞起来。
 * @param {{date?:string, accounts?:object}|null} dayRecord 旧记录
 * @param {string} date 北京时间日期
 * @param {object[]} entries runCheckin 的 entries
 * @param {string} nowIso 写入时刻（ISO）
 * @returns {object|null} 新的记录；没有任何成功（且无历史）时返回 null，表示不必写
 */
export function mergeDayRecord(dayRecord, date, entries, nowIso) {
  const record = dayRecord && typeof dayRecord === 'object' && dayRecord.date === date ? dayRecord : null;
  const accounts = record && record.accounts && typeof record.accounts === 'object'
    ? { ...record.accounts }
    : {};
  let changed = false;
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || typeof entry.accountId !== 'string' || !entry.accountId) continue;
    if (!DONE_SET.has(entry.result)) continue;
    const prev = accounts[entry.accountId];
    if (prev && prev.result === entry.result) continue;
    accounts[entry.accountId] = { result: entry.result, at: nowIso };
    changed = true;
  }
  if (!changed && record) return null;
  if (!changed && Object.keys(accounts).length === 0) return null;
  return { date, accounts, updatedAt: nowIso };
}

/**
 * 当日记录是否已经覆盖所有给定账号（用于「零写提前返回」）。
 * @param {object[]} accounts 本轮到点的账号
 * @param {{date?:string, accounts?:object}|null} dayRecord
 * @param {string} date
 * @returns {boolean}
 */
export function isDayComplete(accounts, dayRecord, date) {
  return pendingAccountIds(accounts, dayRecord, date).length === 0;
}

/** 供外部复用的「已完成」判定。 */
export function isDoneResult(result) {
  return DONE_SET.has(result);
}
