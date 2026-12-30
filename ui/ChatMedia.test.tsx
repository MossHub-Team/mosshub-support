import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ImagePreview } from "./ChatImagePreview";
import { ChatScreenshot } from "./ChatScreenshot";
import * as screenshot from "./screenshot";

import { mockMediaDialog } from "./dialogTestHelper";
beforeEach(() => { mockMediaDialog(); });
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("单击不打开，双击查看原图，缩放后可关闭", () => {
  vi.stubGlobal("URL", {
    createObjectURL: () => "blob:test",
    revokeObjectURL: vi.fn(),
  });
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(600);
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(400);
  render(
    <ImagePreview name="chat.png" file={new Blob([], { type: "image/png" })} />,
  );
  const thumb = screen.getByAltText("图片预览");
  Object.defineProperties(thumb, {
    naturalWidth: { value: 1200 },
    naturalHeight: { value: 800 },
  });
  fireEvent.click(thumb, { detail: 1 });
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.doubleClick(thumb);
  fireEvent.click(screen.getByText("50%"));
  expect(screen.getByText("100%")).toBeVisible();
  fireEvent.click(screen.getByLabelText("放大"));
  expect(screen.getByText("125%")).toBeVisible();
  fireEvent.click(screen.getByLabelText("关闭大图"));
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("截图取消不附加，确认后仅附加一次", async () => {
  const attach = vi.fn();
  const file = new File(["test"], "test.png", { type: "image/png" });
  vi.spyOn(screenshot, "takeFrame").mockResolvedValue(
    document.createElement("canvas"),
  );
  vi.spyOn(screenshot, "screenshotFile").mockResolvedValue(file);
  render(<ChatScreenshot disabled={false} attach={attach} onError={vi.fn()} />);
  fireEvent.click(screen.getByText("截图"));
  fireEvent.click(await screen.findByText("取消"));
  expect(attach).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("截图"));
  fireEvent.click(await screen.findByText("完成"));
  await waitFor(() => expect(attach).toHaveBeenCalledWith(file));
  expect(attach).toHaveBeenCalledTimes(1);
});
