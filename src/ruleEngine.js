import { computeFact, isKnownFactOrFeature } from "./features.js";

export const KNOWN_EVENT_FIELDS = new Set([
  "event.type",
  "event.amount",
  "event.account_id",
  "event.customer.id",
  "event.customer.segment",
  "event.customer.age_band",
  "event.customer.account_age_days",
  "event.customer.last_active_days",
  "event.customer.avg_monthly_out",
  "event.customer.home_geo",
  "event.geo",
  "event.device_id",
  "event.rail",
  "event.memo",
  "event.counterparty.account_id",
  "event.counterparty.bank",
  "event.counterparty.name",
  "event.counterparty.first_seen",
  "event.agent_id",
  "event.card_id",
  "event.merchant.id",
  "event.merchant.category",
  "event.merchant.country",
  "event.entry_mode",
  "event.biller_category",
  "event.source",
  "event.source_country",
  "event.success",
  "event.old_device_id",
  "event.new_device_id",
  "event.method",
  "event.beneficiary.account_id",
  "event.beneficiary.bank",
  "event.beneficiary.name",
  "event.ref_seq",
  "event.verdict",
]);

function getEventField(event, factName) {
  if (!KNOWN_EVENT_FIELDS.has(factName)) return null;
  const parts = factName.slice(6).split(".");
  let cur = event;
  for (const p of parts) {
    if (cur === null || cur === undefined || typeof cur !== "object") {
      return null;
    }
    if (!Object.hasOwn(cur, p)) return null;
    cur = cur[p];
  }
  return cur === undefined ? null : cur;
}

function collectConditionFacts(cond, outSet) {
  if (!cond || typeof cond !== "object") return;
  if (Array.isArray(cond.all)) {
    for (const c of cond.all) collectConditionFacts(c, outSet);
    return;
  }
  if (Array.isArray(cond.any)) {
    for (const c of cond.any) collectConditionFacts(c, outSet);
    return;
  }
  if (cond.not) {
    collectConditionFacts(cond.not, outSet);
    return;
  }
  if (typeof cond.fact === "string" && isKnownFactOrFeature(cond.fact)) {
    outSet.add(cond.fact);
  }
}

export function collectReferencedFacts(compiledRules) {
  const set = new Set();
  for (const r of compiledRules) {
    if (!r.enabled) continue;
    collectConditionFacts(r.when, set);
  }
  return Array.from(set);
}

function isPrimitive(v) {
  return typeof v === "string" || typeof v === "number" || typeof v === "boolean";
}

export function evaluateCondition(cond, event, factsObj) {
  if (!cond || typeof cond !== "object") return false;

  if (Array.isArray(cond.all)) {
    return cond.all.every((c) => evaluateCondition(c, event, factsObj));
  }
  if (Array.isArray(cond.any)) {
    return cond.any.some((c) => evaluateCondition(c, event, factsObj));
  }
  if (Object.hasOwn(cond, "not")) {
    return !evaluateCondition(cond.not, event, factsObj);
  }

  const { fact, op, value } = cond;
  let factVal;
  if (typeof fact === "string" && fact.startsWith("event.")) {
    factVal = getEventField(event, fact);
  } else if (typeof fact === "string" && isKnownFactOrFeature(fact)) {
    factVal = Object.hasOwn(factsObj, fact) ? factsObj[fact] : null;
  } else {
    factVal = null;
  }

  const isMissing = factVal === null || factVal === undefined;
  if (op === "is_missing") {
    return isMissing;
  }

  if (isMissing) return false;

  switch (op) {
    case "eq":
      return isPrimitive(factVal) && typeof factVal === typeof value && factVal === value;
    case "neq":
      return isPrimitive(factVal) && typeof factVal === typeof value && factVal !== value;
    case "gt":
      return typeof factVal === "number" && typeof value === "number" && factVal > value;
    case "gte":
      return typeof factVal === "number" && typeof value === "number" && factVal >= value;
    case "lt":
      return typeof factVal === "number" && typeof value === "number" && factVal < value;
    case "lte":
      return typeof factVal === "number" && typeof value === "number" && factVal <= value;
    case "in":
      if (!Array.isArray(value) || !isPrimitive(factVal)) return false;
      return value.some((el) => typeof el === typeof factVal && el === factVal);
    case "not_in":
      if (!Array.isArray(value) || !isPrimitive(factVal)) return false;
      return !value.some((el) => typeof el === typeof factVal && el === factVal);
    case "contains_any": {
      if (typeof factVal !== "string" || !Array.isArray(value)) return false;
      const hay = factVal.normalize("NFC").toLowerCase();
      for (const el of value) {
        if (typeof el !== "string") continue;
        if (hay.includes(el.normalize("NFC").toLowerCase())) {
          return true;
        }
      }
      return false;
    }
    default:
      return false;
  }
}

const DECISION_RANK = {
  APPROVE: 1,
  HOLD: 2,
  DECLINE: 3,
};

export function evaluateRuleset(rulesetState, event, session) {
  const { defaultOutcome, compiledRules } = rulesetState;
  const refFacts = collectReferencedFacts(compiledRules);
  const facts = {};
  for (const name of refFacts) {
    facts[name] = computeFact(name, event, session);
  }

  // Sort enabled rules by priority asc, tie-break id ascending by code-point
  const sorted = compiledRules
    .filter((r) => r.enabled)
    .slice()
    .sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority;
      if (a.id < b.id) return -1;
      if (a.id > b.id) return 1;
      return 0;
    });

  const matchedRules = [];
  const matchedObjects = [];

  for (const rule of sorted) {
    if (evaluateCondition(rule.when, event, facts)) {
      matchedRules.push(rule.id);
      matchedObjects.push(rule);
      if (rule.stop) break;
    }
  }

  let decision = defaultOutcome.decision;
  const reasons = [];
  let hasFreeze = false;

  if (matchedObjects.length === 0) {
    reasons.push(defaultOutcome.reason || "NONE");
  } else {
    let bestRank = 0;
    for (const r of matchedObjects) {
      const rank = DECISION_RANK[r.then.decision] || 0;
      if (rank > bestRank) {
        bestRank = rank;
        decision = r.then.decision;
      }
      if (r.then.reason && r.then.reason !== "NONE" && !reasons.includes(r.then.reason)) {
        reasons.push(r.then.reason);
      }
    }
    if (reasons.length === 0) {
      reasons.push("NONE");
    }
    if (decision === "DECLINE") {
      hasFreeze = matchedObjects.some(
        (r) => r.then.decision === "DECLINE" && r.then.freeze === true
      );
    }
  }

  return {
    decision,
    reason_codes: reasons,
    matched_rules: matchedRules,
    hasFreeze,
    facts,
  };
}
