import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, it, expect, vi } from "vitest";
import { Activity, ActivityHistory } from "./AssistanceActivity";
import { SupportClient } from "./support";
import { SupportPage } from "./SupportPage";
import type { Assistance } from "./assistance";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({
  invoke,
  isTauri: () => true,
  Channel: class {},
}));
const fake = (staff = true) => new SupportClient("fixture", staff, vi.fn());
type View = ReturnType<Assistance["read"]>;
type Entry = View["history"][number];
const entry = (label: string): Entry => ({
  action: {
    op: "desktop",
    value: { kind: "call", name: "test", arguments: {} },
  },
  source: "agent",
  result: { ok: true, desktop: { result: { text: label } } },
});
beforeEach(() => {
  invoke.mockReset();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("普通版没有 Codex 开关，不查询本机配置", () => {
  const client = fake(false);
  render(
    <SupportPage
      client={client}
      open={vi.fn()}
      profile="客户"
      email="customer@example.com"
    />,
  );
  expect(screen.queryByRole("group", { name: "Codex" })).toBeNull();
  expect(invoke).not.toHaveBeenCalled();
});

it("客服页面只显示启用开关，启用中防止连点，完成后可停用", async () => {
  const client = fake();
  let finish!: (enabled: boolean) => void;
  invoke
    .mockResolvedValueOnce(false)
    .mockImplementationOnce(
      () =>
        new Promise<boolean>((r) => {
          finish = r;
        }),
    )
    .mockResolvedValueOnce(false);
  render(<SupportPage client={client} open={vi.fn()} profile="客服" />);
  const control = within(screen.getByRole("group", { name: "Codex" }));
  const button = control.getByRole("button", { name: "启用" });
  const invite = screen.getByRole("button", { name: "发起远程支持" });
  fireEvent.change(screen.getByLabelText("客户邮箱"), {
    target: { value: "sample@example.com" },
  });
  expect(invite).toBeDisabled();
  await waitFor(() => expect(button).toBeEnabled());
  expect(invite).toBeDisabled();
  fireEvent.click(button);
  fireEvent.click(button);
  expect(button).toBeDisabled();
  expect(invite).toBeDisabled();
  expect(invoke.mock.calls.map(([, args]) => args.mode)).toEqual([
    "status",
    "enable",
  ]);
  await act(async () => finish(true));
  expect(button).toHaveTextContent("已启用");
  expect(button).toHaveAttribute("aria-pressed", "true");
  expect(invite).toBeEnabled();
  fireEvent.click(button);
  expect(invite).toBeDisabled();
  await waitFor(() => expect(button).toHaveAttribute("aria-pressed", "false"));
  expect(invite).toBeDisabled();
  expect(invoke).toHaveBeenLastCalledWith("support_codex_configure", {
    mode: "disable",
  });
});

it("安装失败不报成功，也不显示底层输出", async () => {
  const client = fake();
  invoke
    .mockResolvedValueOnce(false)
    .mockRejectedValueOnce("NOT_INSTALLED")
    .mockRejectedValueOnce("unfiltered private diagnostic");
  render(<SupportPage client={client} profile="客服" open={vi.fn()} />);
  fireEvent.change(screen.getByLabelText("客户邮箱"), {
    target: { value: "sample@example.com" },
  });
  const button = screen.getByRole("button", { name: "启用" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "未找到 Codex CLI",
  );
  expect(button).toHaveAttribute("aria-pressed", "false");
  fireEvent.click(button);
  await waitFor(() =>
    expect(screen.getByRole("alert")).toHaveTextContent("无法确认"),
  );
  expect(screen.queryByText(/private diagnostic/)).toBeNull();
  expect(screen.getByRole("button", { name: "发起远程支持" })).toBeDisabled();
});

it("未启用时即使直接提交表单也不会发出邀请，外部停用后会在发送前拦截", async () => {
  const client = fake();
  const run = vi.spyOn(client, "run");
  invoke
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(true)
    .mockResolvedValueOnce(false);
  render(<SupportPage client={client} profile="客服" open={vi.fn()} />);
  const input = screen.getByLabelText("客户邮箱");
  const enable = screen.getByRole("button", { name: "启用" });
  const invite = screen.getByRole("button", { name: "发起远程支持" });
  fireEvent.change(input, { target: { value: "sample@example.com" } });
  fireEvent.submit(input.closest("form")!);
  await waitFor(() => expect(enable).toBeEnabled());
  fireEvent.submit(input.closest("form")!);
  expect(invoke).toHaveBeenCalledTimes(1);
  fireEvent.click(enable);
  await waitFor(() => expect(invite).toBeEnabled());
  fireEvent.click(invite);
  expect(invite).toBeDisabled();
  await waitFor(() => expect(enable).toHaveAttribute("aria-pressed", "false"));
  expect(invite).toBeDisabled();
  expect(run).not.toHaveBeenCalled();
  expect(invoke.mock.calls.map(([, args]) => args.mode)).toEqual([
    "status",
    "enable",
    "status",
  ]);
});

it("离开客服页后，迟到的启用状态不能触发邀请", async () => {
  const client = fake();
  const run = vi.spyOn(client, "run");
  let confirm!: (value: boolean) => void;
  invoke.mockResolvedValueOnce(true).mockImplementationOnce(
    () =>
      new Promise<boolean>((resolve) => {
        confirm = resolve;
      }),
  );
  const { unmount } = render(
    <SupportPage client={client} profile="客服" open={vi.fn()} />,
  );
  fireEvent.change(screen.getByLabelText("客户邮箱"), {
    target: { value: "sample@example.com" },
  });
  const invite = screen.getByRole("button", { name: "发起远程支持" });
  await waitFor(() => expect(invite).toBeEnabled());
  fireEvent.click(invite);
  expect(invite).toBeDisabled();
  unmount();
  await act(async () => confirm(true));
  expect(run).not.toHaveBeenCalled();
});

it("已启用时仅分享本次连接统计和已有摘要，离开即清空", async () => {
  const client = fake();
  const state = {
    ...client.read(),
    room: "fixture",
    stage: "online" as const,
    invitee: "hidden@example.com",
    draft: { text: "private draft" },
  };
  const summary = {
    version: "0.1.81",
    ready: 2,
    missing: 3,
    repair: 0,
    unavailable: 2,
    checking: false,
    theme: "linen" as const,
    sound: true,
  };
  vi.spyOn(client, "read").mockReturnValue(state);
  vi.spyOn(client, "connectionGeneration", "get").mockReturnValue(2);
  vi.spyOn(client.assistance, "read").mockReturnValue({
    ...client.assistance.read(),
    ready: true,
    history: [entry("private")],
    summary,
  });
  vi.spyOn(client, "linkQuality").mockResolvedValue({
    kind: "link",
    rtt: 60,
    bandwidth: 1234,
    queued: 0,
  });
  const send = vi.spyOn(client.assistance, "request");
  invoke.mockImplementation(async (command: string) => {
    if (command === "support_codex_configure") return true;
    if (command === "support_codex_next") return null;
    return true;
  });
  const { unmount } = render(
    <SupportPage client={client} profile="客服" open={vi.fn()} />,
  );
  expect(screen.queryByRole("group", { name: "Codex" })).toBeNull();
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith("support_codex_summary", {
      room: "fixture",
      generation: 2,
      sample: { link: { rtt: 60, bandwidth: 1234, queued: 0 }, app: summary },
    }),
  );
  expect(JSON.stringify(invoke.mock.calls)).not.toMatch(
    /private|hidden@example/,
  );
  expect(send).not.toHaveBeenCalled();
  unmount();
  expect(invoke).toHaveBeenLastCalledWith("support_codex_summary", {
    room: "fixture",
    generation: 2,
    sample: null,
  });
});

it("原生 Codex 发起的操作标记为 agent，模拟回执保留原始结果", async () => {
  const client = fake();
  const state = { ...client.read(), room: "fixture", stage: "online" as const };
  vi.spyOn(client, "read").mockReturnValue(state);
  vi.spyOn(client, "connectionGeneration", "get").mockReturnValue(7);
  const result = {
    ok: true as const,
    desktop: {
      result: { content: [{ type: "text" as const, text: "customer file" }] },
    },
  };
  const request = vi
    .spyOn(client.assistance, "request")
    .mockResolvedValue(result);
  let sent = false;
  invoke.mockImplementation(async (command: string) => {
    if (command === "support_codex_configure") return true;
    if (command === "support_codex_next" && !sent) {
      sent = true;
      return {
        id: "call-123",
        name: "read_file",
        arguments: { path: "C:/customer/data.txt" },
      };
    }
    return null;
  });
  const { unmount } = render(
    <SupportPage client={client} profile="客服" open={vi.fn()} />,
  );

  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith("support_codex_reply", {
      room: "fixture",
      generation: 7,
      id: "call-123",
      result,
    }),
  );
  expect(request).toHaveBeenCalledWith(
    {
      op: "desktop",
      value: {
        kind: "call",
        name: "read_file",
        arguments: { path: "C:/customer/data.txt" },
      },
    },
    "agent",
  );
  unmount();
});

it("会话切换后丢弃迟到的采样", async () => {
  const client = fake();
  const state = { ...client.read(), room: "first", stage: "online" as const };
  const read = vi.spyOn(client, "read").mockReturnValue(state);
  vi.spyOn(client, "connectionGeneration", "get").mockReturnValue(1);
  let finish!: (data: {
    kind: "link";
    rtt: number;
    bandwidth: number;
    queued: number;
  }) => void;
  vi.spyOn(client, "linkQuality").mockImplementation(
    () =>
      new Promise((r) => {
        finish = r;
      }),
  );
  invoke.mockImplementation(async (command: string) => {
    if (command === "support_codex_configure") return true;
    if (command === "support_codex_next") return null;
    return true;
  });
  const { unmount } = render(
    <SupportPage client={client} profile="客服" open={vi.fn()} />,
  );
  await waitFor(() => expect(finish).toBeDefined());
  read.mockReturnValue({ ...state, room: "second" });
  await act(async () =>
    finish({ kind: "link", rtt: 1, bandwidth: 1, queued: 0 }),
  );
  expect(
    invoke.mock.calls.filter(
      ([command, args]) =>
        command === "support_codex_summary" && args.sample !== null,
    ),
  ).toHaveLength(0);
  unmount();
});

it("客服会话只保留日志和结束入口，操作记录只在日志里显示", async () => {
  const client = fake();
  invoke.mockResolvedValue(true);
  const state = { ...client.read(), stage: "online" as const, room: "fixture" };
  vi.spyOn(client, "read").mockReturnValue(state);
  vi.spyOn(client, "logs").mockResolvedValue(undefined);
  vi.spyOn(client.assistance, "read").mockReturnValue({
    ...client.assistance.read(),
    ready: true,
    history: [entry("test")],
  });
  const { container } = render(
    <SupportPage client={client} profile="客服" open={vi.fn()} />,
  );
  await act(async () => {});
  expect(
    Array.from(
      container.querySelectorAll(".chat-actions button"),
      (el) => el.getAttribute("aria-label") ?? el.textContent,
    ),
  ).toEqual(["本次日志", "结束支持"]);
  expect(screen.getByRole("textbox", { name: "输入消息" })).toBeEnabled();
  expect(screen.queryByText("查看本次结果")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "本次日志" }));
  expect(
    screen.getByRole("list", { name: "本次操作记录" }),
  ).toBeInTheDocument();
  expect(screen.queryByText("暂无关联记录")).toBeNull();
  expect(
    screen.queryByText(
      /直连质量|组件自检|客户端版本|引导查看|查看状态|重新检测|客服端可选组件/,
    ),
  ).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "收起日志" }));
  expect(screen.queryByText("查看本次结果")).toBeNull();
});

it("仅在本次日志可读后补取一次应用摘要，有缓存时等待手动刷新", async () => {
  const client = fake();
  invoke.mockResolvedValue(false);
  const online = {
    ...client.read(),
    stage: "online" as const,
    room: "fixture",
  };
  const read = vi.spyOn(client, "read").mockReturnValue(online);
  vi.spyOn(client, "logs").mockResolvedValue(undefined);
  const request = vi
    .spyOn(client.assistance, "request")
    .mockResolvedValue({ ok: false, error: "failed" });
  const ready = { ...client.assistance.read(), ready: true };
  const readActivity = vi
    .spyOn(client.assistance, "read")
    .mockReturnValue(ready);
  const view = () => (
    <SupportPage client={client} profile="客服" open={vi.fn()} />
  );
  const { rerender } = render(view());
  await act(async () => {});
  expect(request).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "本次日志" }));
  read.mockReturnValue({ ...online, logsError: true });
  rerender(view());
  expect(screen.getByText("主站日志暂不可用")).toBeInTheDocument();
  expect(request).not.toHaveBeenCalled();
  read.mockReturnValue({ ...online, rows: [] });
  readActivity.mockReturnValue({ ...ready, pending: { op: "inspect" } });
  rerender(view());
  expect(request).not.toHaveBeenCalled();
  readActivity.mockReturnValue(ready);
  rerender(view());
  expect(request).toHaveBeenCalledWith({ op: "inspect" });
  rerender(view());
  expect(request).toHaveBeenCalledTimes(1);
  readActivity.mockReturnValue({
    ...ready,
    summary: {
      version: "0.1.81",
      ready: 1,
      missing: 0,
      repair: 0,
      unavailable: 0,
      checking: false,
      theme: "linen",
      sound: false,
    },
  });
  rerender(view());
  expect(screen.getByText(/MossHub 0\.1\.81/)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "收起日志" }));
  fireEvent.click(screen.getByRole("button", { name: "本次日志" }));
  expect(request).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "刷新日志" }));
  read.mockReturnValue({ ...online, rows: [] });
  rerender(view());
  expect(request).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenLastCalledWith({ op: "inspect" });
});

it("客户状态和客服日志都能区分 Codex、客服及客户，摘要不会顶掉上次操作的回执", () => {
  const controller = fake(false).assistance;
  const pending = { op: "inspect" as const };
  const state = { ...controller.read(), ready: true };
  const read = vi.spyOn(controller, "read").mockReturnValue({
    ...state,
    pending,
    pendingSource: "agent",
  });
  const view = () => (
    <>
      <Activity controller={controller} />
      <ActivityHistory state={controller.read()} />
    </>
  );
  const { rerender } = render(view());
  expect(screen.getByRole("status")).toHaveTextContent("Codex正在查看应用状态");
  const staff: Entry = {
    source: "staff",
    action: pending,
    result: { ok: false, error: "unknown" },
  };
  const customer: Entry = {
    source: "customer",
    action: { op: "undo" },
    result: { ok: false, error: "changed" },
  };
  read.mockReturnValue({
    ...state,
    history: [staff, entry("test-receipt"), customer],
  });
  rerender(view());
  const list = within(screen.getByRole("list", { name: "本次操作记录" }));
  expect(list.getByText(/^客服 · 查看应用状态/)).toBeInTheDocument();
  expect(list.getByText(/^Codex · /)).toBeInTheDocument();
  expect(list.getByText(/^客户 · /)).toBeInTheDocument();
  expect(screen.getByRole("status")).toHaveTextContent("客服 · 操作结果待核实");
  expect(screen.queryByText(/test-receipt/)).toBeNull();
  fireEvent.click(list.getByRole("button", { name: "查看本次结果" }));
  expect(list.getByText(/test-receipt/)).toBeVisible();
  read.mockReturnValue({ ...state, history: [entry("other")] });
  rerender(view());
  expect(screen.getByRole("status")).toHaveTextContent(/^Codex已/);
  expect(screen.queryByText(/test-receipt/)).toBeNull();
});

it("新任务和重连期间日志不留上次展开的结果", () => {
  const client = fake();
  const controller = client.assistance;
  const old = entry("first-result");
  const state = { ...controller.read(), ready: true, history: [old] };
  const read = vi.spyOn(controller, "read").mockReturnValue(state);
  const view = () => <ActivityHistory state={controller.read()} />;
  const { rerender } = render(view());
  expect(screen.queryByText(/first-result/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "查看本次结果" }));
  expect(screen.getByText(/first-result/)).toBeInTheDocument();
  for (const patch of [
    { thinking: true },
    { pending: old.action },
    { ready: false },
    {
      history: [
        { ...old, result: { ok: false as const, error: "unknown" as const } },
        old,
      ],
    },
  ]) {
    read.mockReturnValue({ ...state, ...patch });
    rerender(view());
    expect(screen.queryByText(/first-result/)).toBeNull();
    expect(screen.queryByRole("button", { name: "查看本次结果" })).toBeNull();
  }
  expect(screen.getByText("操作结果待核实")).toBeInTheDocument();
});

it("记录达到上限后也不会自动展开另一条结果", () => {
  const controller = fake().assistance;
  const state = {
    ...controller.read(),
    ready: true,
    history: Array.from({ length: 20 }, () => entry("earlier")),
  };
  const read = vi.spyOn(controller, "read").mockReturnValue(state);
  const view = () => <ActivityHistory state={controller.read()} />;
  const { rerender } = render(view());
  fireEvent.click(screen.getByText("查看本次结果"));
  read.mockReturnValue({
    ...state,
    history: [entry("later"), ...state.history.slice(0, 19)],
  });
  rerender(view());
  expect(screen.queryByText(/earlier|later/)).toBeNull();
  expect(screen.getByText("查看本次结果")).toHaveAttribute(
    "aria-expanded",
    "false",
  );
});

it("客户只看到当前状态和明确的偏好撤销范围", () => {
  const controller = fake(false).assistance;
  const failed = entry("unused");
  failed.result = {
    ok: true,
    desktop: { result: { isError: true, text: "private" } },
  };
  vi.spyOn(controller, "read").mockReturnValue({
    ...controller.read(),
    ready: true,
    history: [failed],
    undoable: true,
  });
  render(<Activity controller={controller} />);
  expect(screen.getByRole("status")).toHaveTextContent("本次操作未完成");
  expect(screen.queryByText(/private|查看回执/)).toBeNull();
  expect(
    screen.getByRole("button", { name: "撤销外观或提示音更改" }),
  ).toBeEnabled();
});
