import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Assistance } from "./assistance";
import {
  protocol,
  resultFailure,
  validAction,
  validResult,
  type LocalApp,
  type Summary,
} from "./assistProtocol";
import type { Runner } from "./assistantBridge";

const active: Assistance[] = [];
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  for (const a of active.splice(0)) a.reset();
  vi.useRealTimers();
});
const tick = (n = 12) => vi.advanceTimersByTimeAsync(n);
const ok = async () => true;
it("客户机 MCP 错误回执显示失败，并保留上游错误内容", () => {
  const result = {
    ok: true as const,
    desktop: {
      result: {
        isError: true,
        content: [{ type: "text", text: "Access denied" }],
      },
    },
  };
  expect(validResult(result)).toBe(true);
  expect(resultFailure(result)).toBe("客户机工具返回错误，请查看回执");
  expect(
    resultFailure({ ok: true, desktop: { result: { content: [] } } }),
  ).toBeUndefined();
  expect(resultFailure({ ok: false, error: "unknown" })).toContain(
    "结果待核实",
  );
});
const blank = (): Summary => ({
  version: "0.1.81",
  ready: 3,
  missing: 2,
  repair: 1,
  unavailable: 1,
  checking: false,
  theme: "linen",
  sound: false,
});
function setup(grant = true, verify = ok, runner?: Runner) {
  const state = blank();
  const app: LocalApp = {
    inspect: () => ({ ...state }),
    refresh: vi.fn(async () => {}),
    query: async () => ({ kind: "link", rtt: 450, bandwidth: -1, queued: 0 }),
    setSound: vi.fn((value) => {
      state.sound = value;
    }),
    setTheme: vi.fn((value) => {
      state.theme = value;
    }),
    navigate: vi.fn(() => true),
  };
  const customer = new Assistance(false, verify);
  const staff = new Assistance(true, ok, runner);
  active.push(customer, staff);
  customer.bindApp(app);
  if (grant) customer.grant("room");
  let delay = 0,
    dropResult = false;
  const out: string[] = [];
  const connect = (generation = 1) => {
    function wire(fromStaff: boolean): RTCDataChannel {
      return {
        readyState: "open",
        bufferedAmount: 0,
        close: vi.fn(),
        send: (data: string) => {
          const other = fromStaff ? left : right;
          if (
            dropResult &&
            !fromStaff &&
            JSON.parse(data).body.kind === "result"
          )
            return;
          if (fromStaff) out.push(data);
          setTimeout(
            () =>
              other.onmessage?.call(
                other,
                new MessageEvent("message", { data }),
              ),
            delay,
          );
        },
      } as unknown as RTCDataChannel;
    }
    const left = wire(false),
      right = wire(true);
    customer.attach(left, "room", generation);
    staff.attach(right, "room", generation);
    return { left, right };
  };
  return {
    customer,
    staff,
    app,
    out,
    state,
    connect,
    delay: (n: number) => {
      delay = n;
    },
    drop: (d: boolean) => {
      dropResult = d;
    },
  };
}
it("未同意本版协议时聊天侧握手不会授予工具权限", async () => {
  const pair = setup(false);
  pair.connect();
  await tick(14000);
  expect(pair.staff.read().ready).toBe(false);
  expect((await pair.staff.request({ op: "inspect" })).ok).toBe(false);
  expect(pair.app.setSound).not.toHaveBeenCalled();
});
it("同一项应用摘要在两端都按发起者记为 Codex 或人工客服", async () => {
  const pair = setup();
  pair.connect();
  await tick();
  for (const source of ["agent", "staff"] as const) {
    const read =
      source === "agent"
        ? pair.staff.request({ op: "inspect" }, source)
        : pair.staff.request({ op: "inspect" });
    expect(pair.staff.read().pendingSource).toBe(source);
    await tick();
    expect((await read).ok).toBe(true);
    for (const side of [pair.staff, pair.customer]) {
      const view = side.read();
      expect(view.pendingSource).toBeUndefined();
      expect(view.history[0]).toMatchObject({
        source,
        action: { op: "inspect" },
      });
      expect(view.summary).toEqual(pair.state);
    }
  }
  expect(pair.app.refresh).not.toHaveBeenCalled();
});
it("往返 1.8 秒时确认与完成分开，重复投递和篡改均不会重复修改", async () => {
  const p = setup();
  p.delay(900);
  const wire = p.connect();
  await tick(3000);
  expect(p.staff.read().ready).toBe(true);
  const call = p.staff.request({ op: "theme", value: "dark" });
  const raw = p.out.at(-1)!;
  const copy = JSON.parse(raw);
  wire.right.send(raw);
  copy.body.action.value = "system";
  wire.right.send(JSON.stringify(copy));
  await tick(2400);
  expect((await call).ok).toBe(true);
  expect(p.app.setTheme).toHaveBeenCalledTimes(1);
  expect(p.state.theme).toBe("dark");
  await p.customer.undo();
  await tick(1000);
  expect(p.state.theme).toBe("linen");
  expect(p.staff.read().history[0].source).toBe("customer");
});
it("修改成功后丢失结果，换代只查询回执，旧连接请求无效", async () => {
  const p = setup();
  p.connect();
  await tick();
  p.drop(true);
  const call = p.staff.request({ op: "sound", value: true });
  await tick();
  expect(p.staff.read().acknowledged).toBe(true);
  const raw = p.out.at(-1)!;
  p.staff.detach();
  p.customer.detach();
  p.drop(false);
  const next = p.connect(2);
  await tick();
  expect((await call).ok).toBe(true);
  expect(p.out.map((s) => JSON.parse(s).body.kind)).toEqual([
    "hello",
    "call",
    "hello",
    "receipt",
  ]);
  const stale = JSON.parse(raw);
  stale.body.id = crypto.randomUUID();
  next.right.send(JSON.stringify(stale));
  await tick();
  expect(p.app.setSound).toHaveBeenCalledTimes(1);
  expect(p.customer.read().history).toHaveLength(1);
});
it("请求已发出但未到达时重连，结果未知也不补放写操作", async () => {
  const p = setup();
  p.connect();
  await tick();
  p.delay(600);
  const call = p.staff.request({ op: "sound", value: true });
  p.staff.detach();
  p.customer.detach();
  p.connect(2);
  await tick(3200);
  expect(await call).toEqual({ ok: false, error: "unknown" });
  expect(p.app.setSound).not.toHaveBeenCalled();
});
it("主站无法确认或授权在校验时撤回均不执行", async () => {
  const p = setup(true, async () => false);
  p.connect();
  await tick();
  const call = p.staff.request({ op: "sound", value: true });
  await tick();
  expect(await call).toEqual({ ok: false, error: "denied" });
  let confirm!: (value: boolean) => void;
  const q = setup(
    true,
    () =>
      new Promise<boolean>((resolve) => {
        confirm = resolve;
      }),
  );
  q.connect();
  await tick();
  void q.staff.request({ op: "theme", value: "dark" });
  await tick();
  q.customer.reset();
  confirm(true);
  await tick();
  expect(q.app.setTheme).not.toHaveBeenCalled();
  expect(q.customer.read().history).toHaveLength(0);
});
it("客户后续手动调整优先，结束清空所有会话快照", async () => {
  const p = setup();
  p.connect();
  await tick();
  void p.staff.request({ op: "theme", value: "light" });
  await tick();
  p.state.theme = "system";
  await p.customer.undo();
  await tick();
  expect(p.state.theme).toBe("system");
  expect(p.staff.read().history[0].result).toEqual({
    ok: false,
    error: "changed",
  });
  p.staff.reset();
  p.customer.reset();
  expect(p.staff.read().summary).toBeUndefined();
  expect(p.customer.read().summary).toBeUndefined();
});
it("识别固定工具和诊断对象，拒绝跨域对象及额外字段", () => {
  for (const action of [
    { op: "client", value: "unknown" },
    { op: "health", value: "other" },
    { op: "staff_ssh" },
    { op: "client", value: "codex-cli", path: "x" },
    { op: "navigate", value: "account" },
    { op: "inspect", args: {} },
  ]) {
    expect(validAction(action)).toBe(false);
  }
  const result = { ok: true, data: blank(), undoable: false };
  expect(validAction({ op: "client", value: "codex-cli" })).toBe(true);
  expect(
    validResult({
      ...result,
      detail: { kind: "link", rtt: 50, bandwidth: 800, queued: 0 },
    }),
  ).toBe(true);
  expect(
    validResult({
      ...result,
      detail: {
        kind: "link",
        rtt: 50,
        bandwidth: 800,
        queued: 0,
        address: "x",
      },
    }),
  ).toBe(false);
  expect(validResult({ ...result, data: { ...blank(), email: "x" } })).toBe(
    false,
  );
});
it("不接受旧协议、未知操作或非当前房间", async () => {
  const p = setup();
  const { right } = p.connect();
  await tick();
  const packet = {
    v: protocol,
    generation: 1,
    room: "room",
    body: {
      kind: "call",
      id: crypto.randomUUID(),
      action: { op: "sound", value: true },
      source: "staff",
    },
  };
  for (const change of [
    { v: "old" },
    { room: "wrong" },
    { generation: 2 },
    { extra: 1 },
  ])
    right.send(JSON.stringify({ ...packet, ...change }));
  right.send("bad");
  right.send("x".repeat(4500));
  await tick();
  expect(p.app.setSound).not.toHaveBeenCalled();
});
it("Codex 与手动控制共用真实工具；断开后旧分析无法继续操作", async () => {
  let resume!: () => void;
  const pause = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const p = setup(true, ok, async ({ call }) => {
    const report = await call({ op: "link" });
    expect(report.ok).toBe(true);
    await pause;
    expect((await call({ op: "sound", value: true })).ok).toBe(false);
    return "stale";
  });
  p.connect();
  await tick();
  const task = p.staff.ask("检查网络");
  await tick();
  expect(p.customer.read().history[0].source).toBe("agent");
  p.staff.detach();
  p.customer.detach();
  p.connect(2);
  await tick();
  resume();
  await task;
  expect(p.app.setSound).not.toHaveBeenCalled();
  expect(p.staff.read().answer).not.toBe("stale");
});

it("完整工具需本次授权，大回执分片并在断线后按原编号恢复", async () => {
  const p = setup();
  const text = "中文工具输出".repeat(20000);
  const desktop = vi.fn(async () => ({
    result: { content: [{ type: "text", text }] },
  }));
  p.customer.reset();
  p.app.desktop = desktop;
  p.app.closeDesktop = vi.fn();
  p.customer.grant("room", false, true);
  p.connect();
  await tick();
  expect(p.staff.read().desktop).toBe(true);
  p.drop(true);
  // Drop fragments too to simulate losing a large execution receipt.
  const channel = p.connect(2);
  const send = channel.left.send.bind(channel.left) as (data: string) => void;
  channel.left.send = ((raw: string) => {
    if (JSON.parse(raw).fragment) return;
    send(raw);
  }) as RTCDataChannel["send"];
  await tick();
  const action = {
    op: "desktop" as const,
    value: {
      kind: "call" as const,
      name: "start_process",
      arguments: { command: "echo verified" },
    },
  };
  const result = p.staff.request(action);
  await tick();
  expect(desktop).toHaveBeenCalledOnce();
  p.staff.detach();
  p.customer.detach();
  p.drop(false);
  p.connect(3);
  await tick(200);
  expect(await result).toEqual({
    ok: true,
    desktop: { result: { content: [{ type: "text", text }] } },
  });
  expect(desktop).toHaveBeenCalledOnce();
  p.customer.reset();
  expect(p.app.closeDesktop).toHaveBeenCalledOnce();
});
it("旧授权不会启用完整客户机工具", async () => {
  const p = setup();
  p.app.desktop = vi.fn();
  p.connect();
  await tick();
  expect(p.staff.read().desktop).toBe(false);
  expect(
    await p.staff.request({ op: "desktop", value: { kind: "list" } }),
  ).toEqual({ ok: false, error: "denied" });
  expect(p.app.desktop).not.toHaveBeenCalled();
});
