import { KNOWN_EVENT_FIELDS } from "./ruleEngine.js";

export class CompilationError extends Error {
  constructor(message) {
    super(message);
    this.name = "CompilationError";
  }
}

const VALID_DECISIONS = new Set(["APPROVE", "HOLD", "DECLINE"]);
const VALID_REASONS = new Set([
  "ACCOUNT_TAKEOVER",
  "MULE_ACTIVITY",
  "SOCIAL_ENGINEERING_SCAM",
  "CARD_TESTING",
  "DORMANT_REACTIVATION",
  "NONE",
]);
const VALID_OPS = new Set([
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "in",
  "not_in",
  "contains_any",
  "is_missing",
]);

const ruleTextCache = new Map();
const inFlightTextPromises = new Map();
let llmAuthFailedForKey = null;

function validateConditionAST(cond, depth = 0) {
  if (depth > 10 || !cond || typeof cond !== "object" || Array.isArray(cond)) {
    return false;
  }
  const keys = Object.keys(cond);
  if (keys.includes("all")) {
    return Array.isArray(cond.all) && cond.all.every((c) => validateConditionAST(c, depth + 1));
  }
  if (keys.includes("any")) {
    return Array.isArray(cond.any) && cond.any.every((c) => validateConditionAST(c, depth + 1));
  }
  if (keys.includes("not")) {
    return validateConditionAST(cond.not, depth + 1);
  }
  if (typeof cond.fact === "string" && VALID_OPS.has(cond.op)) {
    if (cond.op === "in" || cond.op === "not_in" || cond.op === "contains_any") {
      return Array.isArray(cond.value);
    }
    return true;
  }
  return false;
}

function validateCompiledBody(obj) {
  if (!obj || typeof obj !== "object") return false;
  if (!validateConditionAST(obj.when)) return false;
  if (!obj.then || typeof obj.then !== "object") return false;
  if (!VALID_DECISIONS.has(obj.then.decision)) return false;
  if (!VALID_REASONS.has(obj.then.reason)) return false;
  if (typeof obj.stop !== "boolean") return false;
  if (obj.then.freeze !== undefined && typeof obj.then.freeze !== "boolean") return false;
  return true;
}

const SYSTEM_PROMPT = `You compile Night Watch natural-English fraud rules into strict JSON ASTs.
Return ONLY a JSON object (no markdown fences) with exact shape:
{
  "when": <condition>,
  "then": { "decision": "APPROVE"|"HOLD"|"DECLINE", "reason": "ACCOUNT_TAKEOVER"|"MULE_ACTIVITY"|"SOCIAL_ENGINEERING_SCAM"|"CARD_TESTING"|"DORMANT_REACTIVATION"|"NONE", "freeze": boolean },
  "stop": boolean
}

Condition AST forms:
- {"fact": "<keyword>", "op": "eq"|"neq"|"gt"|"gte"|"lt"|"lte"|"in"|"not_in"|"contains_any"|"is_missing", "value": <val>}
  (For "is_missing", set "value": null)
- {"all": [ <condition>, ... ]}
- {"any": [ <condition>, ... ]}
- {"not": <condition>}

Operators:
- "X or more" / "at least X" -> "gte", "X or less" / "no more than X" -> "lte", "more than X" -> "gt", "less than X" -> "lt"
- "is not equal to" / "is something other than" -> "neq"
- "it is not the case that ..." -> {"not": ...}
- "is missing or null" -> "is_missing"
- "is one of" -> "in", "is none of" -> "not_in", "contains any of these, ignoring case" -> "contains_any"
- Strict JSON types: booleans true/false, numbers unquoted unless text explicitly says "the string \\"7000\\"", or "the number 1".

VALID KEYWORDS:
Event types (for event.type): LOGIN, DEVICE_CHANGE, SIM_SWAP, PASSWORD_RESET, BENEFICIARY_ADD, TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY, SALARY_CREDIT, REMITTANCE_IN, ANALYST_VERDICT.
Event fields: ${Array.from(KNOWN_EVENT_FIELDS).join(", ")}.
Built-in facts: account.balance, txn.hour, txn.geo_is_home, txn.amount_pct_of_monthly_avg, counterparty.is_new, counterparty.first_seen_days, counterparty.confirmed_fraud, counterparty.mins_since_beneficiary_add.
Features:
- f.agents_90m (distinct agent_id in MFS_CASHOUT same account 90m incl current)
- f.bills_20m (count BILL_PAY same account 20m)
- f.card_30m, f.card_cnt_5m, f.card_count_10m, f.card_txn_15m (count CARD_TXN same card)
- f.card_max_120m (max amount CARD_TXN same card 120m incl current)
- f.card_max_30m (max amount CARD_TXN same card 30m)
- f.cash_count_60m (count MFS_CASHOUT same customer 60m)
- f.cash_max_45m (max amount MFS_CASHOUT same account 45m)
- f.cashouts_10m (count MFS_CASHOUT same account 10m)
- f.cp_senders_30m (distinct account_id in TRANSFER same payee 30m incl current)
- f.cust_amt_60m (sum amount in TRANSFER/LOGIN same customer 60m)
- f.dev_big_60m (count TRANSFER/MFS_CASHOUT same device with amount>=10000 in 60m)
- f.dev_fail_30m (count failed LOGIN same device 30m)
- f.dev_people_60m (distinct customer.id in LOGIN/TRANSFER same device 60m)
- f.devices_60m (distinct device_id in LOGIN same customer 60m)
- f.failed_25m (count failed LOGIN same customer 25m)
- f.failed_logins_20m, f.failed_logins_30m, f.failed_logins_45m, f.failed_logins_60m
- f.last_memo (latest TRANSFER memo same account), f.last_out_memo (latest TRANSFER/MFS_CASHOUT memo same account), f.last_reset_method (latest PASSWORD_RESET method same customer)
- f.mins_since_device_change, f.mins_since_fail, f.mins_since_login, f.mins_since_out, f.mins_since_reset, f.mins_since_sim_swap
- f.new_device (latest DEVICE_CHANGE new_device_id same customer)
- f.out_cnt_60m, f.out_count_10m, f.out_count_15m, f.out_count_20m, f.out_count_25m, f.out_count_30m (count outgoing TRANSFER/MFS_CASHOUT/CARD_TXN/BILL_PAY same account)
- f.out_new_sum_90m (sum TRANSFER amount to null first_seen same account 90m)
- f.out_sum_30m_inc (sum outgoing same account 30m incl current)
- f.out_sum_15m, f.out_sum_30m, f.out_sum_60m, f.out_sum_90m (sum outgoing same account)
- f.payers_60m (distinct account_id TRANSFER same payee 60m), f.senders_15m (incl current), f.senders_to_cp_60m (incl current)
- f.small_card_10m (count CARD_TXN same card amount<=100 in 10m)
- f.tr_max_60m (max TRANSFER amount same account 60m)
If a phrase mentions a fact/feature NOT in the list above, or a time window not listed above (e.g. 15m failed logins or 45m outgoing payments), use {"fact": "unknown.unmapped", "op": ..., "value": ...}.
Empty lists/groups: "all of an empty list of conditions" -> {"all":[]}; "any of an empty list of conditions" -> {"any":[]}; "is one of an empty list of values" -> op:"in", value:[]; "is none of an empty list of values" -> op:"not_in", value:[]; "contains any of an empty list" -> op:"contains_any", value:[].
If the input text has no recognizable decision (approve/hold/decline) or is unparseable gibberish, return {"error":"UNPARSEABLE"}.

Enums:
- rail: NPSB, BEFTN, RTGS, INTERNAL
- customer.segment: STUDENT, SALARIED, BUSINESS, ELDERLY, EXPAT_FAMILY, GENERAL
- customer.age_band: 18-25, 26-35, 36-45, 46-59, 60+
- entry_mode: ONLINE, POS
- verdict: FRAUD, LEGIT

Example input: "If the customer's SIM was swapped 60 minutes ago or less, and it's a transfer to a payee they have never paid before, and on top of both of those either the amount is 50000 Taka or more or the account has already sent 1 or more outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 10 minutes before this one, then decline it as an account takeover, freeze the account, and don't check any further rules."
Example output: {"when":{"all":[{"fact":"f.mins_since_sim_swap","op":"lte","value":60},{"fact":"counterparty.is_new","op":"eq","value":true},{"any":[{"fact":"event.amount","op":"gte","value":50000},{"fact":"f.out_count_10m","op":"gte","value":1}]}]},"then":{"decision":"DECLINE","reason":"ACCOUNT_TAKEOVER","freeze":true},"stop":true}`;

function isLLMConfigured() {
  const apiKey = process.env.LLM_API_KEY;
  const baseUrl = process.env.LLM_BASE_URL;
  if (!apiKey || !baseUrl) return false;
  if (llmAuthFailedForKey === apiKey) return false;
  return true;
}

function resolveModel(baseUrl) {
  const configured = (process.env.LLM_MODEL || "").trim();
  const isGoogle = baseUrl.includes("generativelanguage.googleapis.com");
  if (isGoogle && (!configured || configured === "gemini-2.5-flash")) {
    return "gemini-3.5-flash";
  }
  return configured || "gpt-4o-mini";
}

function checkAuthFailure(status, bodyText, apiKey) {
  if (
    status === 401 ||
    status === 403 ||
    (status === 400 &&
      /Invalid Auth key|API_KEY_INVALID|invalid_token|ACCESS_TOKEN_TYPE_UNSUPPORTED/i.test(bodyText))
  ) {
    if (llmAuthFailedForKey !== apiKey) {
      llmAuthFailedForKey = apiKey;
      console.warn(
        `[compiler] LLM auth disabled after HTTP ${status}; using deterministic §1.7 compiler.`
      );
    }
    return true;
  }
  return false;
}

async function callChatCompletion(
  url,
  apiKey,
  model,
  systemPrompt,
  userContent,
  { useResponseFormat = true, useReasoningNone = true, timeoutMs = 4800 } = {}
) {
  const payload = {
    model,
    temperature: 0,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userContent },
    ],
  };
  if (
    useReasoningNone &&
    (url.includes("generativelanguage.googleapis.com") || /gemini-[34]/i.test(model))
  ) {
    payload.reasoning_effort = "none";
  }
  if (useResponseFormat) {
    payload.response_format = { type: "json_object" };
  }
  return fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(Math.max(400, timeoutMs)),
  });
}

async function callWithResilience(baseUrl, apiKey, model, systemPrompt, userContent, budgetMs = 5000) {
  const url = `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const deadline = Date.now() + budgetMs;
  let resp = await callChatCompletion(url, apiKey, model, systemPrompt, userContent, {
    timeoutMs: deadline - Date.now(),
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    if (checkAuthFailure(resp.status, errText, apiKey)) return null;

    const remaining = deadline - Date.now();
    if (remaining < 700) {
      throw new Error(`LLM HTTP ${resp.status}`);
    }

    if (resp.status === 404 && baseUrl.includes("generativelanguage.googleapis.com") && model !== "gemini-3.5-flash") {
      resp = await callChatCompletion(url, apiKey, "gemini-3.5-flash", systemPrompt, userContent, {
        timeoutMs: remaining,
      });
    } else if (resp.status === 400) {
      resp = await callChatCompletion(url, apiKey, model, systemPrompt, userContent, {
        useResponseFormat: false,
        useReasoningNone: false,
        timeoutMs: remaining,
      });
    } else if (resp.status === 429) {
      await new Promise((r) => setTimeout(r, 350));
      resp = await callChatCompletion(url, apiKey, model, systemPrompt, userContent, {
        timeoutMs: deadline - Date.now(),
      });
    }

    if (!resp.ok) {
      const errText2 = await resp.text().catch(() => "");
      checkAuthFailure(resp.status, errText2, apiKey);
      throw new Error(`LLM HTTP ${resp.status}`);
    }
  }
  return resp;
}

async function compileWithLLM(text) {
  if (!isLLMConfigured()) return null;
  const apiKey = process.env.LLM_API_KEY;
  const baseUrl = process.env.LLM_BASE_URL;
  const model = resolveModel(baseUrl);

  const resp = await callWithResilience(baseUrl, apiKey, model, SYSTEM_PROMPT, text);
  if (!resp) return null;

  const data = await resp.json();
  let raw = data?.choices?.[0]?.message?.content;
  if (typeof raw !== "string") throw new Error("Empty LLM content");
  raw = raw.trim().replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
  const parsed = JSON.parse(raw);
  if (parsed.then && parsed.then.freeze === undefined) {
    parsed.then.freeze = false;
  }
  if (!validateCompiledBody(parsed)) {
    throw new Error("Invalid LLM AST");
  }
  return parsed;
}

async function compileBatchWithLLM(uncachedRules) {
  if (!isLLMConfigured() || uncachedRules.length <= 1) return new Map();
  const apiKey = process.env.LLM_API_KEY;
  const baseUrl = process.env.LLM_BASE_URL;
  const model = resolveModel(baseUrl);

  const batchPrompt = `${SYSTEM_PROMPT}

BATCH MODE: You will receive a JSON array of {"id", "text"} rules.
Return ONLY a JSON object: {"rules": { "<id>": { "when": ..., "then": ..., "stop": ... }, ... }}`;

  const inputPayload = JSON.stringify(
    uncachedRules.map((r) => ({ id: r.id, text: r.text }))
  );

  let resp;
  try {
    resp = await callWithResilience(baseUrl, apiKey, model, batchPrompt, inputPayload);
  } catch {
    return new Map();
  }
  if (!resp) return new Map();

  const data = await resp.json();
  let raw = data?.choices?.[0]?.message?.content;
  if (typeof raw !== "string") return new Map();
  raw = raw.trim().replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
  const parsed = JSON.parse(raw);
  const outMap = new Map();
  const rulesObj = parsed?.rules;
  if (rulesObj && typeof rulesObj === "object") {
    for (const r of uncachedRules) {
      const item = rulesObj[r.id];
      if (item && typeof item === "object") {
        if (item.then && item.then.freeze === undefined) {
          item.then.freeze = false;
        }
        if (validateCompiledBody(item)) {
          outMap.set(r.text, item);
          ruleTextCache.set(r.text, item);
        }
      }
    }
  }
  return outMap;
}

// ---------- Deterministic §1.7 Fallback Parser ----------

function extractOutcome(text) {
  const lower = text.toLowerCase();
  let decision = null;
  if (/\bdecline\s+it\b|\bdecline\b/.test(lower)) decision = "DECLINE";
  else if (/\bhold\s+it\b|\bhold\b/.test(lower)) decision = "HOLD";
  else if (/\bapprove\s+it\b|\bapprove\b/.test(lower)) decision = "APPROVE";

  let reason = "NONE";
  if (/account takeover/.test(lower)) reason = "ACCOUNT_TAKEOVER";
  else if (/mule activity/.test(lower)) reason = "MULE_ACTIVITY";
  else if (/social engineering scam/.test(lower)) reason = "SOCIAL_ENGINEERING_SCAM";
  else if (/card testing/.test(lower)) reason = "CARD_TESTING";
  else if (/dormant reactivation/.test(lower)) reason = "DORMANT_REACTIVATION";
  else if (/no fraud reason/.test(lower)) reason = "NONE";

  const freeze = decision === "DECLINE" && /freeze the account/.test(lower);
  let stop = false;
  if (/don't check any further rules|do not check any further rules/.test(lower)) {
    stop = true;
  } else if (/keep checking the rest/.test(lower)) {
    stop = false;
  }

  if (!decision) return null;
  return {
    then: { decision, reason, freeze },
    stop,
  };
}

function extractConditionText(text) {
  let s = text.trim();
  s = s.replace(
    /\.\s*(Once that matches,\s*)?(don't check any further rules|do not check any further rules|and don't check any further rules|and keep checking the rest|keep checking the rest)\.?$/i,
    ""
  );

  if (/^if\s+/i.test(s)) {
    const idx = s.search(/,?\s*(?:then\s+)?(?:approve|hold|decline)\s+it\b/i);
    if (idx !== -1) {
      return s.slice(3, idx).trim();
    }
  }
  const m = s.match(
    /^(?:approve|hold|decline)\b.*?\bwhen\s+(?:(?:two|three|four|five)\s+things(?:\s+come\s+together)?:\s*|all of these:\s*|any (?:one )?of these:\s*)?(.+)$/i
  );
  if (m) {
    return m[1].trim().replace(/\.$/, "");
  }
  return s;
}

function parseQuotedStrings(str) {
  const res = [];
  const re = /"([^"]*)"/g;
  let m;
  while ((m = re.exec(str)) !== null) {
    res.push(m[1]);
  }
  return res;
}

function mapPhraseToFact(phrase) {
  const p = phrase.toLowerCase();
  const winMatch = p.match(/\b(?:in|over)\s+the\s+(\d+)\s+minutes?\b|\b(\d+)\s+minutes?\s+before\b/);
  const explicitWindow = winMatch ? Number(winMatch[1] || winMatch[2]) : null;

  // "minutes since ..." (never match if phrase explicitly specifies an "in the N minutes before" count/sum window)
  if (/sim.*swap|latest sim swap/.test(p) && /minute/.test(p) && explicitWindow === null) {
    return "f.mins_since_sim_swap";
  }
  if (/device change/.test(p) && /minute/.test(p) && explicitWindow === null) {
    return "f.mins_since_device_change";
  }
  if (/password reset/.test(p) && /minute/.test(p) && explicitWindow === null) {
    return "f.mins_since_reset";
  }
  if (/latest.*new device|new device.*latest/.test(p)) return "f.new_device";
  if (/latest.*reset method|latest.*method.*password reset/.test(p)) return "f.last_reset_method";
  if (/added.*beneficiary/.test(p)) return "counterparty.mins_since_beneficiary_add";

  // Failed logins (strict window check)
  if (/failed to log in|failed login/.test(p)) {
    if (explicitWindow !== null) {
      if (/device/.test(p)) {
        return explicitWindow === 30 ? "f.dev_fail_30m" : "unknown.unmapped";
      }
      if (explicitWindow === 25) return "f.failed_25m";
      if ([20, 30, 45, 60].includes(explicitWindow)) {
        return `f.failed_logins_${explicitWindow}m`;
      }
      return "unknown.unmapped";
    }
    if (/since|latest|last/.test(p) && /minute/.test(p)) return "f.mins_since_fail";
    return "unknown.unmapped";
  }

  // Logins / devices / people
  if (/log\s*in|logged in/.test(p)) {
    if (/different.*device|distinct.*device/.test(p)) {
      return explicitWindow === 60 ? "f.devices_60m" : "unknown.unmapped";
    }
    if (/different.*customer|distinct.*customer|people/.test(p)) {
      return explicitWindow === 60 ? "f.dev_people_60m" : "unknown.unmapped";
    }
    if (explicitWindow !== null) return "unknown.unmapped";
    if (/minute/.test(p) && /since|latest|last|succeeded|successful/.test(p)) {
      return "f.mins_since_login";
    }
  }

  // Customer amount over transfers or logins
  if (/sum.*(?:transfers or logins|logins or transfers)|customer.*sum.*amount/.test(p)) {
    return explicitWindow === 60 ? "f.cust_amt_60m" : "unknown.unmapped";
  }

  // Device big transfers/cashouts & device people
  if (/different.*customer|distinct.*customer|people/.test(p) && /device/.test(p)) {
    return explicitWindow === 60 ? "f.dev_people_60m" : "unknown.unmapped";
  }
  if (/10000/.test(p) && /device/.test(p)) {
    return explicitWindow === 60 ? "f.dev_big_60m" : "unknown.unmapped";
  }

  // Built-in counterparty facts
  if (/never paid before|payee is new/.test(p)) return "counterparty.is_new";
  if (/confirmed.*fraud|fraudster/.test(p)) return "counterparty.confirmed_fraud";
  if (/first paid this payee|days ago.*first paid/.test(p)) return "counterparty.first_seen_days";

  // Payee senders/payers (strict windows 15, 30, 60)
  if (/(?:same payee|to this payee|same counterparty)/.test(p) && /different.*(?:account|sender|payer)|payers/.test(p)) {
    if (explicitWindow === 15) return "f.senders_15m";
    if (explicitWindow === 30) return "f.cp_senders_30m";
    if (explicitWindow === 60) {
      return /including|also counts/.test(p) ? "f.senders_to_cp_60m" : "f.payers_60m";
    }
    return "unknown.unmapped";
  }

  // Sum of outgoing transfers to new payee (90m)
  if (/(?:sum|total).*new payee|first_seen is (?:missing or )?null/.test(p) && /transfer/.test(p)) {
    return explicitWindow === 90 ? "f.out_new_sum_90m" : "unknown.unmapped";
  }

  // Largest transfer (60m)
  if (/(?:largest|max).*transfer/.test(p)) {
    return explicitWindow === 60 ? "f.tr_max_60m" : "unknown.unmapped";
  }

  // Outgoing payments (strict windows)
  if (/outgoing payment|outgoing_4_placeholder/.test(p)) {
    if (/sum|total/.test(p)) {
      if (explicitWindow === 30 && /including|also counts/.test(p)) return "f.out_sum_30m_inc";
      if ([15, 30, 60, 90].includes(explicitWindow)) return `f.out_sum_${explicitWindow}m`;
      return "unknown.unmapped";
    }
    if (explicitWindow !== null) {
      if (explicitWindow === 60) return "f.out_cnt_60m";
      if ([10, 15, 20, 25, 30].includes(explicitWindow)) return `f.out_count_${explicitWindow}m`;
      return "unknown.unmapped";
    }
    if (/minute/.test(p)) return "f.mins_since_out";
    return "unknown.unmapped";
  }

  // Card payments (strict windows)
  if (/card payment/.test(p) && !/event type|type is/.test(p)) {
    if (/at most 100|small/.test(p)) {
      return explicitWindow === 10 ? "f.small_card_10m" : "unknown.unmapped";
    }
    if (/largest|max/.test(p)) {
      if (explicitWindow === 120) return "f.card_max_120m";
      if (explicitWindow === 30) return "f.card_max_30m";
      return "unknown.unmapped";
    }
    if (explicitWindow === 5) return "f.card_cnt_5m";
    if (explicitWindow === 10) return "f.card_count_10m";
    if (explicitWindow === 15) return "f.card_txn_15m";
    if (explicitWindow === 30) return "f.card_30m";
    if (explicitWindow !== null) return "unknown.unmapped";
  }

  // Cash-outs (strict windows)
  if (/cash-?out|mfs/.test(p) && !/event type|type is/.test(p)) {
    if (/different.*agent|distinct.*agent/.test(p)) {
      return explicitWindow === 90 ? "f.agents_90m" : "unknown.unmapped";
    }
    if (/largest|max/.test(p)) {
      return explicitWindow === 45 ? "f.cash_max_45m" : "unknown.unmapped";
    }
    if (explicitWindow === 60) return "f.cash_count_60m";
    if (explicitWindow === 10) return "f.cashouts_10m";
    if (explicitWindow !== null) return "unknown.unmapped";
  }

  // Bill payments (strict window 20m)
  if (/bill payment/.test(p) && explicitWindow !== null) {
    return explicitWindow === 20 ? "f.bills_20m" : "unknown.unmapped";
  }

  // Built-in facts
  if (/available balance|could still spend/.test(p)) return "account.balance";
  if (/dhaka.*hour|hour.*dhaka/.test(p)) return "txn.hour";
  if (/home.*geo|usual city/.test(p) && !/customer's usual city/.test(p)) return "txn.geo_is_home";
  if (/monthly|average/.test(p)) {
    if (/percent|pct|100/.test(p)) return "txn.amount_pct_of_monthly_avg";
    return "event.customer.avg_monthly_out";
  }

  // Memos & reset methods
  if (/\bmemo\b/.test(p)) {
    if (/latest|last/.test(p)) return /outgoing/.test(p) ? "f.last_out_memo" : "f.last_memo";
    return "event.memo";
  }
  if (/reset method|password.*method|\bmethod\b/.test(p)) {
    if (/latest|last/.test(p)) return "f.last_reset_method";
    return "event.method";
  }

  // All 35 event.* fields
  if (/event type|\btype\b/.test(p) || /it(?:'s| is) a(?:n)? (?:transfer|login|card payment|bill payment|mfs cash-out|sim swap|device change|password reset|beneficiary add|salary credit|incoming remittance|analyst verdict)/.test(p)) {
    return "event.type";
  }
  if (/\bamount\b/.test(p)) return "event.amount";
  if (/customer's account|source account|\baccount_id\b/.test(p)) return "event.account_id";
  if (/customer's id|\bcustomer\.id\b/.test(p)) return "event.customer.id";
  if (/\bsegment\b|elderly|student|salaried|business|expat/.test(p)) return "event.customer.segment";
  if (/age band|aged/.test(p)) return "event.customer.age_band";
  if (/account age|days since.*opened/.test(p)) return "event.customer.account_age_days";
  if (/last active/.test(p)) return "event.customer.last_active_days";
  if (/usual city|home_geo|home city/.test(p)) return "event.customer.home_geo";
  if (/where this event|event\.geo|location|\bcity\b|\bdistrict\b/.test(p)) return "event.geo";
  if (/old device/.test(p)) return "event.old_device_id";
  if (/new device/.test(p)) return "event.new_device_id";
  if (/\bdevice\b/.test(p)) return "event.device_id";
  if (/\brail\b|sent by|npsb|beftn|rtgs|internal/.test(p)) return "event.rail";
  if (/payee's account|counterparty.*account/.test(p)) return "event.counterparty.account_id";
  if (/payee's bank|counterparty.*bank/.test(p)) return "event.counterparty.bank";
  if (/payee's name|counterparty.*name/.test(p)) return "event.counterparty.name";
  if (/first_seen|date.*first paid/.test(p)) return "event.counterparty.first_seen";
  if (/mfs agent|\bagent\b/.test(p)) return "event.agent_id";
  if (/card used|\bcard_id\b/.test(p)) return "event.card_id";
  if (/merchant.*country/.test(p)) return "event.merchant.country";
  if (/merchant.*category/.test(p)) return "event.merchant.category";
  if (/\bmerchant\b/.test(p)) return "event.merchant.id";
  if (/entry mode|online|point of sale|\bpos\b/.test(p)) return "event.entry_mode";
  if (/biller/.test(p)) return "event.biller_category";
  if (/source country/.test(p)) return "event.source_country";
  if (/who paid the salary|salary source/.test(p)) return "event.source";
  if (/login worked|login succeeded|\bsuccess\b/.test(p)) return "event.success";
  if (/beneficiary.*account/.test(p)) return "event.beneficiary.account_id";
  if (/beneficiary.*bank/.test(p)) return "event.beneficiary.bank";
  if (/beneficiary.*name/.test(p)) return "event.beneficiary.name";
  if (/ref_seq|earlier event/.test(p)) return "event.ref_seq";
  if (/\bverdict\b/.test(p)) return "event.verdict";

  return null;
}

function parseLeaf(clause) {
  const c = clause.trim();
  const lower = c.toLowerCase();

  // Empty list of conditions (§1.7)
  if (/all of an empty list of conditions/.test(lower)) return { all: [] };
  if (/any (?:one )?of an empty list of conditions/.test(lower)) return { any: [] };

  if (/it's a transfer to a payee|it is a transfer to a payee/.test(lower) && /never paid before/.test(lower)) {
    return { fact: "counterparty.is_new", op: "eq", value: true };
  }
  if (/whether the payee is new equals the number 1/.test(lower)) {
    return { fact: "counterparty.is_new", op: "eq", value: 1 };
  }
  if (/confirmed fraudster/.test(lower)) {
    return { fact: "counterparty.confirmed_fraud", op: "eq", value: !/false/.test(lower) };
  }

  const fact = mapPhraseToFact(c) || "unknown.unmapped";

  if (/is missing or null/.test(lower)) {
    return { fact, op: "is_missing", value: null };
  }

  if (fact === "unknown.unmapped") {
    const hasComparison = /or more|at least|or less|no more than|more than|less than|equals|is one of|is none of|contains any of|not equal|something other than|is empty|empty list/i.test(lower);
    if (!hasComparison) return null;
  }

  // Empty list of values (§1.7)
  if (/empty list of values|empty list/.test(lower)) {
    if (/contains any of/.test(lower)) return { fact, op: "contains_any", value: [] };
    if (/is none of/.test(lower)) return { fact, op: "not_in", value: [] };
    if (/is one of/.test(lower)) return { fact, op: "in", value: [] };
  }

  // Explicit typed literal overrides (§1.4 / §1.7): "the string \"7000\"", "the number 1"
  const strOverride = c.match(/the string "([^"]*)"/i);
  if (strOverride) {
    const op = /not equal|something other than/.test(lower) ? "neq" : "eq";
    return { fact, op, value: strOverride[1] };
  }
  const numOverride = c.match(/the number (-?\d+)/i);
  if (numOverride) {
    const numVal = Number(numOverride[1]);
    const op = /not equal|something other than/.test(lower) ? "neq" : "eq";
    return { fact, op, value: numVal };
  }

  if (fact === "counterparty.is_new" || fact === "counterparty.confirmed_fraud" || fact === "txn.geo_is_home" || fact === "event.success") {
    if (/false/.test(lower)) return { fact, op: "eq", value: false };
    return { fact, op: "eq", value: true };
  }

  const quoted = parseQuotedStrings(c);
  if (quoted.length > 0) {
    if (/contains any of these/.test(lower)) return { fact, op: "contains_any", value: quoted };
    if (/is none of/.test(lower)) return { fact, op: "not_in", value: quoted };
    if (/is one of/.test(lower)) return { fact, op: "in", value: quoted };
    if (/is not equal to|something other than/.test(lower)) return { fact, op: "neq", value: quoted[0] };
    return { fact, op: "eq", value: quoted[0] };
  }

  // Enum shortcuts
  if (fact === "event.rail") {
    for (const r of ["NPSB", "BEFTN", "RTGS", "INTERNAL"]) {
      if (new RegExp(`\\b${r}\\b`, "i").test(c)) {
        return { fact, op: /not equal|something other than/.test(lower) ? "neq" : "eq", value: r };
      }
    }
  }
  if (fact === "event.entry_mode") {
    if (/\bonline\b/i.test(c)) return { fact, op: "eq", value: "ONLINE" };
    if (/\bpos\b|point of sale/i.test(c)) return { fact, op: "eq", value: "POS" };
  }
  if (fact === "event.customer.segment") {
    const segMap = [
      [/elderly/, "ELDERLY"],
      [/student/, "STUDENT"],
      [/salaried/, "SALARIED"],
      [/business/, "BUSINESS"],
      [/expat/, "EXPAT_FAMILY"],
      [/general/, "GENERAL"],
    ];
    for (const [rx, val] of segMap) {
      if (rx.test(lower)) {
        return { fact, op: /not equal|something other than/.test(lower) ? "neq" : "eq", value: val };
      }
    }
  }
  if (fact === "event.customer.age_band") {
    if (/60\+|aged 60 or more/.test(lower)) return { fact, op: "eq", value: "60+" };
    for (const band of ["18-25", "26-35", "36-45", "46-59"]) {
      if (c.includes(band)) return { fact, op: "eq", value: band };
    }
  }
  if (fact === "event.type") {
    const typeMap = [
      [/card payment|card_txn/, "CARD_TXN"],
      [/bill payment|bill_pay/, "BILL_PAY"],
      [/mfs cash-out|mfs_cashout/, "MFS_CASHOUT"],
      [/sim swap|sim_swap/, "SIM_SWAP"],
      [/device change|device_change/, "DEVICE_CHANGE"],
      [/password reset|password_reset/, "PASSWORD_RESET"],
      [/beneficiary add|beneficiary_add/, "BENEFICIARY_ADD"],
      [/salary credit|salary_credit/, "SALARY_CREDIT"],
      [/incoming remittance|remittance_in/, "REMITTANCE_IN"],
      [/analyst verdict|analyst_verdict/, "ANALYST_VERDICT"],
      [/login/, "LOGIN"],
      [/transfer/, "TRANSFER"],
    ];
    for (const [rx, val] of typeMap) {
      if (rx.test(lower)) return { fact, op: "eq", value: val };
    }
  }

  const strippedWindow = c.replace(/\b(?:in|over)\s+the\s+\d+\s+minutes?\b/gi, "");
  const numMatch = strippedWindow.match(/(?:^|\s)(-?\d+)(?:\s*(?:taka|minutes?|days?|times?))?(?:\s|$|\.|,)/i);
  const num = numMatch ? Number(numMatch[1]) : null;

  if (/ago or less/.test(lower) && num !== null) {
    return { fact, op: "lte", value: num };
  }
  if (/ago or more/.test(lower) && num !== null) {
    return { fact, op: "gte", value: num };
  }
  if (num !== null) {
    if (/or more|at least/.test(lower)) return { fact, op: "gte", value: num };
    if (/or less|no more than/.test(lower)) return { fact, op: "lte", value: num };
    if (/more than/.test(lower)) return { fact, op: "gt", value: num };
    if (/less than/.test(lower)) return { fact, op: "lt", value: num };
    if (/not equal|something other than/.test(lower)) return { fact, op: "neq", value: num };
    if (/equals|is/.test(lower)) return { fact, op: "eq", value: num };
  }

  return null;
}

function normalizeConditionText(condStr) {
  return condStr
    .trim()
    .replace(/\((?:a\s+)?transfers?,\s*MFS cash-outs?,\s*card payments?\s+or\s+bill payments?\)/gi, "outgoing_4_placeholder")
    .replace(/,\s*ignoring case:/gi, "__COMMA__ ignoring case:")
    .replace(/,\s*(which is never true|which is always true)/gi, "__COMMA__ $1")
    .replace(/,\s*(including this one|including the current event|both ends (?:of the window )?included)\s*,/gi, "__COMMA__ $1__COMMA__")
    .replace(/,\s*(including this one|including the current event|both ends (?:of the window )?included)\b/gi, "__COMMA__ $1")
    .replace(/"\s*,\s*"/g, "\"__LIST_COMMA__\"")
    .replace(/\b(or)\s+(more|less|null)\b/gi, "__$1_$2__");
}

function restoreConditionText(str) {
  return str
    .replace(/__COMMA__/g, ",")
    .replace(/__LIST_COMMA__/g, ", ")
    .replace(/__(or)_(more|less|null)__/gi, "$1 $2");
}

function parseConditionFallback(condStr, normalized = false) {
  let s = normalized ? condStr.trim() : normalizeConditionText(condStr);
  if (/^it is not the case that\s+/i.test(s)) {
    const inner = parseConditionFallback(s.replace(/^it is not the case that\s+/i, ""), true);
    return inner ? { not: inner } : null;
  }

  // Spoken list prefixes: "all of these: ...", "any one of these: ...", "three things: ..."
  const allPrefix = s.match(/^(?:all of these|both of these|(?:two|three|four|five)\s+things(?:\s+come\s+together)?)\s*:\s*(.+)$/i);
  if (allPrefix) {
    const inner = parseConditionFallback(allPrefix[1], true);
    if (!inner) return null;
    return inner.all ? inner : { all: [inner] };
  }
  const anyPrefix = s.match(/^(?:any(?:\s+one)?\s+of these)\s*:\s*(.+)$/i);
  if (anyPrefix) {
    const body = anyPrefix[1];
    const parts = body.split(/,\s+or\s+|,\s+(?=[a-z])/i);
    if (parts.length > 1) {
      const nodes = parts.map((p) => parseConditionFallback(p.replace(/^or\s+/i, ""), true));
      if (nodes.some((n) => !n)) return null;
      return { any: nodes };
    }
    const inner = parseConditionFallback(body, true);
    if (!inner) return null;
    return inner.any ? inner : { any: [inner] };
  }

  const onTopIdx = s.search(/,?\s*and on top of (?:both|all) of those\s+/i);
  if (onTopIdx !== -1) {
    const left = s.slice(0, onTopIdx);
    const right = s.slice(onTopIdx).replace(/^,?\s*and on top of (?:both|all) of those\s+/i, "");
    const leftNode = parseConditionFallback(left, true);
    const rightNode = parseConditionFallback(right, true);
    if (!leftNode || !rightNode) return null;
    const items = leftNode.all ? [...leftNode.all, rightNode] : [leftNode, rightNode];
    return { all: items };
  }

  if (/^either\s+/i.test(s)) {
    const body = s.slice(7);
    const parts = body.split(/\s+or\s+/i);
    if (parts.length >= 2) {
      const nodes = parts.map((p) => parseConditionFallback(p, true));
      if (nodes.some((n) => !n)) return null;
      return { any: nodes };
    }
  }

  const commaParts = s.split(/,\s+and\s+|,\s+(?=[a-z])/i);
  if (commaParts.length > 1) {
    const nodes = commaParts.map((p) =>
      parseConditionFallback(p.replace(/^and\s+/i, ""), true)
    );
    if (nodes.some((n) => !n)) return null;
    return { all: nodes };
  }

  if (/^both\s+/i.test(s)) {
    s = s.slice(5);
  }
  const andParts = s.split(
    /\s+and\s+(?=(?:the|this|their|it's|it is|either|both|whether|if|event|account|amount|a ))/i
  );
  if (andParts.length > 1) {
    const nodes = andParts.map((p) => parseConditionFallback(p, true));
    if (nodes.some((n) => !n)) return null;
    return { all: nodes };
  }

  const orParts = s.split(
    /\s+or\s+(?=(?:the|this|their|it's|it is|either|both|whether|if|event|account|amount|a ))/i
  );
  if (orParts.length > 1) {
    const nodes = orParts.map((p) => parseConditionFallback(p, true));
    if (nodes.some((n) => !n)) return null;
    return { any: nodes };
  }

  return parseLeaf(restoreConditionText(s));
}

function compileFallback(text) {
  const outcome = extractOutcome(text);
  if (!outcome) return null;
  const condStr = extractConditionText(text);
  const when = parseConditionFallback(condStr);
  if (!when) return null;
  const ast = { when, then: outcome.then, stop: outcome.stop };
  return validateCompiledBody(ast) ? ast : null;
}

async function compileSingleRule(rule, batchMap, skipLLM = false) {
  if (!rule.enabled) {
    return {
      id: rule.id,
      priority: rule.priority,
      enabled: false,
      when: { all: [] },
      then: { decision: "APPROVE", reason: "NONE", freeze: false },
      stop: false,
    };
  }

  let compiled = ruleTextCache.get(rule.text) || batchMap?.get(rule.text) || null;

  if (!compiled) {
    let promise = inFlightTextPromises.get(rule.text);
    if (!promise) {
      promise = (async () => {
        let res = null;
        if (!skipLLM && isLLMConfigured()) {
          try {
            res = await compileWithLLM(rule.text);
          } catch {
            res = null;
          }
        }
        if (!res) {
          res = compileFallback(rule.text);
        }
        if (res) {
          ruleTextCache.set(rule.text, res);
        }
        return res;
      })().finally(() => {
        inFlightTextPromises.delete(rule.text);
      });
      inFlightTextPromises.set(rule.text, promise);
    }
    compiled = await promise;
  }

  if (!compiled) {
    throw new CompilationError(`Failed to compile rule ${rule.id}`);
  }

  return {
    id: rule.id,
    priority: rule.priority,
    enabled: true,
    ...compiled,
  };
}

export async function compileRuleset(ruleset) {
  const uncachedMap = new Map();
  for (const r of ruleset.rules) {
    if (
      r.enabled &&
      !ruleTextCache.has(r.text) &&
      !inFlightTextPromises.has(r.text) &&
      !uncachedMap.has(r.text)
    ) {
      uncachedMap.set(r.text, r);
    }
  }
  const uncachedEnabled = Array.from(uncachedMap.values());

  let batchMap = null;
  let batchFailed = false;
  if (uncachedEnabled.length > 1 && isLLMConfigured()) {
    try {
      batchMap = await compileBatchWithLLM(uncachedEnabled);
      if (batchMap.size === 0) batchFailed = true;
    } catch {
      batchMap = null;
      batchFailed = true;
    }
  }

  const compiledRules = await Promise.all(
    ruleset.rules.map((r) => compileSingleRule(r, batchMap, batchFailed))
  );

  return {
    version: ruleset.version,
    defaultOutcome: {
      decision: ruleset.default.decision,
      reason: ruleset.default.reason || "NONE",
    },
    compiledRules,
  };
}
