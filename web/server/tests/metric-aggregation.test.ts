/**
 * TAIL_AVG:<N> — the "average over the last N steps" metric aggregation.
 *
 * Covers the aggregation grammar (what the API accepts) and the shape of the
 * SQL each query helper issues for it, with ClickHouse stubbed. The numbers
 * themselves are checked against a real ClickHouse in metric-tail-avg.test.ts.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../lib/env', () => ({
  env: {
    CLICKHOUSE_URL: 'http://localhost:8123',
    CLICKHOUSE_USER: 'default',
    CLICKHOUSE_PASSWORD: 'test',
    NODE_ENV: 'test',
  },
}));

import type { clickhouse } from '../lib/clickhouse';
import { MAX_TAIL_WINDOW, metricAggregationSchema, parseTailWindow } from '../lib/metric-aggregation';
import {
  queryMetricFilteredRunIds,
  queryMetricSortedRunIds,
  queryMetricSummariesBatch,
  queryRunMetricValuesByLogName,
} from '../lib/queries/metric-summaries';
import { RunTableViewConfigSchema } from '../lib/run-table-view-types';

const ORG = 'org_tail_avg';
const PROJECT = 'tail-avg-project';

interface CapturedQuery {
  sql: string;
  params: Record<string, unknown>;
}

function fakeClickhouse(rows: unknown[] = []): { ch: typeof clickhouse; calls: CapturedQuery[] } {
  const calls: CapturedQuery[] = [];
  const ch = {
    query: vi.fn(async (sql: string, params: Record<string, unknown>) => {
      calls.push({ sql, params });
      return { json: async () => rows } as unknown;
    }),
  } as unknown as typeof clickhouse;
  return { ch, calls };
}

function countMatches(sql: string, pattern: RegExp): number {
  return sql.match(pattern)?.length ?? 0;
}

describe('parseTailWindow', () => {
  it('returns the window of a TAIL_AVG aggregation', () => {
    expect(parseTailWindow('TAIL_AVG:1')).toBe(1);
    expect(parseTailWindow('TAIL_AVG:1000')).toBe(1000);
    expect(parseTailWindow(`TAIL_AVG:${MAX_TAIL_WINDOW}`)).toBe(MAX_TAIL_WINDOW);
  });

  it('returns null for summary aggregations', () => {
    for (const agg of ['MIN', 'MAX', 'AVG', 'LAST', 'VARIANCE']) {
      expect(parseTailWindow(agg)).toBeNull();
    }
  });

  it('rejects windows that are zero, negative, fractional, padded or over the cap', () => {
    for (const agg of [
      'TAIL_AVG',
      'TAIL_AVG:',
      'TAIL_AVG:0',
      'TAIL_AVG:-5',
      'TAIL_AVG:1.5',
      'TAIL_AVG:1e3',
      'TAIL_AVG:0100',
      'TAIL_AVG: 100',
      `TAIL_AVG:${MAX_TAIL_WINDOW + 1}`,
      'tail_avg:100',
      'TAIL_AVG:100; DROP TABLE mlop_metrics',
    ]) {
      expect(parseTailWindow(agg), agg).toBeNull();
    }
  });
});

describe('metricAggregationSchema', () => {
  it('accepts every summary aggregation and a valid tail average', () => {
    for (const agg of ['MIN', 'MAX', 'AVG', 'LAST', 'VARIANCE', 'TAIL_AVG:1000']) {
      expect(metricAggregationSchema.parse(agg)).toBe(agg);
    }
  });

  it('rejects unknown aggregations and invalid windows', () => {
    for (const agg of ['MEDIAN', 'TAIL_AVG:0', 'TAIL_AVG:-1', `TAIL_AVG:${MAX_TAIL_WINDOW + 1}`, 'TAIL_AVG:abc', '']) {
      expect(metricAggregationSchema.safeParse(agg).success, agg).toBe(false);
    }
  });

  it('is accepted on saved table view columns and filters', () => {
    const parsed = RunTableViewConfigSchema.parse({
      version: 1,
      columns: [{ id: 'train/loss', source: 'metric', label: 'train/loss', aggregation: 'TAIL_AVG:1000' }],
      baseOverrides: {},
      filters: [
        { id: 'f1', field: 'train/loss', source: 'metric', dataType: 'number', operator: '<', values: [0.5], aggregation: 'TAIL_AVG:500' },
      ],
      sorting: [{ id: 'custom-metric-train/loss-TAIL_AVG:1000', desc: false }],
    });
    expect(parsed.columns[0].aggregation).toBe('TAIL_AVG:1000');
    expect(parsed.filters[0].aggregation).toBe('TAIL_AVG:500');
  });
});

describe('tail average SQL', () => {
  it('sort reads the deduped raw table, pruned and bounded by each run\'s max step', async () => {
    const { ch, calls } = fakeClickhouse();
    await queryMetricSortedRunIds(ch, {
      organizationId: ORG,
      projectName: PROJECT,
      sortLogName: 'train/loss',
      sortAggregation: 'TAIL_AVG:1000',
      sortDirection: 'ASC',
      limit: 10,
      offset: 0,
      candidateRunIds: [1, 2],
    });

    expect(calls).toHaveLength(1);
    const { sql, params } = calls[0];
    expect(sql).toMatch(/FROM mlop_metrics_v2 AS m FINAL/);
    expect(sql).toMatch(/avg\(m\.value\)/);
    expect(sql).toMatch(/isFinite\(m\.value\)/);
    // Primary-key pruning set + exact per-run window.
    expect(sql).toMatch(/\(m\.runId, intDiv\(m\.step, \{sort_window: UInt64\}\)\) IN/);
    expect(sql).toMatch(/m\.step \+ \{sort_window: UInt64\} > b\.maxStep/);
    expect(sql).toMatch(/m\.step <= b\.maxStep/);
    expect(sql).toMatch(/ORDER BY sort_value ASC/);
    // Tenant-scoped on the raw table and on both reads of the summary table.
    expect(countMatches(sql, /tenantId = \{tenantId: String\}/g)).toBe(3);
    expect(countMatches(sql, /runId IN \(\{candidateRunIds: Array\(UInt64\)\}\)/g)).toBe(2);
    expect(params).toMatchObject({
      tenantId: ORG,
      projectName: PROJECT,
      sortLogName: 'train/loss',
      sort_window: 1000,
      sort_logGroup: 'train',
      candidateRunIds: [1, 2],
    });
  });

  it('uses an empty logGroup for an un-namespaced metric', async () => {
    const { ch, calls } = fakeClickhouse();
    await queryRunMetricValuesByLogName(ch, {
      organizationId: ORG,
      projectName: PROJECT,
      logName: 'loss',
      aggregation: 'TAIL_AVG:50',
    });
    expect(calls[0].params).toMatchObject({ value_window: 50, value_logGroup: '' });
    expect(calls[0].sql).toMatch(/FROM mlop_metrics_v2 AS m FINAL/);
  });

  it('summary aggregations still read only the summary table', async () => {
    const { ch, calls } = fakeClickhouse();
    await queryMetricSortedRunIds(ch, {
      organizationId: ORG,
      projectName: PROJECT,
      sortLogName: 'train/loss',
      sortAggregation: 'MIN',
      sortDirection: 'DESC',
      limit: 10,
      offset: 0,
    });
    expect(calls[0].sql).toMatch(/min\(min_value\) AS value/);
    expect(calls[0].sql).toMatch(/FROM mlop_metric_summaries_v2 FINAL/);
    expect(calls[0].sql).not.toMatch(/mlop_metrics_v2/);
  });

  it('filters combine a tail average and a summary aggregation, each with its own params', async () => {
    const { ch, calls } = fakeClickhouse();
    await queryMetricFilteredRunIds(ch, {
      organizationId: ORG,
      projectName: PROJECT,
      metricFilters: [
        { logName: 'train/loss', aggregation: 'TAIL_AVG:200', operator: '<', values: [0.5] },
        { logName: 'eval/acc', aggregation: 'MAX', operator: '>', values: [0.9] },
      ],
    });
    const { sql, params } = calls[0];
    expect(sql).toMatch(/INTERSECT/);
    expect(sql).toMatch(/WHERE value < \{mf_0_v0: Float64\}/);
    expect(sql).toMatch(/WHERE value > \{mf_1_v0: Float64\}/);
    expect(params).toMatchObject({
      mf_logName_0: 'train/loss',
      mf_0_window: 200,
      mf_0_logGroup: 'train',
      mf_0_v0: 0.5,
      mf_logName_1: 'eval/acc',
      mf_1_v0: 0.9,
    });
    expect(params).not.toHaveProperty('mf_1_window');
  });

  it('batch issues one raw query per (metric, window) and keys results by the full aggregation', async () => {
    const { ch, calls } = fakeClickhouse([{ runId: '7', value: 0.25 }]);
    const result = await queryMetricSummariesBatch(ch, {
      organizationId: ORG,
      projectName: PROJECT,
      metrics: [
        { logName: 'train/loss', aggregation: 'TAIL_AVG:100' },
        { logName: 'train/loss', aggregation: 'TAIL_AVG:100' },
        { logName: 'train/loss', aggregation: 'TAIL_AVG:1000' },
      ],
      runIds: [7],
    });
    // No summary aggregation requested → no summary-table query.
    expect(calls).toHaveLength(2);
    expect(calls.map((c) => c.params.tail_window).sort()).toEqual([100, 1000]);
    for (const call of calls) {
      expect(call.sql).toMatch(/FROM mlop_metrics_v2 AS m FINAL/);
      expect(call.params.runIds).toEqual([7]);
    }
    expect(result.get(7)?.get('train/loss|TAIL_AVG:100')).toBe(0.25);
    expect(result.get(7)?.get('train/loss|TAIL_AVG:1000')).toBe(0.25);
  });

  it('batch merges tail averages with summary aggregations for the same run', async () => {
    const calls: CapturedQuery[] = [];
    const ch = {
      query: vi.fn(async (sql: string, params: Record<string, unknown>) => {
        calls.push({ sql, params });
        const rows = sql.includes('mlop_metrics_v2')
          ? [{ runId: '7', value: 0.25 }]
          : [{ runId: '7', metric_name: 'train/loss', min_val: 0.1, max_val: 9, avg_val: 2, last_val: 0.3, var_val: 1 }];
        return { json: async () => rows } as unknown;
      }),
    } as unknown as typeof clickhouse;

    const result = await queryMetricSummariesBatch(ch, {
      organizationId: ORG,
      projectName: PROJECT,
      metrics: [
        { logName: 'train/loss', aggregation: 'LAST' },
        { logName: 'train/loss', aggregation: 'TAIL_AVG:100' },
      ],
      runIds: [7],
    });
    expect(calls).toHaveLength(2);
    expect(Object.fromEntries(result.get(7)!)).toEqual({
      'train/loss|LAST': 0.3,
      'train/loss|TAIL_AVG:100': 0.25,
    });
  });
});
