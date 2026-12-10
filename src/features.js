import { MONEY_OUT_TYPES, parseDhakaTimestampMs } from "./validator.js";

export const KNOWN_BUILTIN_FACTS = new Set([
  "account.balance",
  "txn.hour",
  "txn.geo_is_home",
  "txn.amount_pct_of_monthly_avg",
  "counterparty.is_new",
  "counterparty.first_seen_days",
  "counterparty.confirmed_fraud",
  "counterparty.mins_since_beneficiary_add",
]);

const OUTGOING_TYPES = new Set([
  "TRANSFER",
  "MFS_CASHOUT",
  "CARD_TXN",
  "BILL_PAY",
]);

function getPath(obj, path) {
  let cur = obj;
  for (const part of path) {
    if (cur === null || cur === undefined || typeof cur !== "object") {
      return undefined;
    }
    if (!Object.hasOwn(cur, part)) return undefined;
    cur = cur[part];
  }
  return cur;
}

function getKey(event, keyPath) {
  const val = getPath(event, keyPath);
  return val === undefined || val === null ? null : val;
}

function dhakaDateToDayNumber(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / 86400000);
}

function computeBuiltinFact(name, event, session) {
  const isMoneyOut = MONEY_OUT_TYPES.has(event.type);
  const isTransfer = event.type === "TRANSFER";

  switch (name) {
    case "account.balance": {
      if (!isMoneyOut) return null;
      const acc = session.accounts.get(event.account_id);
      return acc ? acc.balance : null;
    }
    case "txn.hour": {
      if (!isMoneyOut) return null;
      return Number(event.ts.slice(11, 13));
    }
    case "txn.geo_is_home": {
      if (!isMoneyOut) return null;
      if (!Object.hasOwn(event, "geo") || event.geo === null || event.geo === undefined) {
        return null;
      }
      const homeGeo = event.customer?.home_geo;
      if (homeGeo === null || homeGeo === undefined) return null;
      return event.geo === homeGeo;
    }
    case "txn.amount_pct_of_monthly_avg": {
      if (!isMoneyOut) return null;
      const avg = Math.max(1, event.customer.avg_monthly_out);
      return Number((BigInt(event.amount) * 100n) / BigInt(avg));
    }
    case "counterparty.is_new": {
      if (!isTransfer) return null;
      return event.counterparty.first_seen === null;
    }
    case "counterparty.first_seen_days": {
      if (!isTransfer) return null;
      if (event.counterparty.first_seen === null) return null;
      const eventDay = dhakaDateToDayNumber(event.ts.slice(0, 10));
      const firstSeenDay = dhakaDateToDayNumber(event.counterparty.first_seen);
      return eventDay - firstSeenDay;
    }
    case "counterparty.confirmed_fraud": {
      if (!isTransfer) return null;
      return session.confirmedFraudPayees.has(event.counterparty.account_id);
    }
    case "counterparty.mins_since_beneficiary_add": {
      if (!isTransfer) return null;
      const custId = event.customer?.id;
      const cpId = event.counterparty?.account_id;
      if (!custId || !cpId) return null;
      const curMs = parseDhakaTimestampMs(event.ts);
      for (let i = session.history.length - 1; i >= 0; i--) {
        const prev = session.history[i];
        if (
          prev.type === "BENEFICIARY_ADD" &&
          prev.customer?.id === custId &&
          prev.beneficiary?.account_id === cpId
        ) {
          const prevMs = parseDhakaTimestampMs(prev.ts);
          return Math.floor((curMs - prevMs) / 60000);
        }
      }
      return null;
    }
    default:
      return null;
  }
}

function buildFeatureDefs() {
  const defs = new Map();

  const addWindowAgg = (name, { types, keyPath, windowMin, includeCurrent = false, agg, filter, valuePath }) => {
    defs.set(name, { kind: "window", types: new Set(types), keyPath, windowMin, includeCurrent, agg, filter, valuePath });
  };

  const addLatest = (name, { types, keyPath, filter, mode, valuePath }) => {
    defs.set(name, { kind: "latest", types: new Set(types), keyPath, filter, mode, valuePath });
  };

  addWindowAgg("f.agents_90m", {
    types: ["MFS_CASHOUT"],
    keyPath: ["account_id"],
    windowMin: 90,
    includeCurrent: true,
    agg: "distinct",
    valuePath: ["agent_id"],
  });

  addWindowAgg("f.bills_20m", {
    types: ["BILL_PAY"],
    keyPath: ["account_id"],
    windowMin: 20,
    agg: "count",
  });

  addWindowAgg("f.card_30m", {
    types: ["CARD_TXN"],
    keyPath: ["card_id"],
    windowMin: 30,
    agg: "count",
  });

  addWindowAgg("f.card_cnt_5m", {
    types: ["CARD_TXN"],
    keyPath: ["card_id"],
    windowMin: 5,
    agg: "count",
  });

  addWindowAgg("f.card_count_10m", {
    types: ["CARD_TXN"],
    keyPath: ["card_id"],
    windowMin: 10,
    agg: "count",
  });

  addWindowAgg("f.card_max_120m", {
    types: ["CARD_TXN"],
    keyPath: ["card_id"],
    windowMin: 120,
    includeCurrent: true,
    agg: "max",
    valuePath: ["amount"],
  });

  addWindowAgg("f.card_max_30m", {
    types: ["CARD_TXN"],
    keyPath: ["card_id"],
    windowMin: 30,
    agg: "max",
    valuePath: ["amount"],
  });

  addWindowAgg("f.card_txn_15m", {
    types: ["CARD_TXN"],
    keyPath: ["card_id"],
    windowMin: 15,
    agg: "count",
  });

  addWindowAgg("f.cash_count_60m", {
    types: ["MFS_CASHOUT"],
    keyPath: ["customer", "id"],
    windowMin: 60,
    agg: "count",
  });

  addWindowAgg("f.cash_max_45m", {
    types: ["MFS_CASHOUT"],
    keyPath: ["account_id"],
    windowMin: 45,
    agg: "max",
    valuePath: ["amount"],
  });

  addWindowAgg("f.cashouts_10m", {
    types: ["MFS_CASHOUT"],
    keyPath: ["account_id"],
    windowMin: 10,
    agg: "count",
  });

  addWindowAgg("f.cp_senders_30m", {
    types: ["TRANSFER"],
    keyPath: ["counterparty", "account_id"],
    windowMin: 30,
    includeCurrent: true,
    agg: "distinct",
    valuePath: ["account_id"],
  });

  addWindowAgg("f.cust_amt_60m", {
    types: ["TRANSFER", "LOGIN"],
    keyPath: ["customer", "id"],
    windowMin: 60,
    agg: "sum",
    valuePath: ["amount"],
  });

  addWindowAgg("f.dev_big_60m", {
    types: ["TRANSFER", "MFS_CASHOUT"],
    keyPath: ["device_id"],
    windowMin: 60,
    agg: "count",
    filter: (e) => typeof e.amount === "number" && e.amount >= 10000,
  });

  addWindowAgg("f.dev_fail_30m", {
    types: ["LOGIN"],
    keyPath: ["device_id"],
    windowMin: 30,
    agg: "count",
    filter: (e) => e.success === false,
  });

  addWindowAgg("f.dev_people_60m", {
    types: ["LOGIN", "TRANSFER"],
    keyPath: ["device_id"],
    windowMin: 60,
    agg: "distinct",
    valuePath: ["customer", "id"],
  });

  addWindowAgg("f.devices_60m", {
    types: ["LOGIN"],
    keyPath: ["customer", "id"],
    windowMin: 60,
    agg: "distinct",
    valuePath: ["device_id"],
  });

  addWindowAgg("f.failed_25m", {
    types: ["LOGIN"],
    keyPath: ["customer", "id"],
    windowMin: 25,
    agg: "count",
    filter: (e) => e.success === false,
  });

  for (const n of [20, 30, 45, 60]) {
    addWindowAgg(`f.failed_logins_${n}m`, {
      types: ["LOGIN"],
      keyPath: ["customer", "id"],
      windowMin: n,
      agg: "count",
      filter: (e) => e.success === false,
    });
  }

  addLatest("f.last_memo", {
    types: ["TRANSFER"],
    keyPath: ["account_id"],
    mode: "value",
    valuePath: ["memo"],
  });

  addLatest("f.last_out_memo", {
    types: ["TRANSFER", "MFS_CASHOUT"],
    keyPath: ["account_id"],
    mode: "value",
    valuePath: ["memo"],
  });

  addLatest("f.last_reset_method", {
    types: ["PASSWORD_RESET"],
    keyPath: ["customer", "id"],
    mode: "value",
    valuePath: ["method"],
  });

  addLatest("f.mins_since_device_change", {
    types: ["DEVICE_CHANGE"],
    keyPath: ["customer", "id"],
    mode: "mins_since",
  });

  addLatest("f.mins_since_fail", {
    types: ["LOGIN"],
    keyPath: ["customer", "id"],
    filter: (e) => e.success === false,
    mode: "mins_since",
  });

  addLatest("f.mins_since_login", {
    types: ["LOGIN"],
    keyPath: ["customer", "id"],
    filter: (e) => e.success === true,
    mode: "mins_since",
  });

  addLatest("f.mins_since_out", {
    types: OUTGOING_TYPES,
    keyPath: ["account_id"],
    mode: "mins_since",
  });

  addLatest("f.mins_since_reset", {
    types: ["PASSWORD_RESET"],
    keyPath: ["customer", "id"],
    mode: "mins_since",
  });

  addLatest("f.mins_since_sim_swap", {
    types: ["SIM_SWAP"],
    keyPath: ["customer", "id"],
    mode: "mins_since",
  });

  addLatest("f.new_device", {
    types: ["DEVICE_CHANGE"],
    keyPath: ["customer", "id"],
    mode: "value",
    valuePath: ["new_device_id"],
  });

  addWindowAgg("f.out_cnt_60m", {
    types: OUTGOING_TYPES,
    keyPath: ["account_id"],
    windowMin: 60,
    agg: "count",
  });

  for (const n of [10, 15, 20, 25, 30]) {
    addWindowAgg(`f.out_count_${n}m`, {
      types: OUTGOING_TYPES,
      keyPath: ["account_id"],
      windowMin: n,
      agg: "count",
    });
  }

  addWindowAgg("f.out_new_sum_90m", {
    types: ["TRANSFER"],
    keyPath: ["account_id"],
    windowMin: 90,
    agg: "sum",
    valuePath: ["amount"],
    filter: (e) =>
      e.counterparty?.first_seen === null || e.counterparty?.first_seen === undefined,
  });

  addWindowAgg("f.out_sum_30m_inc", {
    types: OUTGOING_TYPES,
    keyPath: ["account_id"],
    windowMin: 30,
    includeCurrent: true,
    agg: "sum",
    valuePath: ["amount"],
  });

  for (const n of [15, 30, 60, 90]) {
    addWindowAgg(`f.out_sum_${n}m`, {
      types: OUTGOING_TYPES,
      keyPath: ["account_id"],
      windowMin: n,
      agg: "sum",
      valuePath: ["amount"],
    });
  }

  addWindowAgg("f.payers_60m", {
    types: ["TRANSFER"],
    keyPath: ["counterparty", "account_id"],
    windowMin: 60,
    agg: "distinct",
    valuePath: ["account_id"],
  });

  addWindowAgg("f.senders_15m", {
    types: ["TRANSFER"],
    keyPath: ["counterparty", "account_id"],
    windowMin: 15,
    includeCurrent: true,
    agg: "distinct",
    valuePath: ["account_id"],
  });

  addWindowAgg("f.senders_to_cp_60m", {
    types: ["TRANSFER"],
    keyPath: ["counterparty", "account_id"],
    windowMin: 60,
    includeCurrent: true,
    agg: "distinct",
    valuePath: ["account_id"],
  });

  addWindowAgg("f.small_card_10m", {
    types: ["CARD_TXN"],
    keyPath: ["card_id"],
    windowMin: 10,
    agg: "count",
    filter: (e) => typeof e.amount === "number" && e.amount <= 100,
  });

  addWindowAgg("f.tr_max_60m", {
    types: ["TRANSFER"],
    keyPath: ["account_id"],
    windowMin: 60,
    agg: "max",
    valuePath: ["amount"],
  });

  return defs;
}

export const KNOWN_FEATURES = buildFeatureDefs();

function computeFeature(def, event, session) {
  const curKey = getKey(event, def.keyPath);
  if (curKey === null) return null;

  const curMs = parseDhakaTimestampMs(event.ts);

  if (def.kind === "latest") {
    for (let i = session.history.length - 1; i >= 0; i--) {
      const prev = session.history[i];
      if (!def.types.has(prev.type)) continue;
      if (getKey(prev, def.keyPath) !== curKey) continue;
      if (def.filter && !def.filter(prev)) continue;

      if (def.mode === "mins_since") {
        const prevMs = parseDhakaTimestampMs(prev.ts);
        return Math.floor((curMs - prevMs) / 60000);
      }
      const val = getPath(prev, def.valuePath);
      return val === undefined || val === null ? null : val;
    }
    return null;
  }

  const minMs = curMs - def.windowMin * 60000;
  const candidates = [];

  for (let i = session.history.length - 1; i >= 0; i--) {
    const prev = session.history[i];
    const prevMs = parseDhakaTimestampMs(prev.ts);
    if (prevMs < minMs) break; // history is in seq / strictly non-decreasing ts order
    if (prevMs <= curMs) {
      candidates.push(prev);
    }
  }
  if (def.includeCurrent) {
    candidates.push(event);
  }

  let count = 0;
  let sum = 0;
  let maxVal = null;
  const distinctSet = def.agg === "distinct" ? new Set() : null;

  for (const item of candidates) {
    if (!def.types.has(item.type)) continue;
    if (getKey(item, def.keyPath) !== curKey) continue;
    if (def.filter && !def.filter(item)) continue;

    if (def.agg === "count") {
      count++;
    } else if (def.agg === "sum") {
      const val = getPath(item, def.valuePath);
      if (typeof val === "number") sum += val;
    } else if (def.agg === "max") {
      const val = getPath(item, def.valuePath);
      if (typeof val === "number") {
        if (maxVal === null || val > maxVal) maxVal = val;
      }
    } else if (def.agg === "distinct") {
      const val = getPath(item, def.valuePath);
      if (val !== undefined && val !== null) {
        distinctSet.add(`${typeof val}:${String(val)}`);
      }
    }
  }

  if (def.agg === "count") return count;
  if (def.agg === "sum") return sum;
  if (def.agg === "max") return maxVal;
  if (def.agg === "distinct") return distinctSet.size;
  return null;
}

export function isKnownFactOrFeature(name) {
  return KNOWN_BUILTIN_FACTS.has(name) || KNOWN_FEATURES.has(name);
}

export function computeFact(name, event, session) {
  if (KNOWN_BUILTIN_FACTS.has(name)) {
    return computeBuiltinFact(name, event, session);
  }
  const def = KNOWN_FEATURES.get(name);
  if (def) {
    return computeFeature(def, event, session);
  }
  return null;
}
