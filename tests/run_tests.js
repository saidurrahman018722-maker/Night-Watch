import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "../src/index.js";
import { resetAllSessions } from "../src/engine.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const night0Path = path.resolve(__dirname, "../problem_set/Night_Watch_Night_0.json");

async function postRaw(baseUrl, rawBody) {
  const res = await fetch(`${baseUrl}/decide`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: rawBody,
  });
  const json = await res.json();
  return { status: res.status, body: json };
}

async function postEvent(baseUrl, event) {
  return postRaw(baseUrl, JSON.stringify(event));
}

function assertNightResponseMatches(actual, expected, label) {
  assert.equal(actual.status, expected.status, `${label}: HTTP status mismatch`);
  const a = actual.body;
  const e = expected.body;
  assert.equal(a.decision, e.decision, `${label}: decision mismatch`);
  assert.deepEqual(a.reason_codes, e.reason_codes, `${label}: reason_codes mismatch`);
  assert.deepEqual(a.matched_rules, e.matched_rules, `${label}: matched_rules mismatch`);
  assert.deepEqual(a.actions, e.actions, `${label}: actions mismatch`);

  if (Object.hasOwn(e, "balance_after")) {
    assert.equal(a.balance_after, e.balance_after, `${label}: balance_after mismatch`);
  }
  if (Object.hasOwn(e, "facts")) {
    assert.deepEqual(a.facts, e.facts, `${label}: facts mismatch`);
  }
  if (Object.hasOwn(e, "explanation")) {
    assert.equal(typeof a.explanation, "string", `${label}: explanation must be string`);
    assert.ok(a.explanation.length > 0, `${label}: explanation must be non-empty`);
  }
}

function makeCustomer(overrides = {}) {
  return {
    id: "C-100",
    segment: "SALARIED",
    age_band: "26-35",
    account_age_days: 500,
    last_active_days: 1,
    avg_monthly_out: 30000,
    home_geo: "Dhaka",
    ...overrides,
  };
}

function makeTransfer(sessionId, seq, ts, overrides = {}) {
  return {
    session_id: sessionId,
    seq,
    type: "TRANSFER",
    ts,
    received_at: ts,
    customer: makeCustomer(overrides.customer),
    account_id: "A-100",
    amount: 1000,
    rail: "NPSB",
    device_id: "D-1",
    geo: "Dhaka",
    counterparty: {
      account_id: "X-999",
      bank: "Test Bank",
      name: "Payee",
      first_seen: null,
      ...(overrides.counterparty || {}),
    },
    ...overrides,
  };
}

async function runTests() {
  const app = createApp();
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Health check
    {
      const res = await fetch(`${baseUrl}/health`);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { status: "ok" });
      console.log("PASS: GET /health");
    }

    // 2. Night_Watch_Night_0.json exact replay (including concurrent OOO wave)
    {
      resetAllSessions();
      const night0 = JSON.parse(fs.readFileSync(night0Path, "utf8"));
      const deliveries = night0.deliveries;

      let i = 0;
      while (i < deliveries.length) {
        const d = deliveries[i];
        if (d.wave === "ooo") {
          const blockId = d.block;
          const waveGroup = [];
          while (
            i < deliveries.length &&
            deliveries[i].wave === "ooo" &&
            deliveries[i].block === blockId
          ) {
            waveGroup.push(deliveries[i]);
            i++;
          }
          // Send OOO wave staggered within 25ms
          const results = await Promise.all(
            waveGroup.map(
              (item, idx) =>
                new Promise((res) =>
                  setTimeout(async () => {
                    res(await postEvent(baseUrl, item.event));
                  }, idx * 25)
                )
            )
          );
          for (let j = 0; j < waveGroup.length; j++) {
            assertNightResponseMatches(
              results[j],
              waveGroup[j],
              `Night0 seq=${waveGroup[j].event.seq}`
            );
          }
        } else {
          const actual = await postEvent(baseUrl, d.event);
          assertNightResponseMatches(actual, d, `Night0 seq=${d.event.seq}`);
          i++;
        }
      }
      console.log("PASS: Night_Watch_Night_0.json full replay (with OOO wave)");
    }

    // 3. Validation errors & ensuring 400 does NOT take seq's turn
    {
      resetAllSessions();
      let r = await postRaw(baseUrl, "{broken json");
      assert.equal(r.status, 400);
      assert.equal(r.body.error, "MALFORMED_JSON");

      r = await postRaw(baseUrl, "[1, 2, 3]");
      assert.equal(r.status, 400);
      assert.equal(r.body.error, "MALFORMED_JSON");

      const startEvt = {
        session_id: "S-VAL",
        seq: 1,
        type: "SESSION_START",
        ts: "2026-12-10T22:00:00+06:00",
        received_at: "2026-12-10T22:00:00+06:00",
        config: {
          night_start: "2026-12-10T22:00:00+06:00",
          night_end: "2026-12-11T04:00:00+06:00",
          hold_capacity_per_hour: 2,
          gap_timeout_ms: 200,
          accounts: [
            { account_id: "A-100", customer_id: "C-100", balance: 10000 },
          ],
          rules: { version: "V1", default: { decision: "APPROVE", reason: "NONE" }, rules: [] },
        },
      };
      r = await postEvent(baseUrl, startEvt);
      assert.equal(r.status, 200);

      // UNKNOWN_SESSION
      r = await postEvent(baseUrl, makeTransfer("S-NOPE", 2, "2026-12-10T22:01:00+06:00"));
      assert.equal(r.status, 400);
      assert.equal(r.body.error, "UNKNOWN_SESSION");

      // UNKNOWN_TYPE
      r = await postEvent(baseUrl, {
        session_id: "S-VAL",
        seq: 2,
        type: "BOGUS_EVENT",
        ts: "2026-12-10T22:01:00+06:00",
        received_at: "2026-12-10T22:01:00+06:00",
      });
      assert.equal(r.status, 400);
      assert.equal(r.body.error, "UNKNOWN_TYPE");

      // MISSING_FIELD (null amount)
      r = await postEvent(baseUrl, makeTransfer("S-VAL", 2, "2026-12-10T22:01:00+06:00", { amount: null }));
      assert.equal(r.status, 400);
      assert.equal(r.body.error, "MISSING_FIELD");

      // INVALID_FIELD (non-positive amount)
      r = await postEvent(baseUrl, makeTransfer("S-VAL", 2, "2026-12-10T22:01:00+06:00", { amount: 0 }));
      assert.equal(r.status, 400);
      assert.equal(r.body.error, "INVALID_FIELD");

      // UNKNOWN_ACCOUNT (source)
      r = await postEvent(baseUrl, makeTransfer("S-VAL", 2, "2026-12-10T22:01:00+06:00", { account_id: "A-999" }));
      assert.equal(r.status, 400);
      assert.equal(r.body.error, "UNKNOWN_ACCOUNT");

      // UNKNOWN_ACCOUNT (INTERNAL counterparty)
      r = await postEvent(
        baseUrl,
        makeTransfer("S-VAL", 2, "2026-12-10T22:01:00+06:00", {
          rail: "INTERNAL",
          counterparty: { account_id: "A-888", bank: "Byte City Bank", name: "X", first_seen: null },
        })
      );
      assert.equal(r.status, 400);
      assert.equal(r.body.error, "UNKNOWN_ACCOUNT");

      // Valid seq=2 now succeeds because earlier 400s did NOT consume seq=2
      r = await postEvent(baseUrl, makeTransfer("S-VAL", 2, "2026-12-10T22:01:00+06:00"));
      assert.equal(r.status, 200);
      assert.equal(r.body.balance_after, 9000);
      console.log("PASS: Validation errors (400s do not consume seq)");
    }

    // 4. Idempotency, PAYLOAD_MISMATCH, Gap Timeout & STALE_SEQ
    {
      resetAllSessions();
      await postEvent(baseUrl, {
        session_id: "S-GAP",
        seq: 1,
        type: "SESSION_START",
        ts: "2026-12-10T22:00:00+06:00",
        received_at: "2026-12-10T22:00:00+06:00",
        config: {
          night_start: "2026-12-10T22:00:00+06:00",
          night_end: "2026-12-11T04:00:00+06:00",
          hold_capacity_per_hour: 2,
          gap_timeout_ms: 250,
          accounts: [{ account_id: "A-100", customer_id: "C-100", balance: 5000 }],
          rules: { version: "V1", default: { decision: "APPROVE", reason: "NONE" }, rules: [] },
        },
      });

      // Drop seq=2, send seq=3 -> waits gap_timeout_ms (250ms) and processes seq=3
      const t3 = makeTransfer("S-GAP", 3, "2026-12-10T22:02:00+06:00", { amount: 1200 });
      const r3 = await postEvent(baseUrl, t3);
      assert.equal(r3.status, 200);
      assert.equal(r3.body.balance_after, 3800);

      // Late seq=2 -> STALE_SEQ 409
      const t2 = makeTransfer("S-GAP", 2, "2026-12-10T22:01:00+06:00", { amount: 500 });
      const r2 = await postEvent(baseUrl, t2);
      assert.equal(r2.status, 409);
      assert.equal(r2.body.error, "STALE_SEQ");

      // Duplicate seq=3 -> exact replay
      const r3Dup = await postEvent(baseUrl, t3);
      assert.equal(r3Dup.status, 200);
      assert.deepEqual(r3Dup.body, r3.body);

      // Same seq=3, different payload -> PAYLOAD_MISMATCH 409
      const r3Mis = await postEvent(baseUrl, makeTransfer("S-GAP", 3, "2026-12-10T22:02:00+06:00", { amount: 999 }));
      assert.equal(r3Mis.status, 409);
      assert.equal(r3Mis.body.error, "PAYLOAD_MISMATCH");
      console.log("PASS: Gap timeout, STALE_SEQ, idempotency, PAYLOAD_MISMATCH");
    }

    // 5. Concurrency rush (20 concurrent withdrawals)
    {
      resetAllSessions();
      await postEvent(baseUrl, {
        session_id: "S-RUSH",
        seq: 1,
        type: "SESSION_START",
        ts: "2026-12-10T22:00:00+06:00",
        received_at: "2026-12-10T22:00:00+06:00",
        config: {
          night_start: "2026-12-10T22:00:00+06:00",
          night_end: "2026-12-11T04:00:00+06:00",
          hold_capacity_per_hour: 5,
          gap_timeout_ms: 1500,
          accounts: [{ account_id: "A-100", customer_id: "C-100", balance: 12000 }],
          rules: { version: "V1", default: { decision: "APPROVE", reason: "NONE" }, rules: [] },
        },
      });

      const burst = [];
      for (let seq = 2; seq <= 21; seq++) {
        const sec = String(seq).padStart(2, "0");
        burst.push(
          postEvent(
            baseUrl,
            makeTransfer("S-RUSH", seq, `2026-12-10T22:01:${sec}+06:00`, { amount: 1000 })
          )
        );
      }
      const results = await Promise.all(burst);
      const approved = results.filter((x) => x.body.decision === "APPROVE");
      const declined = results.filter((x) => x.body.decision === "DECLINE");
      assert.equal(approved.length, 12);
      assert.equal(declined.length, 8);
      assert.equal(results[19].body.balance_after, 0);
      assert.deepEqual(results[19].body.reason_codes, ["INSUFFICIENT_FUNDS"]);
      console.log("PASS: Concurrency rush (20 parallel withdrawals, exact ledger)");
    }

    // 6. Hold capacity, Analyst Verdicts (FRAUD release + confirmed_fraud, LEGIT internal credit), Freeze + Money-in
    {
      resetAllSessions();
      await postEvent(baseUrl, {
        session_id: "S-MECH",
        seq: 1,
        type: "SESSION_START",
        ts: "2026-12-10T23:00:00+06:00",
        received_at: "2026-12-10T23:00:00+06:00",
        config: {
          night_start: "2026-12-10T23:00:00+06:00",
          night_end: "2026-12-11T04:00:00+06:00",
          hold_capacity_per_hour: 1,
          gap_timeout_ms: 1500,
          accounts: [
            { account_id: "A-100", customer_id: "C-100", balance: 20000 },
            { account_id: "A-200", customer_id: "C-200", balance: 1000 },
          ],
          rules: {
            version: "V1",
            default: { decision: "APPROVE", reason: "NONE" },
            rules: [
              {
                id: "R-CONFIRMED",
                priority: 5,
                enabled: true,
                text: "If the payee is a confirmed fraudster, then decline it as mule activity, freeze the account, and don't check any further rules.",
              },
              {
                id: "R-HOLD",
                priority: 10,
                enabled: true,
                text: "If the amount is 5000 Taka or more, then hold it for the analysts as an account takeover, and keep checking the rest.",
              },
            ],
          },
        },
      });

      // Wait: check if our deterministic parser compiled "If the payee is a confirmed fraudster..."!
      // Let's test seq 2: INTERNAL transfer 5000 -> HOLD (uses 1/1 capacity in hour 23), balance 15000
      let r = await postEvent(
        baseUrl,
        makeTransfer("S-MECH", 2, "2026-12-10T23:05:00+06:00", {
          amount: 5000,
          rail: "INTERNAL",
          counterparty: { account_id: "A-200", bank: "Byte City", name: "B", first_seen: null },
        })
      );
      assert.equal(r.status, 200);
      assert.equal(r.body.decision, "HOLD");
      assert.equal(r.body.balance_after, 15000);

      // seq 3: another 5000 transfer in hour 23 -> HOLD_CAPACITY_EXCEEDED -> APPROVE, balance 10000
      r = await postEvent(
        baseUrl,
        makeTransfer("S-MECH", 3, "2026-12-10T23:06:00+06:00", {
          amount: 5000,
          counterparty: { account_id: "X-BAD", bank: "Other", name: "Bad", first_seen: null },
        })
      );
      assert.equal(r.body.decision, "APPROVE");
      assert.deepEqual(r.body.reason_codes, ["HOLD_CAPACITY_EXCEEDED"]);
      assert.deepEqual(r.body.matched_rules, ["R-HOLD"]);
      assert.equal(r.body.balance_after, 10000);

      // seq 4: ANALYST_VERDICT LEGIT on seq 2 -> A-200 gets +5000 (now 6000)
      r = await postEvent(baseUrl, {
        session_id: "S-MECH",
        seq: 4,
        type: "ANALYST_VERDICT",
        ts: "2026-12-10T23:07:00+06:00",
        received_at: "2026-12-10T23:07:00+06:00",
        ref_seq: 2,
        verdict: "LEGIT",
      });
      assert.equal(r.status, 200);

      // Check A-200 balance by spending 6000 from A-200 in seq 5
      r = await postEvent(
        baseUrl,
        makeTransfer("S-MECH", 5, "2026-12-10T23:08:00+06:00", {
          customer: makeCustomer({ id: "C-200" }),
          account_id: "A-200",
          amount: 5500,
        })
      );
      // Note: hour 23 hold capacity is used up, so R-HOLD becomes APPROVE with HOLD_CAPACITY_EXCEEDED, leaving A-200 at 500
      assert.equal(r.body.balance_after, 500);

      // seq 6: ANALYST_VERDICT FRAUD on seq 3 (which was APPROVE, not HOLD, so no money refund, BUT X-BAD becomes confirmed_fraud=true!)
      r = await postEvent(baseUrl, {
        session_id: "S-MECH",
        seq: 6,
        type: "ANALYST_VERDICT",
        ts: "2026-12-10T23:09:00+06:00",
        received_at: "2026-12-10T23:09:00+06:00",
        ref_seq: 3,
        verdict: "FRAUD",
      });
      assert.equal(r.status, 200);

      // seq 7: Transfer from A-100 to X-BAD -> R-CONFIRMED matches -> DECLINE + FREEZE
      r = await postEvent(
        baseUrl,
        makeTransfer("S-MECH", 7, "2026-12-10T23:10:00+06:00", {
          amount: 1000,
          counterparty: { account_id: "X-BAD", bank: "Other", name: "Bad", first_seen: null },
        })
      );
      assert.equal(r.body.decision, "DECLINE");
      assert.deepEqual(r.body.reason_codes, ["MULE_ACTIVITY"]);
      assert.deepEqual(r.body.actions, [{ type: "FREEZE", account_id: "A-100" }]);
      assert.equal(r.body.facts["counterparty.confirmed_fraud"], true);
      assert.equal(r.body.balance_after, 10000);

      // seq 8: Later money-out from frozen A-100 -> ACCOUNT_FROZEN
      r = await postEvent(
        baseUrl,
        makeTransfer("S-MECH", 8, "2026-12-10T23:11:00+06:00", { amount: 100 })
      );
      assert.equal(r.body.decision, "DECLINE");
      assert.deepEqual(r.body.reason_codes, ["ACCOUNT_FROZEN"]);

      // seq 9: SALARY_CREDIT into frozen A-100 -> still credited!
      r = await postEvent(baseUrl, {
        session_id: "S-MECH",
        seq: 9,
        type: "SALARY_CREDIT",
        ts: "2026-12-10T23:12:00+06:00",
        received_at: "2026-12-10T23:12:00+06:00",
        customer: makeCustomer(),
        account_id: "A-100",
        amount: 2500,
        source: "ACME",
      });
      assert.equal(r.body.decision, "APPROVE");
      assert.equal(r.body.balance_after, 12500);

      console.log("PASS: Hold capacity, Analyst Verdicts, Confirmed Fraud, Freeze, Money-In");
    }

    // 7. Unknown facts, disabled rules, 422 compilation failure, built-in facts, and session isolation
    {
      resetAllSessions();
      const sIso1 = await postEvent(baseUrl, {
        session_id: "S-ISO-1",
        seq: 1,
        type: "SESSION_START",
        ts: "2026-12-10T23:00:00+06:00",
        received_at: "2026-12-10T23:00:00+06:00",
        config: {
          night_start: "2026-12-10T23:00:00+06:00",
          night_end: "2026-12-11T04:00:00+06:00",
          hold_capacity_per_hour: 5,
          gap_timeout_ms: 1500,
          accounts: [{ account_id: "A-100", customer_id: "C-100", balance: 10000 }],
          rules: {
            version: "V1",
            default: { decision: "APPROVE", reason: "NONE" },
            rules: [
              {
                id: "R-DISABLED",
                priority: 1,
                enabled: false,
                text: "If the available balance is 100000 or more, then decline it as account takeover, and don't check any further rules.",
              },
              {
                id: "R-UNKNOWN",
                priority: 2,
                enabled: true,
                text: "If the customer's risk score is 80 or more, then decline it as mule activity, and don't check any further rules.",
              },
              {
                id: "R-MEMO",
                priority: 3,
                enabled: true,
                text: "If the memo contains any of these, ignoring case: \"urgent\", \"gift\", then hold it for the analysts as a social engineering scam, and keep checking the rest.",
              },
              {
                id: "R-BENE",
                priority: 4,
                enabled: true,
                text: "If the full minutes since this customer last added this payee as a beneficiary is 30 or less, and the customer first paid this payee 5 days ago or more, then decline it as account takeover, and don't check any further rules.",
              },
            ],
          },
        },
      });
      assert.equal(sIso1.status, 200);

      // Start second isolated session
      await postEvent(baseUrl, {
        session_id: "S-ISO-2",
        seq: 1,
        type: "SESSION_START",
        ts: "2026-12-10T23:00:00+06:00",
        received_at: "2026-12-10T23:00:00+06:00",
        config: {
          night_start: "2026-12-10T23:00:00+06:00",
          night_end: "2026-12-11T04:00:00+06:00",
          hold_capacity_per_hour: 5,
          gap_timeout_ms: 1500,
          accounts: [{ account_id: "A-100", customer_id: "C-100", balance: 50000 }],
          rules: { version: "V1", default: { decision: "APPROVE", reason: "NONE" }, rules: [] },
        },
      });

      // seq 2 in S-ISO-1: uncompilable RULES_UPDATE -> 422, consumes seq 2, keeps V1
      let r = await postEvent(baseUrl, {
        session_id: "S-ISO-1",
        seq: 2,
        type: "RULES_UPDATE",
        ts: "2026-12-10T23:01:00+06:00",
        received_at: "2026-12-10T23:01:00+06:00",
        rules: {
          version: "BAD",
          default: { decision: "APPROVE", reason: "NONE" },
          rules: [{ id: "R-BAD", priority: 1, enabled: true, text: "gibberish unparseable text" }],
        },
      });
      assert.equal(r.status, 422);
      assert.equal(r.body.error, "COMPILATION_FAILED");

      // Duplicate seq 2 -> same 422
      r = await postEvent(baseUrl, {
        session_id: "S-ISO-1",
        seq: 2,
        type: "RULES_UPDATE",
        ts: "2026-12-10T23:01:00+06:00",
        received_at: "2026-12-10T23:01:00+06:00",
        rules: {
          version: "BAD",
          default: { decision: "APPROVE", reason: "NONE" },
          rules: [{ id: "R-BAD", priority: 1, enabled: true, text: "gibberish unparseable text" }],
        },
      });
      assert.equal(r.status, 422);

      // seq 3 in S-ISO-1: BENEFICIARY_ADD for X-999
      r = await postEvent(baseUrl, {
        session_id: "S-ISO-1",
        seq: 3,
        type: "BENEFICIARY_ADD",
        ts: "2026-12-10T23:05:00+06:00",
        received_at: "2026-12-10T23:05:00+06:00",
        customer: makeCustomer(),
        beneficiary: { account_id: "X-999", bank: "Test Bank", name: "Payee" },
      });
      assert.equal(r.status, 200);

      // seq 4 in S-ISO-1: TRANSFER with memo "URGENT payment" & first_seen="2026-12-01" (9 days ago)
      r = await postEvent(
        baseUrl,
        makeTransfer("S-ISO-1", 4, "2026-12-10T23:20:00+06:00", {
          amount: 1000,
          memo: "URGENT payment",
          counterparty: { account_id: "X-999", bank: "Test Bank", name: "Payee", first_seen: "2026-12-01" },
        })
      );
      assert.equal(r.status, 200);
      // Both R-MEMO (HOLD) and R-BENE (DECLINE) match -> DECLINE wins, both matched_rules present
      assert.equal(r.body.decision, "DECLINE");
      assert.deepEqual(r.body.matched_rules, ["R-MEMO", "R-BENE"]);
      assert.deepEqual(r.body.reason_codes, ["SOCIAL_ENGINEERING_SCAM", "ACCOUNT_TAKEOVER"]);
      // Disabled rule's account.balance, event.memo, and unknown.unmapped MUST NOT be in facts
      assert.deepEqual(r.body.facts, {
        "counterparty.mins_since_beneficiary_add": 15,
        "counterparty.first_seen_days": 9,
      });

      // Verify S-ISO-2 is completely isolated (balance still 50000, no rules from S-ISO-1)
      r = await postEvent(
        baseUrl,
        makeTransfer("S-ISO-2", 2, "2026-12-10T23:20:00+06:00", { amount: 2000 })
      );
      assert.equal(r.status, 200);
      assert.equal(r.body.decision, "APPROVE");
      assert.equal(r.body.balance_after, 48000);

      console.log("PASS: Unknown facts, disabled rules, 422 semantics, built-in facts, isolation");
    }

    console.log("\nALL TESTS PASSED!");
  } finally {
    server.close();
  }
}

runTests().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
