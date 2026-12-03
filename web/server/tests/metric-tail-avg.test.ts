/**
 * TAIL_AVG:<N> against a real ClickHouse — the numbers behind the runs-table
 * "average over the last N steps" column, its sort and its filter.
 *
 * Two runs reproduce the case the aggregation exists for:
 *
 *   noisy  — converges at step 100, then alternates 0.5 / 1.5 (mean 1.0)
 *   steady — converges at step 100, then holds 0.8
 *
 * MIN ranks `noisy` first (0.5 < 0.8) even though `steady` ends lower; the
 * tail average ranks `steady` first. Whole-run AVG can't tell them apart
 * from the pre-convergence plateau either.
 *
 * Inserts go through `mlop_metrics`; the mirror MV propagates to
 * `mlop_metrics_v2` synchronously. The summary rows the tail window is
 * anchored on are written directly (same SELECT as the refresh MV) so the
 * test doesn't wait on the 5-minute refresh.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { createClient, type ClickHouseClient } from "@clickhouse/client-web";
import { clickhouse } from "../lib/clickhouse";
import {
  queryMetricFilteredRunIds,
  queryMetricSortedRunIds,
  queryMetricSummariesBatch,
  queryRunMetricValuesByLogName,
} from "../lib/queries/metric-summaries";

const TEST_ORG_SLUG = process.env.TEST_ORG_SLUG || "smoke-test-org";
const TEST_PROJECT_NAME = process.env.TEST_PROJECT_NAME || "smoke-test-project";
const LOG_NAME = "tailavg/loss";
const LOG_GROUP = "tailavg";
const STEPS = 200;
const RUN_NAMES = { noisy: "tail-avg-noisy", steady: "tail-avg-steady", short: "tail-avg-short" } as const;

const prisma = new PrismaClient();
let rawCh: ClickHouseClient | null = null;
let orgId = "";
const runIds: Record<keyof typeof RUN_NAMES, number> = { noisy: 0, steady: 0, short: 0 };
let fixturesAvailable = false;

interface MetricRow {
  tenantId: string;
  projectName: string;
  runId: number;
  logGroup: string;
  logName: string;
  time: string;
  step: number;
  value: number;
}

function row(runId: number, step: number, value: number, time = "2026-05-01 00:00:10.000"): MetricRow {
  return { tenantId: orgId, projectName: TEST_PROJECT_NAME, runId, logGroup: LOG_GROUP, logName: LOG_NAME, time, step, value };
}

function noisyValue(step: number): number {
  if (step < 100) return 10;
  return step % 2 === 0 ? 0.5 : 1.5;
}

function steadyValue(step: number): number {
  return step < 100 ? 10 : 0.8;
}

async function findOrCreateRun(projectId: bigint, name: string): Promise<number | null> {
  const existing = await prisma.runs.findFirst({
    where: { projectId, organizationId: orgId, name },
    select: { id: true },
  });
  if (existing) return Number(existing.id);
  const apiKey = await prisma.apiKey.findFirst({ where: { organizationId: orgId } });
  const user = await prisma.user.findFirst();
  if (!apiKey || !user) return null;
  const created = await prisma.runs.create({
    data: {
      name,
      organizationId: orgId,
      projectId,
      createdById: user.id,
      creatorApiKeyId: apiKey.id,
      status: "COMPLETED",
    },
    select: { id: true },
  });
  return Number(created.id);
}

beforeAll(async () => {
  try {
    if (!process.env.CLICKHOUSE_URL) {
      console.log("[tail-avg] CLICKHOUSE_URL not set — skipping");
      return;
    }
    rawCh = createClient({
      url: process.env.CLICKHOUSE_URL,
      username: process.env.CLICKHOUSE_USER || "default",
      password: process.env.CLICKHOUSE_PASSWORD || "",
    });

    const org = await prisma.organization.findUnique({ where: { slug: TEST_ORG_SLUG } });
    if (!org) {
      console.log("[tail-avg] Org missing — skipping (run setup.ts first)");
      return;
    }
    orgId = org.id;
    const project = await prisma.projects.findUnique({
      where: { organizationId_name: { organizationId: org.id, name: TEST_PROJECT_NAME } },
      select: { id: true },
    });
    if (!project) return;

    for (const key of Object.keys(RUN_NAMES) as (keyof typeof RUN_NAMES)[]) {
      const id = await findOrCreateRun(project.id, RUN_NAMES[key]);
      if (id === null) {
        console.log("[tail-avg] No apiKey/user available — skipping");
        return;
      }
      runIds[key] = id;
    }
    const ids = Object.values(runIds);

    // Deterministic across re-runs: the mirror MV doesn't propagate DELETEs.
    const where = `tenantId = '${orgId}' AND projectName = '${TEST_PROJECT_NAME}' AND runId IN (${ids.join(",")}) AND logName = '${LOG_NAME}'`;
    for (const table of ["mlop_metrics", "mlop_metrics_v2", "mlop_metric_summaries_v2"]) {
      await rawCh.command({ query: `ALTER TABLE ${table} DELETE WHERE ${where} SETTINGS mutations_sync = 2` });
    }

    const values: MetricRow[] = [];
    for (let step = 0; step < STEPS; step++) {
      values.push(row(runIds.noisy, step, noisyValue(step)));
      values.push(row(runIds.steady, step, steadyValue(step)));
    }
    for (let step = 0; step < 30; step++) {
      values.push(row(runIds.short, step, 3));
    }
    // A step re-logged by a resumed run: this earlier write must lose to the
    // one above (ReplacingMergeTree keeps the latest `time`), or it would
    // drag the noisy run's tail average from 1.0 to ~1000.
    values.push(row(runIds.noisy, 150, 100000, "2026-05-01 00:00:00.000"));
    await rawCh.insert({ table: "mlop_metrics", values, format: "JSONEachRow" });

    await rawCh.command({
      query: `
        INSERT INTO mlop_metric_summaries_v2
          (tenantId, projectName, runId, logName, min_value, max_value, sum_value, count_value,
           last_value, sum_sq_value, min_step, max_step, version_at_compute)
        SELECT
          tenantId, projectName, runId, logName,
          minIf(value, isFinite(value)), maxIf(value, isFinite(value)), sumIf(value, isFinite(value)),
          toUInt64(countIf(isFinite(value))), argMaxStateIf(value, step, isFinite(value)),
          sumIf(value * value, isFinite(value)), min(step), max(step),
          toUInt64(toUnixTimestamp64Milli(now64(3)))
        FROM mlop_metrics_v2 FINAL
        WHERE ${where}
        GROUP BY tenantId, projectName, runId, logName
      `,
    });

    fixturesAvailable = true;
  } catch (e) {
    // Missing prerequisites return early above and skip; a failure once they
    // are present must fail the suite rather than skip every test.
    console.log("[tail-avg] Fixture bootstrap failed:", e);
    throw e;
  }
});

afterAll(async () => {
  await rawCh?.close();
  await prisma.$disconnect();
});

function scope() {
  return { organizationId: orgId, projectName: TEST_PROJECT_NAME };
}

async function sortedIds(sortAggregation: Parameters<typeof queryMetricSortedRunIds>[1]["sortAggregation"]) {
  const rows = await queryMetricSortedRunIds(clickhouse, {
    ...scope(),
    sortLogName: LOG_NAME,
    sortAggregation,
    sortDirection: "ASC",
    limit: 10,
    offset: 0,
    candidateRunIds: [runIds.noisy, runIds.steady],
  });
  return rows.map((r) => Number(r.runId));
}

describe("TAIL_AVG metric aggregation (ClickHouse)", () => {
  it("TA.1 — averages the last N steps, deduped", async ({ skip }) => {
    if (!fixturesAvailable) skip();
    const result = await queryMetricSummariesBatch(clickhouse, {
      ...scope(),
      metrics: [
        { logName: LOG_NAME, aggregation: "TAIL_AVG:100" },
        { logName: LOG_NAME, aggregation: "MIN" },
      ],
      runIds: [runIds.noisy, runIds.steady],
    });
    const noisy = result.get(runIds.noisy)!;
    const steady = result.get(runIds.steady)!;
    expect(noisy.get(`${LOG_NAME}|TAIL_AVG:100`)).toBeCloseTo(1.0, 9);
    expect(steady.get(`${LOG_NAME}|TAIL_AVG:100`)).toBeCloseTo(0.8, 9);
    expect(noisy.get(`${LOG_NAME}|MIN`)).toBe(0.5);
    expect(steady.get(`${LOG_NAME}|MIN`)).toBe(0.8);
  });

  it("TA.2 — a window that is not aligned to the run's last step still covers N steps", async ({ skip }) => {
    if (!fixturesAvailable) skip();
    // Steps (49, 199]: 50 pre-convergence steps at 10, then 100 at 0.8.
    const values = await queryRunMetricValuesByLogName(clickhouse, {
      ...scope(),
      logName: LOG_NAME,
      aggregation: "TAIL_AVG:150",
      candidateRunIds: [runIds.steady],
    });
    expect(values).toHaveLength(1);
    expect(Number(values[0].value)).toBeCloseTo((50 * 10 + 100 * 0.8) / 150, 9);
  });

  it("TA.3 — a run shorter than N averages what it has", async ({ skip }) => {
    if (!fixturesAvailable) skip();
    const result = await queryMetricSummariesBatch(clickhouse, {
      ...scope(),
      metrics: [{ logName: LOG_NAME, aggregation: "TAIL_AVG:1000" }],
      runIds: [runIds.short, runIds.steady],
    });
    expect(result.get(runIds.short)!.get(`${LOG_NAME}|TAIL_AVG:1000`)).toBe(3);
    // Whole run: 100 steps at 10, 100 at 0.8.
    expect(result.get(runIds.steady)!.get(`${LOG_NAME}|TAIL_AVG:1000`)).toBeCloseTo(5.4, 9);
  });

  it("TA.4 — sorting by tail average ranks the steadier run first; MIN does not", async ({ skip }) => {
    if (!fixturesAvailable) skip();
    expect(await sortedIds("MIN")).toEqual([runIds.noisy, runIds.steady]);
    expect(await sortedIds("TAIL_AVG:100")).toEqual([runIds.steady, runIds.noisy]);
  });

  it("TA.5 — filtering on tail average", async ({ skip }) => {
    if (!fixturesAvailable) skip();
    const candidateRunIds = Object.values(runIds);
    const below = await queryMetricFilteredRunIds(clickhouse, {
      ...scope(),
      metricFilters: [{ logName: LOG_NAME, aggregation: "TAIL_AVG:100", operator: "<", values: [0.9] }],
      candidateRunIds,
    });
    expect(below.map(Number)).toEqual([runIds.steady]);

    // Sort + filter in one query, mixing a tail average with a summary aggregation.
    const rows = await queryMetricSortedRunIds(clickhouse, {
      ...scope(),
      sortLogName: LOG_NAME,
      sortAggregation: "TAIL_AVG:100",
      sortDirection: "DESC",
      limit: 10,
      offset: 0,
      candidateRunIds,
      metricFilters: [
        { logName: LOG_NAME, aggregation: "TAIL_AVG:100", operator: "<", values: [2] },
        { logName: LOG_NAME, aggregation: "MAX", operator: ">", values: [5] },
      ],
    });
    expect(rows.map((r) => Number(r.runId))).toEqual([runIds.noisy, runIds.steady]);
  });
});
