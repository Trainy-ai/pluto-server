import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import userEvent from "@testing-library/user-event";
import { ColumnPicker } from "../column-picker";
import type { ColumnConfig } from "../../../~hooks/use-column-config";

// cmdk and Radix popovers rely on browser APIs jsdom does not implement.
beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  Element.prototype.scrollIntoView ??= () => {};
});

afterEach(cleanup);

function renderPicker(columns: ColumnConfig[] = []) {
  const onColumnToggle = vi.fn();
  render(
    <ColumnPicker
      columns={columns}
      configKeys={[]}
      systemMetadataKeys={[]}
      metricNames={["train/loss"]}
      onColumnToggle={onColumnToggle}
      onClearColumns={() => {}}
    />,
  );
  return { onColumnToggle };
}

async function openTailOption() {
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: /columns/i }));
  await user.click(await screen.findByText("train/loss"));
  const option = await screen.findByTestId("tail-avg-option");
  return { user, option };
}

describe("ColumnPicker — tail average", () => {
  it("adds a tail-average column with the typed window", async () => {
    const { onColumnToggle } = renderPicker();
    const { user, option } = await openTailOption();

    const input = within(option).getByRole("spinbutton");
    expect(input).toHaveValue(1000);
    await user.clear(input);
    await user.type(input, "250");
    // Typing digits must reach the input, not the surrounding command list.
    expect(input).toHaveValue(250);
    expect(screen.getByTestId("tail-avg-option")).toBeInTheDocument();

    await user.click(within(option).getByRole("button", { name: "Add" }));
    expect(onColumnToggle).toHaveBeenCalledTimes(1);
    expect(onColumnToggle).toHaveBeenCalledWith({
      id: "train/loss",
      source: "metric",
      label: "train/loss (tail avg 250)",
      aggregation: "TAIL_AVG:250",
    });
  });

  it("submits on Enter", async () => {
    const { onColumnToggle } = renderPicker();
    const { option } = await openTailOption();
    fireEvent.keyDown(within(option).getByRole("spinbutton"), { key: "Enter" });
    expect(onColumnToggle).toHaveBeenCalledWith(expect.objectContaining({ aggregation: "TAIL_AVG:1000" }));
  });

  it("submits when Enter is pressed on the focused Add button", async () => {
    const { onColumnToggle } = renderPicker();
    const { user, option } = await openTailOption();
    within(option).getByRole("button", { name: "Add" }).focus();
    // The command list must not swallow Enter and select its highlighted item.
    await user.keyboard("{Enter}");
    expect(onColumnToggle).toHaveBeenCalledTimes(1);
    expect(onColumnToggle).toHaveBeenCalledWith(expect.objectContaining({ aggregation: "TAIL_AVG:1000" }));
  });

  it("rejects windows outside 1..100000", async () => {
    const { onColumnToggle } = renderPicker();
    const { user, option } = await openTailOption();
    const input = within(option).getByRole("spinbutton");
    const add = within(option).getByRole("button", { name: "Add" });

    for (const bad of ["0", "100001", "1.5"]) {
      await user.clear(input);
      await user.type(input, bad);
      expect(add, bad).toBeDisabled();
    }
    await user.clear(input);
    expect(add).toBeDisabled();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onColumnToggle).not.toHaveBeenCalled();
  });

  it("lists an existing tail column as selected and does not toggle it off when re-added", async () => {
    const existing: ColumnConfig = {
      id: "train/loss",
      source: "metric",
      label: "train/loss (tail avg 1000)",
      aggregation: "TAIL_AVG:1000",
    };
    const { onColumnToggle } = renderPicker([existing]);
    const { user, option } = await openTailOption();

    const selectedRow = screen.getByText("Tail avg (last 1000 steps)");
    // Re-adding the same window is a no-op (onColumnToggle would remove it).
    await user.click(within(option).getByRole("button", { name: "Add" }));
    expect(onColumnToggle).not.toHaveBeenCalled();

    // Clicking the listed column removes it.
    await user.click(selectedRow);
    expect(onColumnToggle).toHaveBeenCalledWith(expect.objectContaining({ aggregation: "TAIL_AVG:1000" }));
  });
});
