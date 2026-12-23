// Runs under Node >= 22.18 (`node --test packages/risk/*.test.ts`) and Deno (`deno test`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { agentEquity, manualFloatingPnl, nonAgentChange, shiftBaselines } from "./drawdown-baseline.ts";

const AGENT = new Set(["111"]);
const start = { time: "2026-12-23T00:00:00.000Z", ids: [] as string[] };

test("nonAgentChange: manual trades and balance operations move the baseline, agent deals do not", () => {
  const deals = [
    { id: "a", type: "DEAL_TYPE_SELL", positionId: "111", profit: -4.2, swap: -0.1, commission: 0, time: "2026-12-23T01:00:00Z" },
    { id: "m", type: "DEAL_TYPE_SELL", positionId: "646769709", profit: 71.26, swap: 0, commission: 0, time: "2026-12-23T01:30:00Z" },
    { id: "w", type: "DEAL_TYPE_BALANCE", profit: -50, time: "2026-12-23T01:45:00Z" },
  ];
  const r = nonAgentChange(deals, AGENT, start);
  assert.equal(r.agent, -4.3);
  assert.equal(r.manual, 71.26);
  assert.equal(r.balanceOps, -50);
  assert.equal(r.shift, 21.26);
  assert.deepEqual(r.cursor, { time: "2026-12-23T01:45:00.000Z", ids: ["w"] });
});

test("nonAgentChange: a deal is counted once across passes", () => {
  const deals = [
    { id: "m1", type: "DEAL_TYPE_BUY", positionId: "9", profit: 10, time: "2026-12-23T02:00:00Z" },
    { id: "m2", type: "DEAL_TYPE_BUY", positionId: "8", profit: 5, time: "2026-12-23T02:00:00Z" },
  ];
  const first = nonAgentChange(deals.slice(0, 1), AGENT, start);
  assert.equal(first.shift, 10);
  // The next window starts at the cursor time and returns both deals again.
  const second = nonAgentChange(deals, AGENT, first.cursor);
  assert.equal(second.shift, 5);
  assert.deepEqual([...second.cursor.ids].sort(), ["m1", "m2"]);
  // Nothing new: no shift, cursor unchanged.
  const third = nonAgentChange(deals, AGENT, second.cursor);
  assert.equal(third.shift, 0);
  assert.equal(third.cursor.time, second.cursor.time);
});

test("shiftBaselines: manual profit and a withdrawal are neither a new high nor drawdown", () => {
  // 22 Dec: baselines 583.08; manual profit +71.26 lifts capital to 654.34.
  assert.deepEqual(shiftBaselines({ dailyStart: 583.08, hwm: 583.08 }, 71.26, 654.34), { dailyStart: 654.34, hwm: 654.34 });
  // An agent loss of 10 with no manual activity still counts: baselines stay, capital falls.
  assert.deepEqual(shiftBaselines({ dailyStart: 654.34, hwm: 654.34 }, 0, 644.34), { dailyStart: 654.34, hwm: 654.34 });
  // A withdrawal of 100 moves both baselines down with the capital.
  assert.deepEqual(shiftBaselines({ dailyStart: 654.34, hwm: 660 }, -100, 554.34), { dailyStart: 554.34, hwm: 560 });
  // An agent profit raises the high-water mark.
  assert.deepEqual(shiftBaselines({ dailyStart: 654.34, hwm: 654.34 }, 0, 664.34), { dailyStart: 654.34, hwm: 664.34 });
  // A baseline can never go to zero or below.
  assert.deepEqual(shiftBaselines({ dailyStart: 50, hwm: 60 }, -100, 10), { dailyStart: 10, hwm: 10 });
});

test("manualFloatingPnl and agentEquity leave out only positions the platform did not open", () => {
  const positions = [
    { id: "111", profit: -3, swap: 0 },
    { id: "647465465", profit: -30, swap: -0.5 },
  ];
  assert.equal(manualFloatingPnl(positions, AGENT), -30.5);
  assert.equal(agentEquity(623.84, -30.5), 654.34);
  // Unknown profit on a manual position: use raw equity.
  assert.equal(manualFloatingPnl([{ id: "5", profit: null }], AGENT), null);
  assert.equal(agentEquity(623.84, null), 623.84);
  // A manual position in profit does not inflate the agents' equity.
  assert.equal(agentEquity(700, 45.66), 654.34);
});
