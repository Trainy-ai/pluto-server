import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  DEFAULT_TAIL_WINDOW,
  MAX_TAIL_WINDOW,
  isValidTailWindow,
  tailAvgAggregation,
  type TailAvgAggregation,
} from "@/lib/metric-aggregation";

interface TailAvgOptionProps {
  metricName: string;
  /** Label of the confirm button, e.g. "Add" (column) or "Filter". */
  actionLabel: string;
  onSubmit: (aggregation: TailAvgAggregation) => void;
}

/**
 * "Tail avg, last [N] steps" row for the metric aggregation lists in the
 * column and filter pickers — the one aggregation that takes a parameter.
 */
export function TailAvgOption({ metricName, actionLabel, onSubmit }: TailAvgOptionProps) {
  const [text, setText] = useState(String(DEFAULT_TAIL_WINDOW));
  const isValid = /^\d+$/.test(text) && isValidTailWindow(Number(text));

  const submit = () => {
    if (isValid) {
      onSubmit(tailAvgAggregation(Number(text)));
    }
  };

  return (
    <div className="flex h-8 items-center gap-1.5 px-2 text-xs" data-testid="tail-avg-option">
      <span className="shrink-0">Tail avg, last</span>
      <Input
        type="number"
        min={1}
        max={MAX_TAIL_WINDOW}
        step={1}
        value={text}
        aria-label={`Tail average window for ${metricName}`}
        aria-invalid={!isValid}
        title={`Number of final steps to average (1 to ${MAX_TAIL_WINDOW.toLocaleString()})`}
        className="h-6 w-20 px-1.5 text-xs md:text-xs"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          // Keep typing, arrows and Enter out of the surrounding command list.
          e.stopPropagation();
          if (e.key === "Enter") {
            e.preventDefault();
            submit();
          }
        }}
      />
      <span className="shrink-0">steps</span>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="ml-auto h-6 px-2 text-xs"
        disabled={!isValid}
        // Enter on the focused button must activate it, not the command list's highlighted item.
        onKeyDown={(e) => e.stopPropagation()}
        onClick={submit}
      >
        {actionLabel}
      </Button>
    </div>
  );
}
