import { render, fireEvent, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { SupportEntry } from "./SupportEntry";
import { SupportClient, type Stage } from "./support";

function setup(staff: boolean, stage: Stage, active: boolean) {
  const client = new SupportClient("test", staff, vi.fn());
  const snapshot = { ...client.read(), stage, room: "room" };
  vi.spyOn(client, "read").mockReturnValue(snapshot);
  const end = vi.spyOn(client, "end").mockImplementation(() => {});
  const view = render(
    <>
      <SupportEntry
        client={client}
        show={vi.fn()}
        busy={false}
        active={active}
      />
      <textarea onKeyDown={(e) => e.stopPropagation()} />
    </>,
  );
  const key = (extra: KeyboardEventInit = {}) =>
    fireEvent.keyDown(screen.getByRole("textbox"), {
      key: "F10",
      ctrlKey: true,
      ...extra,
    });
  return { view, key, end, snapshot };
}

it.each([false, true])(
  "客服身份 %s 下三个会话阶段都能用 Ctrl+F10，失效或重复键不触发",
  (staff) => {
    for (const stage of ["connecting", "online", "reconnecting"] as const) {
      const { view, key, end, snapshot } = setup(staff, stage, true);
      for (const extra of [
        { ctrlKey: false },
        { shiftKey: true },
        { altKey: true },
        { metaKey: true },
        { repeat: true },
        { key: "F9" },
      ])
        key(extra);
      expect(end).not.toHaveBeenCalled();
      expect(key()).toBe(false);
      snapshot.stage = "closed";
      key();
      expect(end).toHaveBeenCalledTimes(1);
      view.unmount();
    }
  },
);

it("切换页面仍有结束按钮，离开后清除监听", () => {
  const { view, key, end } = setup(false, "online", false);
  const button = screen.getByRole("button", { name: "结束支持" });
  expect(button).toHaveAttribute("aria-keyshortcuts", "Control+F10");
  expect(button).toHaveTextContent("Ctrl+F10");
  fireEvent.click(button);
  key();
  view.unmount();
  fireEvent.keyDown(window, { key: "F10", ctrlKey: true });
  expect(end).toHaveBeenCalledTimes(2);
});
it.each(["idle", "invited", "closed", "denied"] as const)(
  "%s 不会结束支持",
  (stage) => {
    const { key, end } = setup(false, stage, false);
    key();
    expect(end).not.toHaveBeenCalled();
  },
);
