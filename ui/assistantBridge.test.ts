import { beforeEach, expect, it, vi } from "vitest";
import { runAssistant } from "./assistantBridge";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ Channel: class {}, invoke }));
beforeEach(() => {
  invoke.mockReset();
});
const session = () => ({
  room: "session",
  generation: 3,
  task: "准备客服端 SSH 客户端",
  signal: new AbortController().signal,
  call: vi.fn(),
  prepare: vi.fn(async () => true),
});
it("客服端组件只走本地，重复通知、序号跳变和过期消息不交给客户", async () => {
  const input = session();
  let late!: () => Promise<void>;
  invoke.mockImplementation(async (name, options) => {
    if (name !== "support_assistant_start") return;
    const message = options.onTool.onmessage;
    const request = { seq: 1, action: { op: "staff_ssh" } };
    await message(request);
    await message(request);
    await message({ seq: 3, action: { op: "inspect" } });
    late = () => message({ seq: 2, action: { op: "inspect" } });
    return "已准备";
  });
  expect(await runAssistant(input)).toEqual("已准备");
  await late();
  expect(input.prepare).toHaveBeenCalledOnce();
  expect(input.call).not.toHaveBeenCalled();
  expect(invoke).toHaveBeenCalledWith(
    "support_assistant_reply",
    expect.objectContaining({ seq: 1, result: true }),
  );
});
it("结束分析立即取消，正在处理的回执不会继续交给模型", async () => {
  const input = session(),
    stop = new AbortController();
  input.signal = stop.signal;
  input.call.mockImplementation(async () => {
    stop.abort();
    return { ok: false, error: "unknown" };
  });
  invoke.mockImplementation(async (name, options) => {
    if (name !== "support_assistant_start") return;
    await options.onTool.onmessage({ seq: 1, action: { op: "inspect" } });
    await options.onTool.onmessage({
      seq: 2,
      action: { op: "sound", value: true },
    });
    throw "STOPPED";
  });
  await runAssistant(input);
  expect(input.call).toHaveBeenCalledTimes(1);
  expect(invoke.mock.calls.map(([name]) => name)).toEqual([
    "support_assistant_start",
    "support_assistant_cancel",
  ]);
});
it("未部署专用 Codex 时提供人工操作提示，不输出底层原文", async () => {
  invoke.mockRejectedValueOnce("UNAVAILABLE");
  expect(await runAssistant(session())).toContain("下方工具可直接使用");
  invoke.mockRejectedValueOnce("raw local diagnostic");
  expect(await runAssistant(session())).not.toContain("raw local diagnostic");
});
