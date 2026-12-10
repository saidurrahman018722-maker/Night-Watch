import {
  MONEY_IN_TYPES,
  MONEY_OUT_TYPES,
  canonicalize,
  validateEvent,
} from "./validator.js";
import { CompilationError, compileRuleset } from "./compiler.js";
import { evaluateRuleset } from "./ruleEngine.js";

const PLAIN_ACK = {
  decision: "ACK",
  reason_codes: ["NONE"],
  matched_rules: [],
  actions: [],
};

const sessions = new Map();

function createSessionSkeleton(event) {
  const accounts = new Map();
  for (const acc of event.config.accounts) {
    accounts.set(acc.account_id, {
      account_id: acc.account_id,
      customer_id: acc.customer_id,
      balance: acc.balance,
      frozen: false,
    });
  }

  return {
    session_id: event.session_id,
    gapTimeoutMs: event.config.gap_timeout_ms ?? 1500,
    holdCapacityPerHour: event.config.hold_capacity_per_hour ?? 0,
    accounts,
    ruleset: {
      version: event.config.rules.version,
      defaultOutcome: {
        decision: event.config.rules.default.decision,
        reason: event.config.rules.default.reason || "NONE",
      },
      compiledRules: [],
    },
    history: [],
    eventsBySeq: new Map(),
    holds: new Map(),
    holdCountByHour: new Map(),
    confirmedFraudPayees: new Set(),

    nextSeq: 1,
    processed: new Map(),
    skipped: new Set(),
    pending: new Map(),
    inFlight: null,
    draining: false,
    drainRequested: false,
    gapTimer: null,
  };
}

function evictOldestIdleSessionIfNeeded() {
  if (sessions.size < 2000) return;
  for (const [sid, s] of sessions) {
    if (!s.gapTimer && !s.draining && s.pending.size === 0 && !s.inFlight) {
      sessions.delete(sid);
      if (sessions.size < 2000) break;
    }
  }
}

function clearGapTimer(session) {
  if (session.gapTimer) {
    clearTimeout(session.gapTimer.timerId);
    session.gapTimer = null;
  }
}

function getEarliestHigherArrival(session, missingSeq) {
  let earliest = Infinity;
  for (const [seq, entry] of session.pending) {
    if (seq > missingSeq && entry.arrivedAt < earliest) {
      earliest = entry.arrivedAt;
    }
  }
  return earliest;
}

function ensureGapTimer(session) {
  const targetSeq = session.nextSeq;
  if (session.gapTimer && session.gapTimer.targetSeq === targetSeq) {
    return;
  }
  clearGapTimer(session);

  const earliest = getEarliestHigherArrival(session, targetSeq);
  if (!Number.isFinite(earliest)) return;

  const delay = Math.max(0, earliest + session.gapTimeoutMs - Date.now());

  const timerId = setTimeout(() => {
    session.gapTimer = null;
    if (session.pending.size === 0) return;

    const now = Date.now();
    let minPendingSeq = Infinity;
    for (const seq of session.pending.keys()) {
      if (seq < minPendingSeq) minPendingSeq = seq;
    }

    let advanced = false;
    while (session.nextSeq < minPendingSeq) {
      const s = session.nextSeq;
      if (session.pending.has(s)) break;
      const e = getEarliestHigherArrival(session, s);
      if (e + session.gapTimeoutMs <= now + 2) {
        session.skipped.add(s);
        session.nextSeq++;
        advanced = true;
      } else {
        break;
      }
    }

    if (advanced || session.pending.has(session.nextSeq)) {
      scheduleDrain(session);
    } else if (session.pending.size > 0) {
      ensureGapTimer(session);
    }
  }, delay);

  session.gapTimer = { targetSeq, timerId };
}

function scheduleDrain(session) {
  if (session.draining) {
    session.drainRequested = true;
    return;
  }
  runDrainLoop(session);
}

async function runDrainLoop(session) {
  session.draining = true;
  try {
    do {
      session.drainRequested = false;

      while (true) {
        const cur = session.nextSeq;
        if (session.skipped.has(cur)) {
          session.nextSeq++;
          continue;
        }
        const entry = session.pending.get(cur);
        if (!entry) break;

        if (session.gapTimer && session.gapTimer.targetSeq === cur) {
          clearGapTimer(session);
        }
        session.pending.delete(cur);
        session.inFlight = {
          seq: cur,
          payloadCanonical: entry.payloadCanonical,
          resolvers: entry.resolvers,
        };

        let result;
        try {
          result = await processSequencedEvent(session, entry.event);
        } catch (err) {
          console.error("Error processing event:", err);
          result = { status: 500, body: { error: "INTERNAL_ERROR" } };
        }

        const resolversToNotify = session.inFlight.resolvers;
        session.processed.set(cur, {
          payloadCanonical: entry.payloadCanonical,
          status: result.status,
          body: result.body,
        });
        session.nextSeq++;
        session.inFlight = null;

        for (const resolve of resolversToNotify) {
          resolve(result);
        }
      }

      if (session.pending.size > 0) {
        ensureGapTimer(session);
      } else {
        clearGapTimer(session);
      }
    } while (session.drainRequested);
  } finally {
    session.draining = false;
  }
}

function formatMoneyExplanation(decision, reasonCodes, matchedRules, facts) {
  const reasonStr = reasonCodes.join(", ");
  const ruleStr = matchedRules.length > 0 ? matchedRules.join(", ") : "default";
  const factEntries = Object.entries(facts || {})
    .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
    .join(", ");
  return `${decision} by ${ruleStr} (${reasonStr})${factEntries ? `; facts: ${factEntries}` : ""}.`;
}

async function processSequencedEvent(session, event) {
  if (event.type === "SESSION_START") {
    try {
      session.ruleset = await compileRuleset(event.config.rules);
      session.history.push(event);
      session.eventsBySeq.set(event.seq, event);
      return { status: 200, body: PLAIN_ACK };
    } catch (err) {
      if (err instanceof CompilationError) {
        session.ruleset = {
          version: event.config.rules.version,
          defaultOutcome: {
            decision: event.config.rules.default.decision,
            reason: event.config.rules.default.reason || "NONE",
          },
          compiledRules: [],
        };
        return { status: 422, body: { error: "COMPILATION_FAILED" } };
      }
      throw err;
    }
  }

  if (event.type === "RULES_UPDATE") {
    try {
      session.ruleset = await compileRuleset(event.rules);
      session.history.push(event);
      session.eventsBySeq.set(event.seq, event);
      return { status: 200, body: PLAIN_ACK };
    } catch (err) {
      if (err instanceof CompilationError) {
        return { status: 422, body: { error: "COMPILATION_FAILED" } };
      }
      throw err;
    }
  }

  if (event.type === "ANALYST_VERDICT") {
    const hold = session.holds.get(event.ref_seq);
    const refEvent = session.eventsBySeq.get(event.ref_seq);

    if (hold && hold.status === "OPEN") {
      if (event.verdict === "FRAUD") {
        hold.status = "FRAUD";
        const senderAcc = session.accounts.get(hold.account_id);
        if (senderAcc) senderAcc.balance += hold.amount;
      } else if (event.verdict === "LEGIT") {
        hold.status = "LEGIT";
        if (hold.isInternal && hold.counterpartyAccountId) {
          const recvAcc = session.accounts.get(hold.counterpartyAccountId);
          if (recvAcc) recvAcc.balance += hold.amount;
        }
      }
    }

    if (event.verdict === "FRAUD" && refEvent && refEvent.type === "TRANSFER") {
      session.confirmedFraudPayees.add(refEvent.counterparty.account_id);
    }

    session.history.push(event);
    session.eventsBySeq.set(event.seq, event);
    return { status: 200, body: PLAIN_ACK };
  }

  if (MONEY_IN_TYPES.has(event.type)) {
    const acc = session.accounts.get(event.account_id);
    acc.balance += event.amount;
    session.history.push(event);
    session.eventsBySeq.set(event.seq, event);
    return {
      status: 200,
      body: {
        decision: "APPROVE",
        reason_codes: ["NONE"],
        matched_rules: [],
        actions: [],
        balance_after: acc.balance,
        explanation: `Approved ${event.type} credit of ${event.amount}.`,
      },
    };
  }

  if (MONEY_OUT_TYPES.has(event.type)) {
    const acc = session.accounts.get(event.account_id);

    // Step 2: Frozen account
    if (acc.frozen) {
      session.history.push(event);
      session.eventsBySeq.set(event.seq, event);
      return {
        status: 200,
        body: {
          decision: "DECLINE",
          reason_codes: ["ACCOUNT_FROZEN"],
          matched_rules: [],
          actions: [],
          balance_after: acc.balance,
          explanation: "Declined because source account is frozen.",
        },
      };
    }

    // Step 3: Insufficient funds
    if (acc.balance < event.amount) {
      session.history.push(event);
      session.eventsBySeq.set(event.seq, event);
      return {
        status: 200,
        body: {
          decision: "DECLINE",
          reason_codes: ["INSUFFICIENT_FUNDS"],
          matched_rules: [],
          actions: [],
          balance_after: acc.balance,
          explanation: "Declined due to insufficient available balance.",
        },
      };
    }

    // Step 4: Rule engine
    const evalRes = evaluateRuleset(session.ruleset, event, session);
    let { decision, reason_codes, matched_rules, hasFreeze, facts } = evalRes;

    // Step 5: Hold capacity (per Dhaka hour)
    if (decision === "HOLD") {
      const hourKey = event.ts.slice(0, 13);
      const used = session.holdCountByHour.get(hourKey) || 0;
      if (used >= session.holdCapacityPerHour) {
        decision = "APPROVE";
        reason_codes = ["HOLD_CAPACITY_EXCEEDED"];
      } else {
        session.holdCountByHour.set(hourKey, used + 1);
      }
    }

    // Step 6: Freeze
    let actions = [];
    if (decision === "DECLINE" && hasFreeze) {
      actions = [{ type: "FREEZE", account_id: event.account_id }];
      acc.frozen = true;
    }

    // Step 7: Apply and store
    if (decision === "APPROVE") {
      acc.balance -= event.amount;
      if (event.type === "TRANSFER" && event.rail === "INTERNAL") {
        const recvAcc = session.accounts.get(event.counterparty.account_id);
        if (recvAcc) recvAcc.balance += event.amount;
      }
    } else if (decision === "HOLD") {
      acc.balance -= event.amount;
      session.holds.set(event.seq, {
        status: "OPEN",
        account_id: event.account_id,
        amount: event.amount,
        isInternal: event.type === "TRANSFER" && event.rail === "INTERNAL",
        counterpartyAccountId: event.counterparty?.account_id,
      });
    }

    session.history.push(event);
    session.eventsBySeq.set(event.seq, event);

    return {
      status: 200,
      body: {
        decision,
        reason_codes,
        matched_rules,
        actions,
        balance_after: acc.balance,
        facts,
        explanation: formatMoneyExplanation(decision, reason_codes, matched_rules, facts),
      },
    };
  }

  // Remaining non-money events: LOGIN, DEVICE_CHANGE, SIM_SWAP, PASSWORD_RESET, BENEFICIARY_ADD, SESSION_END
  session.history.push(event);
  session.eventsBySeq.set(event.seq, event);
  return { status: 200, body: PLAIN_ACK };
}

export async function handleEvent(body) {
  const validation = validateEvent(body, (id) => sessions.get(id));
  if (!validation.ok) {
    return { status: validation.status, body: { error: validation.error } };
  }

  const payloadCanonical = canonicalize(body);
  let session = sessions.get(body.session_id);

  if (body.type === "SESSION_START") {
    if (body.seq !== 1) {
      return { status: 400, body: { error: "INVALID_FIELD" } };
    }
    if (!session) {
      evictOldestIdleSessionIfNeeded();
      session = createSessionSkeleton(body);
      sessions.set(body.session_id, session);
    }
  }

  const existing = session.processed.get(body.seq);
  if (existing) {
    if (existing.payloadCanonical === payloadCanonical) {
      return { status: existing.status, body: existing.body };
    }
    return { status: 409, body: { error: "PAYLOAD_MISMATCH" } };
  }

  if (session.inFlight && session.inFlight.seq === body.seq) {
    if (session.inFlight.payloadCanonical === payloadCanonical) {
      return new Promise((resolve) => {
        session.inFlight.resolvers.push(resolve);
      });
    }
    return { status: 409, body: { error: "PAYLOAD_MISMATCH" } };
  }

  const pendingEntry = session.pending.get(body.seq);
  if (pendingEntry) {
    if (pendingEntry.payloadCanonical === payloadCanonical) {
      return new Promise((resolve) => {
        pendingEntry.resolvers.push(resolve);
      });
    }
    return { status: 409, body: { error: "PAYLOAD_MISMATCH" } };
  }

  if (session.skipped.has(body.seq) || body.seq < session.nextSeq) {
    return { status: 409, body: { error: "STALE_SEQ" } };
  }

  return new Promise((resolve) => {
    session.pending.set(body.seq, {
      event: body,
      payloadCanonical,
      arrivedAt: Date.now(),
      resolvers: [resolve],
    });
    scheduleDrain(session);
  });
}

export function resetAllSessions() {
  for (const s of sessions.values()) {
    clearGapTimer(s);
  }
  sessions.clear();
}
