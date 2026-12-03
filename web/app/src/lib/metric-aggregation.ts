/**
 * Metric aggregations for runs-table columns, sorts and filters.
 * Mirrors `web/server/lib/metric-aggregation.ts`.
 */

/** Aggregations served from the pre-computed per-run summary row. */
export type SummaryAggregation = "MIN" | "MAX" | "AVG" | "LAST" | "VARIANCE";

/** Mean of the metric over its last N steps. N is part of the aggregation's identity. */
export type TailAvgAggregation = `TAIL_AVG:${number}`;

export type MetricAggregation = SummaryAggregation | TailAvgAggregation;

export const DEFAULT_TAIL_WINDOW = 1000;
export const MAX_TAIL_WINDOW = 100_000;

/** Summary aggregations in the order the column and filter pickers list them. */
export const SUMMARY_AGGREGATION_OPTIONS: { value: SummaryAggregation; label: string }[] = [
  { value: "LAST", label: "Last" },
  { value: "MIN", label: "Min" },
  { value: "MAX", label: "Max" },
  { value: "AVG", label: "Avg" },
  { value: "VARIANCE", label: "Variance" },
];

const SUMMARY_AGGREGATIONS: ReadonlySet<string> = new Set(SUMMARY_AGGREGATION_OPTIONS.map((o) => o.value));
const TAIL_AVG_PATTERN = /^TAIL_AVG:([1-9]\d*)$/;

export function isValidTailWindow(window: number): boolean {
  return Number.isInteger(window) && window >= 1 && window <= MAX_TAIL_WINDOW;
}

export function tailAvgAggregation(window: number): TailAvgAggregation {
  return `TAIL_AVG:${window}`;
}

/** Window N of a `TAIL_AVG:<N>` aggregation, or null for anything else. */
export function parseTailWindow(aggregation: string): number | null {
  const match = TAIL_AVG_PATTERN.exec(aggregation);
  if (!match) {
    return null;
  }
  const window = Number(match[1]);
  return isValidTailWindow(window) ? window : null;
}

export function isMetricAggregation(value: string): value is MetricAggregation {
  return SUMMARY_AGGREGATIONS.has(value) || parseTailWindow(value) !== null;
}

/** Text shown for an aggregation in column headers and filter chips. */
export function formatAggregation(aggregation: string): string {
  const window = parseTailWindow(aggregation);
  return window === null ? aggregation : `tail avg ${window}`;
}
