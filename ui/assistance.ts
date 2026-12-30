import { desktopCapability, type DesktopTool } from "./desktopTools";
import type { OrderedChannel } from "./mossnet";
import {
  AppTools,
  exact,
  failure,
  protocol,
  tools,
  validAction,
  validResult,
  type Action,
  type LocalApp,
  type Result,
  type Source,
  type Summary,
} from "./assistProtocol";
import { downloadPackage, runAssistant, type Runner } from "./assistantBridge";
import { documentCapability, type DocumentDetail } from "./sessionDocuments";

type Entry = { action: Action; source: Source; result: Result };
type View = {
  ready: boolean;
  documents: boolean;
  desktop: boolean;
  delivery?: Extract<DocumentDetail, { status: "saved" }>;
  pending?: Action;
  pendingSource?: Source;
  acknowledged?: boolean;
  summary?: Summary;
  undoable: boolean;
  history: Entry[];
  thinking: boolean;
  answer?: string;
  packageStatus?: "preparing" | "ready" | "failed";
};
type Link = {
  channel: OrderedChannel;
  room: string;
  generation: number;
  outgoing: string[];
  timer?: ReturnType<typeof setTimeout>;
  fragments?: { total: number; parts: string[]; size: number };
};
type Pending = {
  id: string;
  action: Action;
  source: Source;
  finish(result: Result): void;
  timer: ReturnType<typeof setTimeout>;
};
const initial = (): View => ({
  ready: false,
  documents: false,
  desktop: false,
  history: [],
  undoable: false,
  thinking: false,
});
const uuid = (id: unknown): id is string =>
  typeof id === "string" &&
  /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id);
const maxRequests = 120;

export class Assistance {
  private snapshot = initial();
  private readonly listeners = new Set<() => void>();
  private app?: LocalApp;
  private readonly actions = new AppTools(() => this.app);
  private readonly ledger = new Map<
    string,
    { action: Action; source: Source; result: Promise<Result> }
  >();
  private room?: string;
  private link?: Link;
  private consent?: string;
  private documentConsent = false;
  private desktopConsent = false;
  private busy?: symbol;
  private pending?: Pending;
  private hello?: ReturnType<typeof setInterval>;
  private agent?: AbortController;
  constructor(
    private readonly staff: boolean,
    private readonly authorize: (
      room: string,
      generation: number,
    ) => Promise<boolean>,
    private readonly runner: Runner = runAssistant,
  ) {}
  read = () => this.snapshot;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  private update(delta: Partial<View>) {
    this.snapshot = { ...this.snapshot, ...delta };
    for (const notify of this.listeners) notify();
  }
  bindApp(app?: LocalApp) {
    this.app = app;
  }
  grant(room: string, documents = false, desktop = false) {
    if (!this.staff && this.room !== room) {
      this.reset();
      this.consent = room;
      this.documentConsent = documents;
      this.desktopConsent = desktop;
      this.room = room;
    }
  }
  // A replacement transport preserves only this room's in-memory receipts.
  detach() {
    const channel = this.link?.channel;
    clearTimeout(this.link?.timer);
    this.link = undefined;
    clearInterval(this.hello);
    this.stopAgent();
    if (channel) {
      channel.onmessage = channel.onopen = channel.onclose = null;
      channel.close();
    }
    this.update({
      ready: false,
      desktop: false,
      documents: false,
      packageStatus: undefined,
    });
  }
  reset() {
    if (this.desktopConsent) this.app?.closeDesktop?.();
    this.desktopConsent = false;
    this.detach();
    this.room = this.consent = undefined;
    this.documentConsent = false;
    this.busy = undefined;
    this.ledger.clear();
    this.actions.clear();
    this.finish(failure("unknown"));
    this.snapshot = initial();
    this.update({});
  }
  attach(channel: OrderedChannel, room: string, generation: number) {
    if (
      !room ||
      !generation ||
      (!this.staff && (this.consent !== room || !this.app))
    ) {
      channel.close();
      return;
    }
    if (this.room && this.room !== room) this.reset();
    this.detach();
    this.room = room;
    const link: Link = (this.link = {
      channel,
      room,
      generation,
      outgoing: [],
    });
    const open = () => {
      if (!this.staff || this.link !== link) return;
      let attempts = 0;
      const greet = () => this.send(link, { kind: "hello" });
      clearInterval(this.hello);
      this.hello = setInterval(() => {
        if (this.link !== link || this.snapshot.ready || ++attempts >= 10)
          clearInterval(this.hello);
        else greet();
      }, 1200);
      greet();
    };
    channel.onclose = () => {
      if (this.link === link) this.detach();
    };
    channel.onmessage = (event) => {
      if (
        this.link !== link ||
        typeof event.data !== "string" ||
        event.data.length > 24576
      )
        return;
      let packet;
      try {
        packet = JSON.parse(event.data);
        if (exact(packet, ["fragment", "index", "total", "data"])) {
          if (
            packet.fragment !== 1 ||
            !Number.isInteger(packet.index) ||
            !Number.isInteger(packet.total) ||
            typeof packet.data !== "string" ||
            packet.data.length > 8000 ||
            (packet.total as number) < 2 ||
            (packet.total as number) > 2100
          )
            return;
          if (packet.index === 0)
            link.fragments = {
              total: packet.total as number,
              parts: [],
              size: 0,
            };
          const parts = link.fragments;
          if (
            !parts ||
            parts.total !== packet.total ||
            parts.parts.length !== packet.index
          )
            return;
          parts.size += packet.data.length;
          if (parts.size > 16 * 1024 * 1024) {
            link.fragments = undefined;
            return;
          }
          parts.parts.push(packet.data);
          if (parts.parts.length !== parts.total) return;
          link.fragments = undefined;
          packet = JSON.parse(parts.parts.join(""));
        }
      } catch {
        return;
      }
      if (
        !exact(packet, ["v", "room", "generation", "body"]) ||
        packet.v !== protocol ||
        packet.room !== room ||
        packet.generation !== generation
      )
        return;
      this.receive(link, packet.body);
    };
    channel.onopen = open;
    if (channel.readyState === "open") open();
  }
  private send(link: Link, body: object) {
    if (link !== this.link || link.channel.readyState !== "open") return false;
    const raw = JSON.stringify({
      v: protocol,
      room: link.room,
      generation: link.generation,
      body,
    });
    if (raw.length > 16 * 1024 * 1024 || link.outgoing.length > 2100)
      return false;
    if (raw.length <= 12000) link.outgoing.push(raw);
    else {
      const total = Math.ceil(raw.length / 8000);
      for (let index = 0; index < total; index++) {
        link.outgoing.push(
          JSON.stringify({
            fragment: 1,
            index,
            total,
            data: raw.slice(index * 8000, (index + 1) * 8000),
          }),
        );
      }
    }
    const flush = () => {
      clearTimeout(link.timer);
      if (link !== this.link || link.channel.readyState !== "open") return;
      try {
        while (link.outgoing.length && link.channel.bufferedAmount <= 32768) {
          link.channel.send(link.outgoing.shift()!);
        }
        if (link.outgoing.length) link.timer = setTimeout(flush, 10);
      } catch {
        this.detach();
      }
    };
    flush();
    return true;
  }
  private receive(link: Link, body: unknown) {
    if (exact(body, ["kind"]) || exact(body, ["kind", "tools"])) {
      if (
        this.staff &&
        body.kind === "ready" &&
        !this.snapshot.ready &&
        Array.isArray(body.tools) &&
        tools.every((name) => (body.tools as unknown[]).includes(name))
      ) {
        clearInterval(this.hello);
        this.update({
          ready: true,
          desktop: body.tools.includes(desktopCapability),
          documents: body.tools.includes(documentCapability),
        });
        // A lost response must never cause a second mutation.
        if (this.pending)
          this.send(link, { kind: "receipt", id: this.pending.id });
      } else if (
        !this.staff &&
        body.kind === "hello" &&
        this.consent === link.room &&
        this.app
      ) {
        const documents = this.documentConsent && !!this.app.saveDocument;
        const desktop = this.desktopConsent && !!this.app.desktop;
        this.update({ ready: true, documents, desktop });
        this.send(link, {
          kind: "ready",
          tools: [
            ...tools,
            ...(documents ? [documentCapability] : []),
            ...(desktop ? [desktopCapability] : []),
          ],
        });
      }
      return;
    }
    if (!this.snapshot.ready) return;
    if (this.staff) {
      if (
        exact(body, ["kind", "id"]) &&
        body.kind === "ack" &&
        this.pending &&
        body.id === this.pending.id
      )
        this.update({ acknowledged: true });
      if (
        exact(body, ["kind", "id", "result"]) &&
        body.kind === "result" &&
        this.pending &&
        body.id === this.pending.id &&
        validResult(body.result) &&
        (!body.result.ok ||
          ("document" in body.result ===
            (this.pending.action.op === "document") &&
            "desktop" in body.result ===
              (this.pending.action.op === "desktop")))
      )
        this.finish(body.result);
      if (
        exact(body, ["kind", "result"]) &&
        body.kind === "undone" &&
        validResult(body.result)
      ) {
        this.record({ op: "undo" }, "customer", body.result);
      }
      return;
    }
    if (this.consent !== link.room) return;
    if (
      exact(body, ["kind", "id"]) &&
      body.kind === "receipt" &&
      uuid(body.id)
    ) {
      this.reply(
        link,
        body.id,
        this.ledger.get(body.id)?.result ?? Promise.resolve(failure("unknown")),
      );
      return;
    }
    if (
      !exact(body, ["kind", "id", "action", "source"]) ||
      body.kind !== "call" ||
      !uuid(body.id) ||
      !validAction(body.action) ||
      (body.action.op === "desktop" &&
        (!this.desktopConsent || !this.snapshot.desktop)) ||
      (body.action.op === "document" &&
        (!this.documentConsent || !this.snapshot.documents)) ||
      (body.source !== "staff" && body.source !== "agent")
    )
      return;
    const { id, action, source } = body;
    const cached = this.ledger.get(id);
    if (cached) {
      if (
        source === cached.source &&
        JSON.stringify(action) === JSON.stringify(cached.action)
      )
        this.reply(link, id, cached.result);
      return;
    }
    if (this.ledger.size >= maxRequests) {
      this.reply(link, id, Promise.resolve(failure("limit")));
      return;
    }
    const result = this.execute(link, action, source);
    this.ledger.set(id, { action, result, source });
    this.send(link, { kind: "ack", id });
    this.reply(link, id, result);
  }
  private reply(link: Link, id: string, result: Promise<Result>) {
    void result.then((value) =>
      this.send(link, { kind: "result", id, result: value }),
    );
  }
  private record(action: Action, source: Source, result: Result) {
    this.update({
      history: [{ action, source, result }, ...this.snapshot.history].slice(
        0,
        20,
      ),
      ...(result.ok
        ? "desktop" in result
          ? {}
          : "document" in result
            ? result.document.status === "saved"
              ? { delivery: result.document }
              : {}
            : { summary: result.data, undoable: result.undoable }
        : result.error === "changed"
          ? { undoable: false }
          : {}),
    });
  }
  private async verify(link: Link) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return (
        (await Promise.race([
          this.authorize(link.room, link.generation),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), 12000);
          }),
        ])) &&
        this.link === link &&
        this.snapshot.ready
      );
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
  private async execute(
    link: Link,
    action: Action,
    source: Source,
  ): Promise<Result> {
    if (this.busy) return failure("busy");
    const ticket = (this.busy = Symbol());
    this.update({ pending: action, pendingSource: source });
    const active = () =>
      this.link === link &&
      this.consent === link.room &&
      this.busy === ticket &&
      this.snapshot.ready &&
      link.channel.readyState === "open";
    const permitted = source === "customer" || (await this.verify(link));
    const result =
      permitted && active()
        ? await this.actions.run(action, active)
        : failure("denied");
    if (this.busy === ticket) {
      this.busy = undefined;
      this.update({ pending: undefined, pendingSource: undefined });
      this.record(action, source, result);
    }
    return result;
  }
  async undo() {
    const link = this.link;
    if (!link || !this.snapshot.ready || this.staff || !this.snapshot.undoable)
      return;
    const result = await this.execute(link, { op: "undo" }, "customer");
    this.send(link, { kind: "undone", result });
  }
  private finish(result: Result) {
    const pending = this.pending;
    if (!pending) return;
    this.pending = undefined;
    clearTimeout(pending.timer);
    this.update({
      pending: undefined,
      pendingSource: undefined,
      acknowledged: false,
    });
    this.record(pending.action, pending.source, result);
    pending.finish(result);
  }
  request(action: Action, source: "staff" | "agent" = "staff") {
    if (this.agent) return Promise.resolve(failure("busy"));
    return this.dispatch(action, source === "agent" ? "agent" : "staff");
  }
  private async dispatch(action: Action, source: Source): Promise<Result> {
    if (action.op === "desktop" && !this.snapshot.desktop)
      return failure("denied");
    if (action.op === "document" && !this.snapshot.documents)
      return failure("denied");
    const link = this.link;
    if (!this.staff || !link || !this.snapshot.ready || !validAction(action))
      return failure("denied");
    if (this.pending) return failure("busy");
    const id = crypto.randomUUID();
    return new Promise<Result>((finish) => {
      const timer = setTimeout(
        () => this.finish(failure("unknown")),
        action.op === "desktop" ? 180000 : 45000,
      );
      this.pending = { id, action, timer, source, finish };
      this.update({
        pending: action,
        pendingSource: source,
        acknowledged: false,
      });
      if (!this.send(link, { kind: "call", id, action, source }))
        this.finish(failure("unknown"));
    });
  }
  stopAgent() {
    if (!this.agent) return;
    this.agent.abort();
    this.agent = undefined;
    this.update({ thinking: false, answer: "本次分析已停止。" });
  }
  async prepare() {
    const link = this.link;
    if (!this.staff || !link || this.snapshot.packageStatus === "preparing")
      return false;
    this.update({ packageStatus: "preparing" });
    try {
      if (!(await this.verify(link))) throw new Error("session");
      await downloadPackage(link.room, link.generation);
      if (this.link !== link) return false;
      this.update({ packageStatus: "ready" });
      return true;
    } catch {
      if (this.link === link) this.update({ packageStatus: "failed" });
      return false;
    }
  }
  async ask(task: string) {
    const link = this.link;
    task = task.trim();
    if (
      !this.staff ||
      !link ||
      !this.snapshot.ready ||
      this.agent ||
      this.pending ||
      !task ||
      task.length > 4000
    )
      return;
    const agent = (this.agent = new AbortController());
    this.update({ thinking: true, answer: undefined });
    let answer = "请检查客服端的 Codex 配置。仍可手动协助。";
    try {
      if (!(await this.verify(link)) || this.agent !== agent)
        answer = "连接已变化，请确认当前会话。";
      else {
        let desktopTools: DesktopTool[] = [];
        if (this.snapshot.desktop) {
          const catalog = await this.dispatch(
            { op: "desktop", value: { kind: "list" } },
            "agent",
          );
          if (!catalog.ok || !catalog.desktop || !("tools" in catalog.desktop))
            throw new Error("desktop unavailable");
          desktopTools = catalog.desktop.tools;
        }
        if (this.agent !== agent || this.link !== link) return;
        answer = await this.runner({
          room: link.room,
          generation: link.generation,
          task,
          documents: this.snapshot.documents,
          desktopTools,
          signal: agent.signal,
          prepare: () =>
            this.link === link && this.agent === agent
              ? this.prepare()
              : Promise.resolve(false),
          call: (action) =>
            this.link === link && this.agent === agent
              ? this.dispatch(action, "agent")
              : Promise.resolve(failure("denied")),
        });
      }
    } catch {
      /* Never expose native errors or model input. */
    }
    if (this.agent === agent) {
      this.agent = undefined;
      this.update({ thinking: false, answer });
    }
  }
}
