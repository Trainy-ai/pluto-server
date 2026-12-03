import { z } from "zod";

/** Aggregations served from the pre-computed `mlop_metric_summaries_v2` row. */
export const SUMMARY_AGGREGATIONS = ["MIN", "MAX", "AVG", "LAST", "VARIANCE"] as const;
export type SummaryAggregation = (typeof SUMMARY_AGGREGATIONS)[number];

/**
 * Mean of a metric over its last N steps, i.e. steps in `(maxStep - N, maxStep]`.
 * N rides inside the aggregation string so it is part of the column / sort /
 * filter identity everywhere an aggregation already is (`"<logName>|<AGG>"`
 * keys, saved table views) without a second field to thread through.
 */
export type TailAvgAggregation = `TAIL_AVG:${number}`;

export type MetricAggregation = SummaryAggregation | TailAvgAggregation;

/** Upper bound on N: caps the raw rows one tail-average column can read per run. */
export const MAX_TAIL_WINDOW = 100_000;

const TAIL_AVG_PATTERN = /^TAIL_AVG:([1-9]\d*)$/;

/** Window N of a `TAIL_AVG:<N>` aggregation, or null for anything else. */
export function parseTailWindow(aggregation: string): number | null {
  const match = TAIL_AVG_PATTERN.exec(aggregation);
  if (!match) {
    return null;
  }
  const window = Number(match[1]);
  return window <= MAX_TAIL_WINDOW ? window : null;
}

export const metricAggregationSchema = z.union([
  z.enum(SUMMARY_AGGREGATIONS),
  z
    .templateLiteral(["TAIL_AVG:", z.number().int()])
    .refine((value) => parseTailWindow(value) !== null, {
      message: `TAIL_AVG window must be an integer between 1 and ${MAX_TAIL_WINDOW}`,
    }),
]);
