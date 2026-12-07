import { describe, expect, test } from "bun:test";
import { act, useState } from "react";
import { ContextMenu, MenuItem, menuPointAnchor } from "@/components/ui/menu";
import { pressKey, render, waitFor } from "./helpers/dom";

const activeID = () =>
  document.activeElement instanceof HTMLElement
    ? (document.activeElement.dataset.testid ?? null)
    : null;

async function renderMenu(allDisabled = false) {
  function Harness() {
    const [open, setOpen] = useState(true);
    const props = {
      open,
      onOpenChange: setOpen,
      anchor: menuPointAnchor(12, 18),
      testID: "menu-contract",
      ariaLabel: "菜单契约",
    };
    return (
      <ContextMenu {...props}>
        <MenuItem testID="first-item" disabled>
          第一项
        </MenuItem>
        <MenuItem testID="second-item" disabled={allDisabled}>
          第二项
        </MenuItem>
        <MenuItem testID="third-item" disabled={allDisabled}>
          第三项
        </MenuItem>
      </ContextMenu>
    );
  }
  const view = await render(<Harness />);
  const expected = allDisabled ? "menu-contract" : "second-item";
  await waitFor(
    () => Boolean(view.queryTestID("menu-contract")) && activeID() === expected,
    "focus",
  );
  return view;
}

describe("shared menu contract", () => {
  test("skips disabled items during keyboard navigation", async () => {
    const view = await renderMenu();
    await act(async () => view.byTestID("second-item").focus());
    await pressKey(view.byTestID("second-item"), "ArrowDown");
    await waitFor(() => activeID() === "third-item", "ArrowDown");
    await pressKey(view.byTestID("third-item"), "ArrowUp");
    await waitFor(() => activeID() === "second-item", "ArrowUp");
  });

  test("keeps focus on the menu when every item is disabled and Escape closes it", async () => {
    const view = await renderMenu(true);
    expect(document.activeElement).toBe(view.byTestID("menu-contract"));
    await pressKey(document.activeElement!, "Escape");
    await waitFor(() => view.queryTestID("menu-contract") === null, "menu closed");
  });
});
