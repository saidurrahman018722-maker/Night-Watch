export const MONEY_IN_TYPES = new Set(["SALARY_CREDIT", "REMITTANCE_IN"]);
export const MONEY_OUT_TYPES = new Set([
  "TRANSFER",
  "MFS_CASHOUT",
  "CARD_TXN",
  "BILL_PAY",
]);
export const MONEY_TYPES = new Set([...MONEY_IN_TYPES, ...MONEY_OUT_TYPES]);

export const VALID_EVENT_TYPES = new Set([
  "ANALYST_VERDICT",
  "BENEFICIARY_ADD",
  "BILL_PAY",
  "CARD_TXN",
  "DEVICE_CHANGE",
  "LOGIN",
  "MFS_CASHOUT",
  "PASSWORD_RESET",
  "REMITTANCE_IN",
  "RULES_UPDATE",
  "SALARY_CREDIT",
  "SESSION_END",
  "SESSION_START",
  "SIM_SWAP",
  "TRANSFER",
]);

const SEGMENTS = new Set([
  "STUDENT",
  "SALARIED",
  "BUSINESS",
  "ELDERLY",
  "EXPAT_FAMILY",
  "GENERAL",
]);
const AGE_BANDS = new Set(["18-25", "26-35", "36-45", "46-59", "60+"]);
const RAILS = new Set(["NPSB", "BEFTN", "RTGS", "INTERNAL"]);
const ENTRY_MODES = new Set(["ONLINE", "POS"]);
const VERDICTS = new Set(["FRAUD", "LEGIT"]);

const TS_REGEX = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\+06:00$/;
const DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isNonEmptyString(v) {
  return typeof v === "string" && v.length > 0;
}

function isString(v) {
  return typeof v === "string";
}

function isPosInt(v) {
  return typeof v === "number" && Number.isInteger(v) && v > 0;
}

function isNonNegInt(v) {
  return typeof v === "number" && Number.isInteger(v) && v >= 0;
}

function isValidCalendarDate(y, m, d) {
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

export function parseDhakaTimestampMs(ts) {
  if (typeof ts !== "string") return null;
  const m = TS_REGEX.exec(ts);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (!isValidCalendarDate(year, month, day)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  return Date.UTC(year, month - 1, day, hour - 6, minute, second);
}

export function isValidDateStr(d) {
  if (typeof d !== "string") return false;
  const m = DATE_REGEX.exec(d);
  if (!m) return false;
  return isValidCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]));
}

function requireFields(obj, fields) {
  for (const f of fields) {
    if (!Object.hasOwn(obj, f) || obj[f] === null || obj[f] === undefined) {
      return { ok: false, status: 400, error: "MISSING_FIELD" };
    }
  }
  return null;
}

function validateCustomer(customer) {
  if (!isPlainObject(customer)) {
    return { ok: false, status: 400, error: "INVALID_FIELD" };
  }
  const missing = requireFields(customer, [
    "id",
    "segment",
    "age_band",
    "account_age_days",
    "last_active_days",
    "avg_monthly_out",
    "home_geo",
  ]);
  if (missing) return missing;

  if (
    !isNonEmptyString(customer.id) ||
    !SEGMENTS.has(customer.segment) ||
    !AGE_BANDS.has(customer.age_band) ||
    !isNonNegInt(customer.account_age_days) ||
    !isNonNegInt(customer.last_active_days) ||
    !isNonNegInt(customer.avg_monthly_out) ||
    !isString(customer.home_geo)
  ) {
    return { ok: false, status: 400, error: "INVALID_FIELD" };
  }
  return null;
}

function validateCounterparty(cp) {
  if (!isPlainObject(cp)) {
    return { ok: false, status: 400, error: "INVALID_FIELD" };
  }
  const missing = requireFields(cp, ["account_id", "bank", "name"]);
  if (missing) return missing;

  // counterparty.first_seen key itself is required, value may be null or YYYY-MM-DD
  if (!Object.hasOwn(cp, "first_seen") || cp.first_seen === undefined) {
    return { ok: false, status: 400, error: "MISSING_FIELD" };
  }
  if (
    !isNonEmptyString(cp.account_id) ||
    !isString(cp.bank) ||
    !isString(cp.name)
  ) {
    return { ok: false, status: 400, error: "INVALID_FIELD" };
  }
  if (cp.first_seen !== null && !isValidDateStr(cp.first_seen)) {
    return { ok: false, status: 400, error: "INVALID_FIELD" };
  }
  return null;
}

function validateBeneficiary(b) {
  if (!isPlainObject(b)) {
    return { ok: false, status: 400, error: "INVALID_FIELD" };
  }
  const missing = requireFields(b, ["account_id", "bank", "name"]);
  if (missing) return missing;
  if (
    !isNonEmptyString(b.account_id) ||
    !isString(b.bank) ||
    !isString(b.name)
  ) {
    return { ok: false, status: 400, error: "INVALID_FIELD" };
  }
  return null;
}

function validateMerchant(m) {
  if (!isPlainObject(m)) {
    return { ok: false, status: 400, error: "INVALID_FIELD" };
  }
  const missing = requireFields(m, ["id", "category", "country"]);
  if (missing) return missing;
  if (
    !isNonEmptyString(m.id) ||
    !isString(m.category) ||
    !isString(m.country)
  ) {
    return { ok: false, status: 400, error: "INVALID_FIELD" };
  }
  return null;
}

function validateRulesetShape(rules) {
  if (!isPlainObject(rules)) {
    return { ok: false, status: 400, error: "INVALID_FIELD" };
  }
  const missing = requireFields(rules, ["version", "default", "rules"]);
  if (missing) return missing;
  if (
    !isString(rules.version) ||
    !isPlainObject(rules.default) ||
    !Array.isArray(rules.rules)
  ) {
    return { ok: false, status: 400, error: "INVALID_FIELD" };
  }
  return null;
}

function validateSessionConfig(config) {
  if (!isPlainObject(config)) {
    return { ok: false, status: 400, error: "INVALID_FIELD" };
  }
  const missing = requireFields(config, [
    "night_start",
    "night_end",
    "hold_capacity_per_hour",
    "gap_timeout_ms",
    "accounts",
    "rules",
  ]);
  if (missing) return missing;

  if (
    parseDhakaTimestampMs(config.night_start) === null ||
    parseDhakaTimestampMs(config.night_end) === null ||
    !isNonNegInt(config.hold_capacity_per_hour) ||
    !isNonNegInt(config.gap_timeout_ms) ||
    !Array.isArray(config.accounts)
  ) {
    return { ok: false, status: 400, error: "INVALID_FIELD" };
  }

  for (const acc of config.accounts) {
    if (!isPlainObject(acc)) {
      return { ok: false, status: 400, error: "INVALID_FIELD" };
    }
    const accMissing = requireFields(acc, ["account_id", "customer_id", "balance"]);
    if (accMissing) return accMissing;
    if (
      !isNonEmptyString(acc.account_id) ||
      !isNonEmptyString(acc.customer_id) ||
      !isNonNegInt(acc.balance)
    ) {
      return { ok: false, status: 400, error: "INVALID_FIELD" };
    }
  }

  return validateRulesetShape(config.rules);
}

const REQUIRED_FIELDS_BY_TYPE = {
  ANALYST_VERDICT: ["ref_seq", "verdict"],
  BENEFICIARY_ADD: ["customer", "beneficiary"],
  BILL_PAY: ["customer", "account_id", "amount", "biller_category"],
  CARD_TXN: ["customer", "account_id", "amount", "card_id", "merchant", "entry_mode"],
  DEVICE_CHANGE: ["customer", "old_device_id", "new_device_id"],
  LOGIN: ["customer", "device_id", "geo", "success"],
  MFS_CASHOUT: ["customer", "account_id", "amount", "agent_id", "geo"],
  PASSWORD_RESET: ["customer", "device_id", "method"],
  REMITTANCE_IN: ["customer", "account_id", "amount", "source_country"],
  RULES_UPDATE: ["rules"],
  SALARY_CREDIT: ["customer", "account_id", "amount", "source"],
  SESSION_END: [],
  SESSION_START: ["config"],
  SIM_SWAP: ["customer"],
  TRANSFER: ["customer", "account_id", "amount", "rail", "device_id", "geo", "counterparty"],
};

export function validateEvent(body, getSession) {
  if (!isPlainObject(body)) {
    return { ok: false, status: 400, error: "MALFORMED_JSON" };
  }

  const envMissing = requireFields(body, [
    "session_id",
    "seq",
    "type",
    "ts",
    "received_at",
  ]);
  if (envMissing) return envMissing;

  if (typeof body.type !== "string") {
    return { ok: false, status: 400, error: "INVALID_FIELD" };
  }
  if (!VALID_EVENT_TYPES.has(body.type)) {
    return { ok: false, status: 400, error: "UNKNOWN_TYPE" };
  }

  if (
    !isNonEmptyString(body.session_id) ||
    !isPosInt(body.seq) ||
    parseDhakaTimestampMs(body.ts) === null ||
    parseDhakaTimestampMs(body.received_at) === null
  ) {
    return { ok: false, status: 400, error: "INVALID_FIELD" };
  }

  const reqFields = REQUIRED_FIELDS_BY_TYPE[body.type];
  const typeMissing = requireFields(body, reqFields);
  if (typeMissing) return typeMissing;

  if (reqFields.includes("customer")) {
    const cErr = validateCustomer(body.customer);
    if (cErr) return cErr;
  }

  if (MONEY_TYPES.has(body.type)) {
    if (!isNonEmptyString(body.account_id) || !isPosInt(body.amount)) {
      return { ok: false, status: 400, error: "INVALID_FIELD" };
    }
  }

  switch (body.type) {
    case "SESSION_START": {
      const err = validateSessionConfig(body.config);
      if (err) return err;
      break;
    }
    case "RULES_UPDATE": {
      const err = validateRulesetShape(body.rules);
      if (err) return err;
      break;
    }
    case "ANALYST_VERDICT": {
      if (!isPosInt(body.ref_seq) || !VERDICTS.has(body.verdict)) {
        return { ok: false, status: 400, error: "INVALID_FIELD" };
      }
      break;
    }
    case "BENEFICIARY_ADD": {
      const err = validateBeneficiary(body.beneficiary);
      if (err) return err;
      break;
    }
    case "BILL_PAY": {
      if (!isString(body.biller_category)) {
        return { ok: false, status: 400, error: "INVALID_FIELD" };
      }
      break;
    }
    case "CARD_TXN": {
      if (!isString(body.card_id) || !ENTRY_MODES.has(body.entry_mode)) {
        return { ok: false, status: 400, error: "INVALID_FIELD" };
      }
      const mErr = validateMerchant(body.merchant);
      if (mErr) return mErr;
      break;
    }
    case "DEVICE_CHANGE": {
      if (!isString(body.old_device_id) || !isString(body.new_device_id)) {
        return { ok: false, status: 400, error: "INVALID_FIELD" };
      }
      break;
    }
    case "LOGIN": {
      if (
        !isString(body.device_id) ||
        !isString(body.geo) ||
        typeof body.success !== "boolean"
      ) {
        return { ok: false, status: 400, error: "INVALID_FIELD" };
      }
      break;
    }
    case "MFS_CASHOUT": {
      if (!isString(body.agent_id) || !isString(body.geo)) {
        return { ok: false, status: 400, error: "INVALID_FIELD" };
      }
      if (
        Object.hasOwn(body, "memo") &&
        body.memo !== null &&
        body.memo !== undefined &&
        !isString(body.memo)
      ) {
        return { ok: false, status: 400, error: "INVALID_FIELD" };
      }
      break;
    }
    case "PASSWORD_RESET": {
      if (!isString(body.device_id) || !isString(body.method)) {
        return { ok: false, status: 400, error: "INVALID_FIELD" };
      }
      break;
    }
    case "REMITTANCE_IN": {
      if (!isString(body.source_country)) {
        return { ok: false, status: 400, error: "INVALID_FIELD" };
      }
      break;
    }
    case "SALARY_CREDIT": {
      if (!isString(body.source)) {
        return { ok: false, status: 400, error: "INVALID_FIELD" };
      }
      break;
    }
    case "TRANSFER": {
      if (
        !RAILS.has(body.rail) ||
        !isString(body.device_id) ||
        !isString(body.geo)
      ) {
        return { ok: false, status: 400, error: "INVALID_FIELD" };
      }
      if (
        Object.hasOwn(body, "memo") &&
        body.memo !== null &&
        body.memo !== undefined &&
        !isString(body.memo)
      ) {
        return { ok: false, status: 400, error: "INVALID_FIELD" };
      }
      const cpErr = validateCounterparty(body.counterparty);
      if (cpErr) return cpErr;
      break;
    }
    case "SESSION_END":
    case "SIM_SWAP":
      break;
  }

  const session = getSession(body.session_id);
  if (body.type !== "SESSION_START" && !session) {
    return { ok: false, status: 400, error: "UNKNOWN_SESSION" };
  }

  if (MONEY_TYPES.has(body.type)) {
    if (!session.accounts.has(body.account_id)) {
      return { ok: false, status: 400, error: "UNKNOWN_ACCOUNT" };
    }
    if (
      body.type === "TRANSFER" &&
      body.rail === "INTERNAL" &&
      !session.accounts.has(body.counterparty.account_id)
    ) {
      return { ok: false, status: 400, error: "UNKNOWN_ACCOUNT" };
    }
  }

  return { ok: true };
}

export function canonicalize(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map(canonicalize).join(",") + "]";
  }
  const keys = Object.keys(value).sort();
  return (
    "{" +
    keys
      .map((k) => JSON.stringify(k) + ":" + canonicalize(value[k]))
      .join(",") +
    "}"
  );
}
