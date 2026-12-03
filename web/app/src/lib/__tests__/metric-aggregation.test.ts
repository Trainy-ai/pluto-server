import { describe, expect, it } from "vitest";
import {
  MAX_TAIL_WINDOW,
  formatAggregation,
  isMetricAggregation,
  isValidTailWindow,
  parseTailWindow,
  tailAvgAggregation,
} from "../metric-aggregation";

describe("metric-aggregation", () => {
  it("round-trips a tail window through the aggregation string", () => {
    expect(tailAvgAggregation(1000)).toBe("TAIL_AVG:1000");
    expect(parseTailWindow(tailAvgAggregation(250))).toBe(250);
  });

  it("parses only canonical in-range tail windows", () => {
    expect(parseTailWindow(`TAIL_AVG:${MAX_TAIL_WINDOW}`)).toBe(MAX_TAIL_WINDOW);
    for (const agg of ["LAST", "TAIL_AVG", "TAIL_AVG:0", "TAIL_AVG:-1", "TAIL_AVG:1.5", "TAIL_AVG:010", `TAIL_AVG:${MAX_TAIL_WINDOW + 1}`]) {
      expect(parseTailWindow(agg), agg).toBeNull();
    }
  });

  it("validates windows typed by the user", () => {
    expect(isValidTailWindow(1)).toBe(true);
    expect(isValidTailWindow(MAX_TAIL_WINDOW)).toBe(true);
    for (const window of [0, -5, 1.5, MAX_TAIL_WINDOW + 1, Number.NaN]) {
      expect(isValidTailWindow(window), String(window)).toBe(false);
    }
  });

  it("recognises summary and tail aggregations, nothing else", () => {
    for (const agg of ["MIN", "MAX", "AVG", "LAST", "VARIANCE", "TAIL_AVG:1000"]) {
      expect(isMetricAggregation(agg), agg).toBe(true);
    }
    for (const agg of ["MEDIAN", "last", "TAIL_AVG:0", ""]) {
      expect(isMetricAggregation(agg), agg).toBe(false);
    }
  });

  it("formats labels", () => {
    expect(formatAggregation("LAST")).toBe("LAST");
    expect(formatAggregation("TAIL_AVG:1000")).toBe("tail avg 1000");
  });
});
