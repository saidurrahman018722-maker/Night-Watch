import assert from "node:assert/strict";
import { createApp } from "../src/index.js";
import { resetAllSessions } from "../src/engine.js";

async function timedPost(baseUrl, event) {
  const t0 = performance.now();
  const res = await fetch(`${baseUrl}/decide`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(event),
  });
  const body = await res.json();
  const ms = performance.now() - t0;
  return { status: res.status, body, ms };
}

function shuffle(arr) {
  const copy = arr.slice();
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function stats(latencies) {
  const sorted = latencies.slice().sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
  return {
    min: sorted[0].toFixed(1),
    avg: (sum / sorted.length).toFixed(1),
    p95: p95.toFixed(1),
    max: sorted[sorted.length - 1].toFixed(1),
  };
}

function makeCustomer(overrides = {}) {
  return {
    id: "C-1",
    segment: "SALARIED",
    age_band: "26-35",
    account_age_days: 700,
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
    account_id: "A-1",
    amount: 1000,
    rail: "NPSB",
    device_id: "D-1",
    geo: "Dhaka",
    counterparty: {
      account_id: "X-1",
      bank: "Other Bank",
      name: "Payee",
      first_seen: null,
      ...(overrides.counterparty || {}),
    },
    ...overrides,
  };
}

function tsAt(baseSecOffset) {
  const totalSec = 22 * 3600 + baseSecOffset;
  const h = String(Math.floor(totalSec / 3600) % 24).padStart(2, "0");
  const m = String(Math.floor((totalSec % 3600) / 60)).padStart(2, "0");
  const s = String(totalSec % 60).padStart(2, "0");
  return `2026-12-10T${h}:${m}:${s}+06:00`;
}

async function runStressTests() {
  const app = createApp();
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. 50-Request Same-Account Concurrent Stampede (Shuffled OOO Arrival)
    {
      resetAllSessions();
      const startRes = await timedPost(baseUrl, {
        session_id: "STRESS-50-SAME",
        seq: 1,
        type: "SESSION_START",
        ts: tsAt(0),
        received_at: tsAt(0),
        config: {
          night_start: tsAt(0),
          night_end: "2026-12-11T04:00:00+06:00",
          hold_capacity_per_hour: 5,
          gap_timeout_ms: 1500,
          accounts: [{ account_id: "A-1", customer_id: "C-1", balance: 27500 }],
          rules: { version: "S1", default: { decision: "APPROVE", reason: "NONE" }, rules: [] },
        },
      });
      assert.equal(startRes.status, 200);

      const seqs = Array.from({ length: 50 }, (_, idx) => idx + 2);
      const shuffled = shuffle(seqs);

      const wallStart = performance.now();
      const responses = await Promise.all(
        shuffled.map((seq) =>
          timedPost(
            baseUrl,
            makeTransfer("STRESS-50-SAME", seq, tsAt(seq), { amount: 1000 })
          ).then((res) => ({ seq, ...res }))
        )
      );
      const wallMs = performance.now() - wallStart;

      const bySeq = new Map(responses.map((r) => [r.seq, r]));
      for (let seq = 2; seq <= 51; seq++) {
        const r = bySeq.get(seq);
        assert.equal(r.status, 200, `seq=${seq} failed with ${r.status}`);
        assert.ok(r.ms < 8000, `seq=${seq} exceeded 8s timeout (${r.ms}ms)`);
        if (seq <= 28) {
          assert.equal(r.body.decision, "APPROVE");
          assert.equal(r.body.balance_after, 27500 - (seq - 1) * 1000);
        } else {
          assert.equal(r.body.decision, "DECLINE");
          assert.deepEqual(r.body.reason_codes, ["INSUFFICIENT_FUNDS"]);
          assert.equal(r.body.balance_after, 500);
        }
      }
      const st = stats(responses.map((r) => r.ms));
      console.log(
        `PASS [1/4]: 50-req same-account shuffled stampede (wall=${wallMs.toFixed(1)}ms, min=${st.min}ms, avg=${st.avg}ms, p95=${st.p95}ms, max=${st.max}ms)`
      );
    }

    // 2. 50-Request Multi-Session Mixed Chaos Burst (5 sessions x 10 shuffled events, all 15 event types)
    {
      resetAllSessions();
      const sessionIds = ["CHAOS-1", "CHAOS-2", "CHAOS-3", "CHAOS-4", "CHAOS-5"];
      for (const sid of sessionIds) {
        const sr = await timedPost(baseUrl, {
          session_id: sid,
          seq: 1,
          type: "SESSION_START",
          ts: tsAt(0),
          received_at: tsAt(0),
          config: {
            night_start: tsAt(0),
            night_end: "2026-12-11T04:00:00+06:00",
            hold_capacity_per_hour: 3,
            gap_timeout_ms: 1500,
            accounts: [
              { account_id: "A-1", customer_id: "C-1", balance: 10000 },
              { account_id: "A-2", customer_id: "C-2", balance: 2000 },
            ],
            rules: {
              version: "C1",
              default: { decision: "APPROVE", reason: "NONE" },
              rules: [
                {
                  id: "R-HOLD-3K",
                  priority: 10,
                  enabled: true,
                  text: "If the amount is 3000 Taka or more, then hold it for the analysts as an account takeover, and keep checking the rest.",
                },
              ],
            },
          },
        });
        assert.equal(sr.status, 200);
      }

      const requests = [];
      for (const sid of sessionIds) {
        const eventsForSession = [
          {
            session_id: sid,
            seq: 2,
            type: "LOGIN",
            ts: tsAt(10),
            received_at: tsAt(11),
            customer: makeCustomer(),
            device_id: "D-1",
            geo: "Dhaka",
            success: true,
          },
          {
            session_id: sid,
            seq: 3,
            type: "DEVICE_CHANGE",
            ts: tsAt(20),
            received_at: tsAt(21),
            customer: makeCustomer(),
            old_device_id: "D-1",
            new_device_id: "D-2",
          },
          {
            session_id: sid,
            seq: 4,
            type: "SIM_SWAP",
            ts: tsAt(30),
            received_at: tsAt(31),
            customer: makeCustomer(),
          },
          {
            session_id: sid,
            seq: 5,
            type: "PASSWORD_RESET",
            ts: tsAt(40),
            received_at: tsAt(41),
            customer: makeCustomer(),
            device_id: "D-2",
            method: "SMS_OTP",
          },
          {
            session_id: sid,
            seq: 6,
            type: "BENEFICIARY_ADD",
            ts: tsAt(50),
            received_at: tsAt(51),
            customer: makeCustomer(),
            beneficiary: { account_id: "A-2", bank: "Byte City", name: "Bob" },
          },
          makeTransfer(sid, 7, tsAt(60), {
            amount: 3500,
            rail: "INTERNAL",
            counterparty: { account_id: "A-2", bank: "Byte City", name: "Bob", first_seen: null },
          }), // seq 7: HOLD 3500 -> A-1: 6500
          {
            session_id: sid,
            seq: 8,
            type: "MFS_CASHOUT",
            ts: tsAt(70),
            received_at: tsAt(71),
            customer: makeCustomer(),
            account_id: "A-1",
            amount: 1500,
            agent_id: "AG-1",
            geo: "Dhaka",
          }, // seq 8: APPROVE 1500 -> A-1: 5000
          {
            session_id: sid,
            seq: 9,
            type: "CARD_TXN",
            ts: tsAt(80),
            received_at: tsAt(81),
            customer: makeCustomer(),
            account_id: "A-1",
            amount: 500,
            card_id: "CARD-1",
            merchant: { id: "M-1", category: "GROCERY", country: "BD" },
            entry_mode: "POS",
          }, // seq 9: APPROVE 500 -> A-1: 4500
          {
            session_id: sid,
            seq: 10,
            type: "REMITTANCE_IN",
            ts: tsAt(90),
            received_at: tsAt(91),
            customer: makeCustomer(),
            account_id: "A-1",
            amount: 2000,
            source_country: "AE",
          }, // seq 10: APPROVE +2000 -> A-1: 6500
          {
            session_id: sid,
            seq: 11,
            type: "ANALYST_VERDICT",
            ts: tsAt(100),
            received_at: tsAt(101),
            ref_seq: 7,
            verdict: "LEGIT",
          }, // seq 11: A-2 gets +3500 -> 5500
        ];
        requests.push(...eventsForSession);
      }
      assert.equal(requests.length, 50);

      const wallStart = performance.now();
      const results = await Promise.all(
        shuffle(requests).map((ev) =>
          timedPost(baseUrl, ev).then((r) => ({ sid: ev.session_id, seq: ev.seq, ...r }))
        )
      );
      const wallMs = performance.now() - wallStart;

      for (const sid of sessionIds) {
        const sResults = new Map(
          results.filter((r) => r.sid === sid).map((r) => [r.seq, r])
        );
        assert.equal(sResults.get(7).body.decision, "HOLD");
        assert.equal(sResults.get(7).body.balance_after, 6500);
        assert.equal(sResults.get(8).body.balance_after, 5000);
        assert.equal(sResults.get(9).body.balance_after, 4500);
        assert.equal(sResults.get(10).body.balance_after, 6500);
        assert.equal(sResults.get(11).body.decision, "ACK");

        // Follow-up BILL_PAY + SALARY_CREDIT + RULES_UPDATE + SESSION_END
        const r12 = await timedPost(baseUrl, {
          session_id: sid,
          seq: 12,
          type: "RULES_UPDATE",
          ts: tsAt(110),
          received_at: tsAt(110),
          rules: { version: "C2", default: { decision: "APPROVE", reason: "NONE" }, rules: [] },
        });
        assert.equal(r12.status, 200);

        const r13 = await timedPost(baseUrl, {
          session_id: sid,
          seq: 13,
          type: "BILL_PAY",
          ts: tsAt(120),
          received_at: tsAt(120),
          customer: makeCustomer({ id: "C-2" }),
          account_id: "A-2",
          amount: 500,
          biller_category: "ELECTRICITY",
        });
        assert.equal(r13.body.balance_after, 5000); // 2000 + 3500 - 500

        const r14 = await timedPost(baseUrl, {
          session_id: sid,
          seq: 14,
          type: "SALARY_CREDIT",
          ts: tsAt(130),
          received_at: tsAt(130),
          customer: makeCustomer({ id: "C-2" }),
          account_id: "A-2",
          amount: 1000,
          source: "CORP",
        });
        assert.equal(r14.body.balance_after, 6000);

        const r15 = await timedPost(baseUrl, {
          session_id: sid,
          seq: 15,
          type: "SESSION_END",
          ts: tsAt(140),
          received_at: tsAt(140),
        });
        assert.equal(r15.body.decision, "ACK");
      }

      const st = stats(results.map((r) => r.ms));
      console.log(
        `PASS [2/4]: 50-req 5-session chaos burst + all 15 event types (wall=${wallMs.toFixed(1)}ms, avg=${st.avg}ms, max=${st.max}ms)`
      );
    }

    // 3. 6-Event Multi-Gap Drop + In-Flight Duplicate Burst + Late 409 STALE_SEQ
    {
      resetAllSessions();
      await timedPost(baseUrl, {
        session_id: "STRESS-GAP6",
        seq: 1,
        type: "SESSION_START",
        ts: tsAt(0),
        received_at: tsAt(0),
        config: {
          night_start: tsAt(0),
          night_end: "2026-12-11T04:00:00+06:00",
          hold_capacity_per_hour: 5,
          gap_timeout_ms: 400, // short enough to run fast, verifies O(1) multi-gap expiry
          accounts: [{ account_id: "A-1", customer_id: "C-1", balance: 20000 }],
          rules: { version: "G1", default: { decision: "APPROVE", reason: "NONE" }, rules: [] },
        },
      });

      // Drop seq=2..7 (6 consecutive dropped events!). Fire seq=8..15 + 10 dupes of seq=8 + 1 mismatch of seq=8
      const seq8Payload = makeTransfer("STRESS-GAP6", 8, tsAt(80), { amount: 1000 });
      const seq8Mismatch = makeTransfer("STRESS-GAP6", 8, tsAt(80), { amount: 1001 });

      const calls = [];
      for (let s = 8; s <= 15; s++) {
        calls.push(
          timedPost(
            baseUrl,
            s === 8 ? seq8Payload : makeTransfer("STRESS-GAP6", s, tsAt(s * 10), { amount: 1000 })
          ).then((r) => ({ tag: `seq-${s}`, ...r }))
        );
      }
      for (let d = 0; d < 10; d++) {
        calls.push(
          timedPost(baseUrl, seq8Payload).then((r) => ({ tag: `dupe-8-${d}`, ...r }))
        );
      }
      calls.push(
        timedPost(baseUrl, seq8Mismatch).then((r) => ({ tag: "mismatch-8", ...r }))
      );

      const wallStart = performance.now();
      const resList = await Promise.all(calls);
      const wallMs = performance.now() - wallStart;

      // Crucial check: 6 consecutive gaps must expire in ~1x gap_timeout_ms (400ms), NOT 6x (2400ms)!
      assert.ok(
        wallMs < 1100,
        `Multi-gap took ${wallMs.toFixed(1)}ms; expected ~400ms (must not multiply by 6 gaps!)`
      );

      const seq8Body = resList.find((r) => r.tag === "seq-8").body;
      assert.equal(seq8Body.balance_after, 19000);
      for (const dupe of resList.filter((r) => r.tag.startsWith("dupe-8-"))) {
        assert.equal(dupe.status, 200);
        assert.deepEqual(dupe.body, seq8Body);
      }
      const mis = resList.find((r) => r.tag === "mismatch-8");
      assert.equal(mis.status, 409);
      assert.equal(mis.body.error, "PAYLOAD_MISMATCH");

      // Late arrival of dropped seq=2..7 -> all 409 STALE_SEQ
      const lateResults = await Promise.all(
        [2, 3, 4, 5, 6, 7].map((s) =>
          timedPost(baseUrl, makeTransfer("STRESS-GAP6", s, tsAt(s * 10), { amount: 500 }))
        )
      );
      for (const lr of lateResults) {
        assert.equal(lr.status, 409);
        assert.equal(lr.body.error, "STALE_SEQ");
      }

      console.log(
        `PASS [3/4]: 6-event multi-gap drop + 10 in-flight dupes + mismatch + STALE_SEQ (wall=${wallMs.toFixed(1)}ms)`
      );
    }

    // 4. Rule Engine, Feature Window Boundary, Type Trap, Dhaka Clock & 400 Validation Matrix
    {
      resetAllSessions();
      const startEvt = {
        session_id: "EDGE-MATRIX",
        seq: 1,
        type: "SESSION_START",
        ts: "2026-12-10T22:00:00+06:00",
        received_at: "2026-12-10T22:00:00+06:00",
        config: {
          night_start: "2026-12-10T22:00:00+06:00",
          night_end: "2026-12-11T04:00:00+06:00",
          hold_capacity_per_hour: 1,
          gap_timeout_ms: 1500,
          accounts: [{ account_id: "A-1", customer_id: "C-1", balance: 100000 }],
          rules: {
            version: "E1",
            default: { decision: "APPROVE", reason: "NONE" },
            rules: [
              // Type trap: boolean vs number 1 -> MUST be false
              {
                id: "R-TRAP",
                priority: 1,
                enabled: true,
                text: "If whether the payee is new equals the number 1, then decline it as account takeover, and don't check any further rules.",
              },
              // Undefined window (15m failed logins) -> missing fact -> false
              {
                id: "R-UNDEF-WIN",
                priority: 2,
                enabled: true,
                text: "If the customer has failed to log in 1 or more times in the 15 minutes before this event, then decline it as account takeover, and don't check any further rules.",
              },
              // Missing fact wrapped in `not` -> true; tested via `it is not the case that` on non-existent fact?
              // Use explicit is_missing on event.memo, plus empty list not_in (always true)
              {
                id: "R-EMPTY-NOT-IN",
                priority: 3,
                enabled: true,
                text: "If the rail is none of an empty list of values, which is always true, and the memo contains any of these, ignoring case: \"নগদ\", \"bKash\", then hold it for the analysts as a social engineering scam, and keep checking the rest.",
              },
              // Priority tie-break test: priority 20, "R-10" < "R-2" < "R-A" < "R-a" by code-point
              {
                id: "R-2",
                priority: 20,
                enabled: true,
                text: "If the amount is 5000 Taka or more, then hold it for the analysts as mule activity, and keep checking the rest.",
              },
              {
                id: "R-10",
                priority: 20,
                enabled: true,
                text: "If the amount is 5000 Taka or more, then hold it for the analysts as card testing, and keep checking the rest.",
              },
              // Include-current vs non-include-current feature + exact window boundary
              {
                id: "R-INC-SUM",
                priority: 30,
                enabled: true,
                text: "If the total amount of outgoing payments (transfers, MFS cash-outs, card payments or bill payments) from the same account in the 30 minutes before this event, including this one, is 12000 Taka or more, then hold it for the analysts as dormant reactivation, and keep checking the rest.",
              },
            ],
          },
        },
      };

      const sr = await timedPost(baseUrl, startEvt);
      assert.equal(sr.status, 200);

      // 400 validation edge cases (invalid leap day 2026-02-29, missing counterparty.first_seen key) - must NOT consume seq=2
      const badDateRes = await timedPost(
        baseUrl,
        makeTransfer("EDGE-MATRIX", 2, "2026-02-29T22:05:00+06:00")
      );
      assert.equal(badDateRes.status, 400);
      assert.equal(badDateRes.body.error, "INVALID_FIELD");

      const badCp = makeTransfer("EDGE-MATRIX", 2, "2026-12-10T23:00:00+06:00");
      delete badCp.counterparty.first_seen;
      const missingKeyRes = await timedPost(baseUrl, badCp);
      assert.equal(missingKeyRes.status, 400);
      assert.equal(missingKeyRes.body.error, "MISSING_FIELD");

      // seq 2: transfer 6000 at 23:00:00 with extra unknown field + empty memo "" (present!)
      const r2 = await timedPost(
        baseUrl,
        makeTransfer("EDGE-MATRIX", 2, "2026-12-10T23:00:00+06:00", {
          amount: 6000,
          memo: "",
          extra_ignored_field: { hello: 123 },
        })
      );
      assert.equal(r2.status, 200);
      assert.equal(r2.body.decision, "HOLD");
      // R-10 evaluates before R-2 ("R-10" < "R-2" code-point!)
      assert.deepEqual(r2.body.matched_rules, ["R-10", "R-2"]);
      assert.deepEqual(r2.body.reason_codes, ["CARD_TESTING", "MULE_ACTIVITY"]);
      assert.equal(r2.body.facts["f.out_sum_30m_inc"], 6000);
      assert.equal(r2.body.facts["counterparty.is_new"], true);

      // seq 3: transfer 6000 at 23:30:00 (exactly 30m later -> inclusive window [23:00, 23:30] includes seq=2 -> 6000+6000=12000!)
      // Also hour 23 hold capacity (1) is already used by seq=2, so decision becomes APPROVE + HOLD_CAPACITY_EXCEEDED
      const r3 = await timedPost(
        baseUrl,
        makeTransfer("EDGE-MATRIX", 3, "2026-12-10T23:30:00+06:00", {
          amount: 6000,
          memo: "urgent নগদ payment",
        })
      );
      assert.equal(r3.status, 200);
      assert.equal(r3.body.decision, "APPROVE");
      assert.deepEqual(r3.body.reason_codes, ["HOLD_CAPACITY_EXCEEDED"]);
      assert.deepEqual(r3.body.matched_rules, ["R-EMPTY-NOT-IN", "R-10", "R-2", "R-INC-SUM"]);
      assert.equal(r3.body.facts["f.out_sum_30m_inc"], 12000);

      // seq 4: transfer 1000 at 00:00:00 next Dhaka hour with Bangla memo "নগদ" -> new hour capacity (1) allows HOLD!
      // Also seq 2 & seq 3 are >= 30m earlier (seq 2 is 60m ago, seq 3 is 30m ago -> only seq 3 is in 30m window = 6000+1000 = 7000)
      const r4 = await timedPost(
        baseUrl,
        makeTransfer("EDGE-MATRIX", 4, "2026-12-11T00:00:00+06:00", {
          amount: 1000,
          memo: "নগদ cash",
        })
      );
      assert.equal(r4.status, 200);
      assert.equal(r4.body.decision, "HOLD");
      assert.deepEqual(r4.body.matched_rules, ["R-EMPTY-NOT-IN"]);
      assert.deepEqual(r4.body.reason_codes, ["SOCIAL_ENGINEERING_SCAM"]);
      assert.equal(r4.body.facts["f.out_sum_30m_inc"], 7000);

      // seq 5: resolve seq 4 in hour 00 -> capacity in hour 00 MUST NOT come back (§10.3)!
      await timedPost(baseUrl, {
        session_id: "EDGE-MATRIX",
        seq: 5,
        type: "ANALYST_VERDICT",
        ts: "2026-12-11T00:05:00+06:00",
        received_at: "2026-12-11T00:05:00+06:00",
        ref_seq: 4,
        verdict: "LEGIT",
      });

      const r6 = await timedPost(
        baseUrl,
        makeTransfer("EDGE-MATRIX", 6, "2026-12-11T00:10:00+06:00", {
          amount: 1000,
          memo: "BKASH",
        })
      );
      assert.equal(r6.status, 200);
      assert.equal(r6.body.decision, "APPROVE");
      assert.deepEqual(r6.body.reason_codes, ["HOLD_CAPACITY_EXCEEDED"]);

      console.log(
        "PASS [4/4]: Type traps, undefined windows, Bangla/NFC, inclusive 30m boundary, Dhaka hour capacity, code-point tie-break, 400 validation"
      );
    }

    console.log("\nALL 50-REQUEST STRESS & EDGE-CASE TESTS PASSED!");
  } finally {
    server.close();
  }
}

runStressTests().catch((err) => {
  console.error("STRESS TEST FAILED:", err);
  process.exit(1);
});
