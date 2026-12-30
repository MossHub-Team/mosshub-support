import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { mockMediaDialog } from "./dialogTestHelper";
import { SupportPage } from "./SupportPage";
import { SupportClient, type Command, type Response } from "./support";
import { prepareCore, cancelPreparation } from "./preparation";
import { desktopAgreement } from "./desktopTools";

vi.mock("./preparation", () => ({
  prepareCore: vi.fn(async () => {}),
  cancelPreparation: vi.fn(),
}));

// Use the actual host check with a local IPC stub for the staff form.
vi.unmock("@tauri-apps/api/core");

const email = "demo+customer@example.com";
const idle: Response = { state: "idle" };
const invited: Response = { state: "invited", room: "one", name: "客服" };

function withEnabledCodex() {
  vi.stubGlobal("isTauri", true);
  vi.stubGlobal("__TAURI_INTERNALS__", {
    invoke: async (command: string, args: { mode?: string }) =>
      command === "support_codex_configure" && args.mode === "status",
  });
}

afterEach(() => {
  vi.mocked(prepareCore).mockReset().mockResolvedValue(undefined);
  vi.mocked(cancelPreparation).mockClear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("长邮箱显示省略时复制完整地址，剪贴板不可用时选中全文", async () => {
  const client = new SupportClient("member", false, vi.fn());
  client.start();
  await client.prepare();
  const address = "c".repeat(60) + "@example.com";
  const writeText = vi.fn().mockRejectedValue(new Error("unavailable"));
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  render(
    <SupportPage
      client={client}
      profile="member"
      open={vi.fn()}
      email={address}
    />,
  );
  expect(screen.getByTitle(address)).toHaveTextContent(address);
  fireEvent.click(screen.getByRole("button", { name: "复制邮箱" }));
  expect(await screen.findByText("请手动复制")).toBeInTheDocument();
  expect(writeText).toHaveBeenCalledWith(address);
  expect(window.getSelection()?.toString()).toBe(address);
  act(() => client.dispose());
});

it("单独加载签名连接组件不会发起 ICE", async () => {
  const peer = vi.fn();
  vi.stubGlobal("RTCPeerConnection", peer);
  expect(typeof (await import("./connection")).SupportConnection).toBe("function");
  expect(peer).not.toHaveBeenCalled();
});

it("未接受时关闭普通客户端，不会替另一台设备拒绝邀请", async () => {
  const transport = vi.fn(async (_: Command) => invited);
  const client = new SupportClient("member", false, transport);
  client.start();
  await client.prepare();
  expect(client.read().preparation).toEqual({ phase: "ready" });
  await client.run("poll");
  client.leave();
  client.dispose();
  expect(transport.mock.calls.map(([q]) => q.action)).toEqual(["poll"]);
  expect(client.read().stage).toBe("idle");
});

it("断网时先在本机结束，再补发结束通知，期间不为旧会话续期", async () => {
  vi.useFakeTimers();
  let online = true;
  const transport = vi.fn(async (q: Command): Promise<Response> => {
    if (!online) throw "OFFLINE";
    if (q.action === "end") return { state: "closed" };
    return transport.mock.calls.length === 1 ? invited : idle;
  });
  const client = new SupportClient("member", false, transport);
  client.start();
  try {
    await client.prepare();
    await client.run("poll");
    client.edit({ text: "旧草稿" });
    online = false;
    client.end();
    expect(client.read()).toMatchObject({
      stage: "idle",
      draft: { text: "" },
      messages: [],
    });
    await vi.advanceTimersByTimeAsync(1500);
    expect(transport.mock.calls.map(([q]) => q.action)).toEqual([
      "poll",
      "end",
      "end",
    ]);
    online = true;
    await vi.advanceTimersByTimeAsync(2500);
    expect(
      transport.mock.calls.slice(-2).map(([q]) => [q.action, q.room]),
    ).toEqual([
      ["end", "one"],
      ["poll", undefined],
    ]);
    expect(client.read().reachable).toBe(true);
  } finally {
    client.dispose();
  }
});

it("客服邮箱不完整时拦截，修正地址时清除上次的错误", async () => {
  withEnabledCodex();
  const transport = vi
    .fn(async (q: Command): Promise<Response> => q.action === "end" ? { state: "closed" } : invited)
    .mockRejectedValueOnce("CONFLICT");
  const client = new SupportClient("agent", true, transport);
  client.start();
  const { unmount } = render(
    <SupportPage client={client} profile="agent" open={vi.fn()} />,
  );
  try {
    const field = screen.getByLabelText("客户邮箱");
    const submit = screen.getByRole("button", { name: "发起远程支持" });
    fireEvent.change(field, { target: { value: "demo@local" } });
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);
    expect(screen.getByRole("alert")).toHaveTextContent("请输入完整的客户邮箱");
    expect(field).toHaveFocus();
    expect(transport).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: email } });
    fireEvent.click(submit);
    expect(await screen.findByRole("alert")).toHaveTextContent("暂时无法送达");
    fireEvent.change(field, { target: { value: "demo@example.com" } });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.click(submit);
    expect(await screen.findByText("等待客户接受")).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Codex" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "撤回邀请" }));
    expect(await screen.findByText("已撤回邀请")).toBeInTheDocument();
  } finally {
    unmount();
    client.dispose();
  }
});

it("客户页保留账号与邀请状态，复制邮箱不会发起协助", async () => {
  const transport = vi.fn(async (_: Command) => idle);
  const client = new SupportClient("member", false, transport);
  client.start();
  await client.prepare();
  const writeText = vi.fn(async (_: string) => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const view = (address: string | null) => (
    <SupportPage
      client={client}
      profile="user"
      open={vi.fn()}
      email={address}
    />
  );
  const { rerender } = render(view(email));
  expect(screen.getByText(email)).toBeInTheDocument();
  expect(screen.getByText("user")).toBeInTheDocument();
  expect(screen.queryByRole("heading")).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: /发起|求助|请求/ }),
  ).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "复制邮箱" }));
  expect(await screen.findByText("已复制")).toBeInTheDocument();
  expect(writeText).toHaveBeenCalledWith(email);
  expect(transport.mock.calls.every(([q]) => q.action === "poll")).toBe(true);
  rerender(view(null));
  expect(screen.queryByText(email)).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "复制邮箱" })).toBeDisabled();
  act(() => client.dispose());
});

it("根据服务响应显示可用状态，离线时仍能复制邮箱", async () => {
  const transport = vi
    .fn(async () => idle)
    .mockRejectedValueOnce(new Error("OFFLINE"));
  const client = new SupportClient("member", false, transport);
  client.start();
  try {
    await client.prepare();
    render(
      <SupportPage
        client={client}
        profile="云杉"
        email={email}
        open={vi.fn()}
      />,
    );
    expect(screen.getByText("连接中")).toBeInTheDocument();
    await act(async () => {
      await client.run("poll");
    });
    expect(screen.getByText("离线")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "复制邮箱" })).toBeEnabled();
    expect(screen.queryByText("等待客服连接")).not.toBeInTheDocument();
    await act(async () => {
      await client.run("poll");
    });
    expect(screen.getByText("在线")).toBeInTheDocument();
    expect(screen.getByText("等待客服连接")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "同意并连接" }),
    ).not.toBeInTheDocument();
  } finally {
    act(() => client.dispose());
  }
});

it("打开技术支持只显示准备入口，手动准备完成才能复制邮箱和接收邀请，仍需同意才连接", async () => {
  let incoming = false;
  const transport = vi.fn(
    async (q: Command): Promise<Response> =>
      q.action === "accept"
        ? { state: "accepted", room: "one", generation: 1 }
        : incoming
          ? invited
          : idle,
  );
  let finish!: () => void;
  const peer = vi.fn(function () {
    return { close: vi.fn() };
  });
  vi.stubGlobal("RTCPeerConnection", peer);
  vi.mocked(prepareCore).mockImplementationOnce(
    async (_user, _device, progress) => {
      progress({
        phase: "downloading",
        part: "connection",
        done: 15,
        total: 30,
      });
      return new Promise<void>((resolve) => {
        finish = resolve;
      });
    },
  );
  const writeText = vi.fn(async (_: string) => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const client = new SupportClient("member", false, transport);
  client.start();
  try {
    render(
      <SupportPage
        client={client}
        profile="user"
        email={email}
        open={vi.fn()}
      />,
    );
    await client.run("poll");
    expect(prepareCore).not.toHaveBeenCalled();
    expect(screen.queryByText(email)).toBeNull();
    expect(screen.queryByRole("button", { name: "复制邮箱" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "准备远程支持" }));
    expect(screen.getByText(/正在下载连接组件.*50%/)).toBeVisible();
    expect(screen.queryByRole("button", { name: "复制邮箱" })).toBeNull();
    await client.prepare();
    await client.run("accept", undefined, desktopAgreement);
    await client.run("poll");
    expect(prepareCore).toHaveBeenCalledTimes(1);
    expect(transport).not.toHaveBeenCalled();
    await act(async () => {
      finish();
    });
    const copy = await screen.findByRole("button", { name: "复制邮箱" });
    await screen.findByText("等待客服连接");
    expect(screen.queryByRole("button", { name: "停止等待" })).toBeNull();
    fireEvent.click(copy);
    await screen.findByText("已复制");
    expect(writeText).toHaveBeenCalledWith(email);
    expect(screen.queryByRole("button", { name: "同意并连接" })).toBeNull();
    incoming = true;
    await act(async () => {
      await client.run("poll");
    });
    expect(peer).not.toHaveBeenCalled();
    expect(transport.mock.calls.every(([q]) => q.action === "poll")).toBe(true);
    fireEvent.click(await screen.findByRole("button", { name: "同意并连接" }));
    await waitFor(() => expect(peer).toHaveBeenCalledOnce());
    expect(peer).toHaveBeenCalledWith({
      iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }],
    });
    expect(
      transport.mock.calls.filter(([q]) => q.action === "accept"),
    ).toHaveLength(1);
  } finally {
    act(() => client.dispose());
  }
});

it("失败可重试，取消准备后不接收邀请，迟到的下载结果不能恢复等待", async () => {
  let finish!: () => void;
  const transport = vi.fn(async (_: Command) => invited);
  const client = new SupportClient("member", false, transport);
  vi.mocked(prepareCore)
    .mockRejectedValueOnce("integrity")
    .mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
  client.start();
  try {
    await client.prepare();
    expect(client.read().preparation).toEqual({
      phase: "failed",
      error: "integrity",
    });
    const retry = client.prepare();
    client.cancelPreparation();
    expect(cancelPreparation).toHaveBeenCalledWith(
      "member",
      expect.any(String),
    );
    finish();
    await retry;
    await client.run("poll");
    await client.run("accept", undefined, desktopAgreement);
    expect(client.read().preparation).toBeUndefined();
    expect(transport).not.toHaveBeenCalled();
  } finally {
    client.dispose();
  }
});

it("准备完成后保留等待状态，迟到的取消准备操作不会打断邀请", async () => {
  let resolve!: (r: Response) => void;
  const transport = vi.fn(
    () =>
      new Promise<Response>((r) => {
        resolve = r;
      }),
  );
  const client = new SupportClient("member", false, transport);
  client.start();
  try {
    await client.prepare();
    const poll = client.run("poll");
    client.cancelPreparation();
    resolve(invited);
    await poll;
    expect(client.read().room).toBe("one");
    expect(client.read().preparation?.phase).toBe("ready");
    expect(cancelPreparation).not.toHaveBeenCalled();
    expect(transport).toHaveBeenCalledOnce();
  } finally {
    client.dispose();
  }
});

it("查看两个协议只打开远程支持章节，不接受邀请或重复显示页脚链接", async () => {
  const transport = vi.fn(async (_: Command) => invited);
  const open = vi.fn();
  const client = new SupportClient("member", false, transport);
  client.start();
  try {
    await client.prepare();
    await client.run("poll");
    render(
      <SupportPage client={client} profile="user" open={open} email={email} />,
    );
    const accept = await screen.findByRole("button", { name: "同意并连接" });
    expect(prepareCore).toHaveBeenCalledTimes(1);
    expect(accept).toHaveAccessibleDescription(
      /点击「同意并连接」即表示你同意\s*《服务条款》\s*和\s*《隐私政策》/,
    );
    expect(screen.getAllByRole("link")).toHaveLength(2);
    for (const [label, page] of [
      ["《服务条款》", "terms"],
      ["《隐私政策》", "privacy"],
    ]) {
      const url = new URL("/" + page + "#remote-support", window.location.origin).href;
      const link = screen.getByRole("link", { name: label });
      expect(link).toHaveAttribute("href", url);
      fireEvent.click(link);
      expect(open).toHaveBeenLastCalledWith(url);
      expect(accept).toBeEnabled();
    }
    expect(open).toHaveBeenCalledTimes(2);
    expect(client.read().stage).toBe("invited");
    expect(transport.mock.calls.map(([q]) => q.action)).toEqual(["poll"]);
  } finally {
    act(() => client.dispose());
  }
});

it("客户收到邀请时保留账号，拒绝后忽略迟到的邀请响应", async () => {
  let respond!: (value: Response) => void;
  const delayed = new Promise<Response>((res) => {
    respond = res;
  });
  const transport = vi.fn(
    async (q: Command): Promise<Response> =>
      q.action === "poll" ? (q.room ? delayed : invited) : { state: "closed" },
  );
  const client = new SupportClient("member", false, transport);
  client.start();
  try {
    await client.run("invite", email);
    await client.run("accept");
    expect(transport).not.toHaveBeenCalled();
    await client.prepare();
    render(
      <SupportPage
        client={client}
        profile="user"
        open={vi.fn()}
        email={email}
      />,
    );
    await act(async () => {
      await client.run("poll");
    });
    expect(
      await screen.findByRole("button", { name: "同意并连接" }),
    ).toBeEnabled();
    expect(screen.getByText(/客服和 AI 助手的远程支持/)).toBeInTheDocument();
    expect(screen.queryByText(/命令输出和诊断信息|运行终端命令/)).toBeNull();
    expect(screen.getByText(/授权仅限本次支持/)).toBeInTheDocument();
    expect(screen.getByText(email)).toBeInTheDocument();
    const latePoll = client.run("poll");
    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    await act(async () => {
      respond(invited);
      await latePoll;
    });
    expect(screen.getByText(email)).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "同意并连接" }),
    ).not.toBeInTheDocument();
    expect(transport.mock.calls.map(([q]) => q.action)).toEqual([
      "poll",
      "poll",
      "end",
    ]);
  } finally {
    act(() => client.dispose());
  }
});

it("没有本机点击接受时，轮询响应不能开启会话", async () => {
  const client = new SupportClient("member", false, async () => ({
    state: "accepted",
    room: "one",
    generation: 1,
  }));
  client.start();
  try {
    await client.prepare();
    await client.run("poll");
    expect(client.read().stage).toBe("idle");
    expect(client.read().room).toBeUndefined();
  } finally {
    client.dispose();
  }
});

it("主站短暂离线不拆直连，授权长时间无法确认时停止传输", async () => {
  vi.useFakeTimers();
  const close = vi.fn();
  vi.stubGlobal(
    "RTCPeerConnection",
    class {
      close = close;
      set ondatachannel(bind: (e: { channel: RTCDataChannel }) => void) {
        bind({
          channel: {
            label: "mosshub-support-v1",
            readyState: "open",
            send: vi.fn(),
          } as unknown as RTCDataChannel,
        });
      }
    },
  );
  const client = new SupportClient("member", false, async (q) => {
    if (!q.room) return invited;
    if (q.action === "accept")
      return { state: "accepted", room: q.room, generation: 1 };
    if (q.action === "end") return { state: "closed" };
    throw "OFFLINE";
  });
  client.start();
  try {
    await client.prepare();
    await client.run("poll");
    await client.run("accept");
    await vi.advanceTimersByTimeAsync(34999);
    expect(client.read().stage).toBe("online");
    const page = render(<SupportPage client={client} profile="member" open={vi.fn()} />);
    const badge = page.getByText("加密连接");
    expect(badge).toHaveAttribute("title", "兼容连接");
    expect(badge).toHaveAccessibleName("加密连接，兼容连接");
    expect(close).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(close).toHaveBeenCalledOnce();
    expect(client.read().stage).toBe("reconnecting");
    expect(page.queryByTitle("兼容连接")).toBeNull();
    page.unmount();
  } finally {
    client.dispose();
  }
});

it("断网和首次重连失败后会自动再试，结束后停止重连", async () => {
  vi.useFakeTimers();
  const channels: RTCDataChannel[] = [];
  vi.stubGlobal(
    "RTCPeerConnection",
    class {
      close() {}
      set ondatachannel(bind: (e: { channel: RTCDataChannel }) => void) {
        const channel = {
          label: "mosshub-support-v1",
          readyState: "open",
          send: vi.fn(),
        } as unknown as RTCDataChannel;
        channels.push(channel);
        bind({ channel });
      }
    },
  );
  let attempts = 0,
    offline = false;
  const transport = vi.fn(async (q: Command): Promise<Response> => {
    if (q.action === "end") return { state: "closed" };
    if (!q.room) return invited;
    if (offline) throw "OFFLINE";
    if (q.action === "restart" && ++attempts === 1) throw "OFFLINE";
    return {
      state: "accepted",
      room: "one",
      generation: attempts >= 2 ? 2 : 1,
    };
  });
  const client = new SupportClient("member", false, transport);
  client.start();
  try {
    await client.prepare();
    await client.run("poll");
    await client.run("accept");
    expect(client.read().stage).toBe("online");
    client.edit({ text: "保留输入" });
    offline = true;
    await vi.advanceTimersByTimeAsync(14000);
    expect(client.read().stage).toBe("online");
    expect(transport).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: "poll",
        connected: true,
        generation: 1,
      }),
    );
    client.post();
    expect(client.read().messages[0].text).toBe("保留输入");
    expect(channels).toHaveLength(1);
    client.edit({ text: "保留输入" });
    channels[0].onclose?.call(channels[0], new Event("close"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(client.read().stage).toBe("reconnecting");
    offline = false;
    await vi.advanceTimersByTimeAsync(2000);
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(4000);
    expect(client.read()).toMatchObject({
      stage: "online",
      draft: { text: "保留输入" },
    });
    expect(attempts).toBe(2);
    expect(channels).toHaveLength(2);
    channels[1].onclose?.call(channels[1], new Event("close"));
    client.end();
    await vi.advanceTimersByTimeAsync(9000);
    expect(attempts).toBe(2);
    expect(client.read().draft.text).toBe("");
  } finally {
    client.dispose();
  }
});

it("只有客服可以提交客户邮箱，等待期间不建立对等连接", async () => {
  withEnabledCodex();
  const transport = vi.fn(async (_: Command) => invited);
  const client = new SupportClient("agent", true, transport);
  client.start();
  const { unmount } = render(
    <SupportPage client={client} profile="agent" open={vi.fn()} />,
  );
  try {
    fireEvent.change(screen.getByLabelText("客户邮箱"), {
      target: { value: email },
    });
    const invite = screen.getByRole("button", { name: "发起远程支持" });
    await waitFor(() => expect(invite).toBeEnabled());
    fireEvent.click(invite);
    expect(await screen.findByText("等待客户接受")).toBeInTheDocument();
    expect(screen.getByText("d•••@example.com")).toBeInTheDocument();
    expect(screen.queryByText(email)).not.toBeInTheDocument();
    await client.run("accept");
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenCalledWith(
      expect.objectContaining({ action: "invite", staff: true, email }),
    );
  } finally {
    unmount();
    client.dispose();
  }
});

it.each([false, true])(
  "双方在连接时显示状态，进入聊天后可以截图并保留草稿，客服身份 %s",
  async (staff) => {
    const dialog = mockMediaDialog();
    const capture = await import("./screenshot");
    const frame = document.createElement("canvas");
    const shot = new File(["test"], "选区.png", { type: "image/png" });
    const target = vi.spyOn(capture, "takeFrame").mockResolvedValue(frame);
    const encode = vi.spyOn(capture, "screenshotFile").mockResolvedValue(shot);
    const client = new SupportClient("member", staff, vi.fn());
    const first = client.read();
    const read = vi
      .spyOn(client, "read")
      .mockReturnValue({ ...first, room: "demo", stage: "connecting" });
    const show = () => (
      <SupportPage client={client} profile="demo" open={vi.fn()} />
    );
    const view = render(show());
    try {
      expect(screen.getByText("正在建立加密连接")).toBeVisible();
      read.mockReturnValue({ ...first, room: "demo", stage: "online" });
      view.rerender(show());
      expect(screen.getByText("已连接")).toBeVisible();
      const edit = vi.spyOn(client, "edit");
      const post = vi.spyOn(client, "post");
      fireEvent.click(screen.getByRole("button", { name: "截图" }));
      expect(target).toHaveBeenCalledOnce();
      fireEvent.click(await screen.findByText("完成"));
      await waitFor(() =>
        expect(edit).toHaveBeenCalledWith(
          expect.objectContaining({ file: shot }),
        ),
      );
      expect(post).not.toHaveBeenCalled();
      read.mockReturnValue({ ...first, room: "demo", stage: "reconnecting" });
      view.rerender(show());
      expect(screen.getByText(/草稿已保留/)).toBeVisible();
    } finally {
      view.unmount();
      client.dispose();
      target.mockRestore();
      encode.mockRestore();
      dialog.mockRestore();
    }
  },
);

const realRoom = "c48ce9e0-bfc5-4d3d-b12b-d0b5d7cff0de";

it("用户重启后恢复已接受的房间，长离线不重复协商，终止离线补发优先于重连", async () => {
  vi.useFakeTimers();
  let generation = 4, away = false, auth = true;
  const transport = vi.fn(async (q: Command): Promise<Response> => {
    if (!auth) throw "EXPIRED";
    if (q.action === "end") return { state: "closed" };
    if (!q.room) return { state: "invited", room: realRoom };
    if (q.action === "restart") generation++;
    return { state: "accepted", room: q.room, generation, peerAway: away };
  });
  vi.stubGlobal("RTCPeerConnection", class {
    close = vi.fn();
    set ondatachannel(bind: (ev: { channel: RTCDataChannel }) => void) {
      bind({ channel: { label: "mosshub-support-v1", readyState: "open", send: vi.fn() } as unknown as RTCDataChannel });
    }
  });
  const first = new SupportClient("restoring", false, transport);
  first.start();
  await first.prepare();
  await first.run("poll");
  await first.run("accept", undefined, desktopAgreement);
  expect(first.read().stage).toBe("online");
  const device = transport.mock.calls[0][0].device;
  first.dispose();
  expect(transport.mock.calls.some(([q]) => q.action === "end")).toBe(false);

  const another = new SupportClient("another", false, transport);
  another.start();
  await vi.advanceTimersByTimeAsync(200);
  expect(another.read().room).toBeUndefined();
  another.dispose();

  away = true;
  const again = new SupportClient("restoring", false, transport);
  again.start();
  await vi.advanceTimersByTimeAsync(14000);
  expect(again.read()).toMatchObject({ room: realRoom, stage: "reconnecting", needsPermission: true });
  expect(transport.mock.calls.some(([q]) => q.action === "restart")).toBe(false);
  away = false;
  await vi.advanceTimersByTimeAsync(4000);
  expect(again.read()).toMatchObject({ stage: "online", needsPermission: true });
  expect(again.connectionGeneration).toBe(5);
  expect(transport.mock.calls.every(([q]) => q.device === device)).toBe(true);
  expect(transport.mock.calls.filter(([q]) => q.action === "accept")).toHaveLength(1);
  await again.allowTools();
  await vi.advanceTimersByTimeAsync(20);
  expect(again.read()).toMatchObject({ stage: "online", needsPermission: false });
  expect(transport.mock.calls.filter(([q]) => q.action === "accept")).toHaveLength(2);
  auth = false;
  await again.run("poll");
  expect(again.read().stage).toBe("denied");
  auth = true;
  await vi.advanceTimersByTimeAsync(31000);
  expect(again.read()).toMatchObject({ room: realRoom, stage: "online", needsPermission: true });
  expect(transport.mock.calls.filter(([q]) => q.action === "accept")).toHaveLength(2);
  auth = false;
  again.end();
  await vi.advanceTimersByTimeAsync(2500);
  again.dispose();
  auth = true;
  transport.mockClear();
  const last = new SupportClient("restoring", false, transport);
  last.start();
  await vi.advanceTimersByTimeAsync(10000);
  expect(transport.mock.calls.map(([q]) => [q.action, q.room, q.device])).toEqual([["end", realRoom, device]]);
  expect(last.read().room).toBeUndefined();
  last.dispose();
});

it("客服软件退出不会撤回会话，重新登录后只恢复同一房间，另一方明确结束后不会重建", async () => {
  vi.useFakeTimers();
  let ended = false;
  const transport = vi.fn(async (q: Command): Promise<Response> => {
    if (q.action === "invite") return { state:"invited", room:realRoom };
    if (ended) return q.room ? {state:"closed"} : {state:"idle"};
    return {state:"accepted", room:realRoom, generation:1, peerAway:true};
  });
  const a = new SupportClient("staff", true, transport);
  a.start();
  await a.run("invite", email);
  await a.run("poll");
  a.dispose();
  const b = new SupportClient("staff", true, transport);
  b.start();
  await vi.advanceTimersByTimeAsync(500);
  expect(b.read()).toMatchObject({room:realRoom,stage:"reconnecting"});
  expect(transport.mock.calls.at(-1)?.[0]).toMatchObject({ action:"poll", room:realRoom, device:transport.mock.calls[0][0].device });
  ended = true;
  await vi.advanceTimersByTimeAsync(4000);
  expect(b.read().room).toBeUndefined();
  expect(transport.mock.calls.filter(([q]) => q.action === "end")).toHaveLength(0);
  b.dispose();
  const c = new SupportClient("staff",true,transport);
  c.start();
  expect(c.read().room).toBeUndefined();
  c.dispose();
});
