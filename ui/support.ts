import { SupportResume, type SessionMarker } from "./supportResume";
import {
  desktopAgreement,
  type DesktopAction,
  type DesktopResult,
} from "./desktopTools";
import type { LinkEvent, LinkFailure, SupportConnection } from "./connection";
import type { MossNetPath, NetReply } from "./mossnet";
import {
  prepareCore,
  cancelPreparation,
  type Preparation,
} from "./preparation";
import { invoke } from "@tauri-apps/api/core";
import { Assistance } from "./assistance";
import { agreement as documentAgreement, protocol } from "./assistProtocol";
import type { SaveDocument } from "./sessionDocuments";
import type { Draft, Message } from "./conversation";

export type LogRow = { title: string; result: string; ms?: number };
export type Action =
  | "poll"
  | "invite"
  | "accept"
  | "end"
  | "offer"
  | "answer"
  | "restart"
  | "logs";
export interface Command {
  action: Action;
  device: string;
  staff: boolean;
  room?: string;
  generation?: number;
  connected?: boolean;
  email?: string;
  sdp?: string;
}
export interface Response {
  state: "idle" | "invited" | "accepted" | "closed";
  mossnet?: boolean;
  supportVersion?: number;
  room?: string;
  generation?: number;
  name?: string;
  sdp?: string;
  stun?: string;
  peerAway?: boolean;
  rows?: LogRow[];
}
export type Transport = (request: Command) => Promise<Response>;
export type Stage =
  | "idle"
  | "invited"
  | "connecting"
  | "reconnecting"
  | "online"
  | "closed"
  | "denied";
export interface Status {
  stage: Stage;
  route?: MossNetPath | "legacy";
  room?: string;
  name?: string;
  reachable?: boolean;
  invitee?: string;
  preparation?: Preparation;
  closedLabel?: string;
  error?: string;
  reconnectHint?: string;
  needsPermission?: boolean;
  busy: boolean;
  draft: Draft;
  messages: Message[];
  unread: number;
  rows?: LogRow[];
  logsError?: boolean;
  logsLoading?: boolean;
}
const initial = (): Status => ({
  stage: "idle",
  busy: false,
  draft: { text: "" },
  messages: [],
  unread: 0,
});
export const supportEdition = import.meta.env.MODE === "support";

const loadConnection = () => import("./connection");

export class SupportClient {
  private snapshot = initial();
  private readonly listeners = new Set<() => void>();
  private device: string = crypto.randomUUID();
  private readonly resume: SupportResume;
  private rejoin = false;
  private peerAway = false;
  private retryPreparation = 1200;
  private readonly transport: Transport;
  private current = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private connection?: SupportConnection;
  private prepared?: typeof SupportConnection;
  private preparationId = 0;
  private generation = 0;
  private closedRoom?: string;
  private pendingEnd?: string;
  private ending?: Promise<boolean>;
  private acceptedRoom?: string;
  private mossnetRoom?: string;
  private waiting = false;
  private running = false;
  private viewing = false;
  readonly assistance: Assistance;
  get conversation() {
    return this.connection?.conversation;
  }
  constructor(
    readonly userId: string,
    readonly staff: boolean,
    transport?: Transport,
  ) {
    this.resume = new SupportResume(userId, staff);
    this.transport =
      transport ??
      ((request) =>
        invoke<Response>("mosshub_support", {
          userId,
          request,
          desktopAgreement:
            request.action === "accept" && this.desktopRoom === request.room
              ? desktopAgreement
              : undefined,
          documentAgreement:
            request.action === "accept" && this.documentRoom === request.room
              ? documentAgreement
              : undefined,
        }));
    this.assistance = new Assistance(staff, async (room, generation) => {
      const current = () =>
        this.running &&
        this.snapshot.stage === "online" &&
        this.connection?.online &&
        this.snapshot.room === room &&
        this.generation === generation &&
        (staff || this.acceptedRoom === room);
      if (!current()) return false;
      try {
        // Reuse the authenticated control path, including its dynamic pool.
        // No tool name, arguments or result are sent to the main site.
        const res = await this.send("poll", {
          room,
          generation,
          connected: true,
        });
        if (!current()) return false;
        if (res.state === "closed" || res.state === "idle") {
          this.close();
          this.schedule(2500);
          return false;
        }
        return (
          res.state === "accepted" &&
          !res.peerAway &&
          (this.mossnetRoom !== room || res.mossnet === true) &&
          res.room === room &&
          res.generation === generation
        );
      } catch (err) {
        if (current() && ["DENIED", "EXPIRED"].includes(String(err))) {
          this.close("denied");
          this.schedule(30000);
        }
        return false;
      }
    });
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  read = () => this.snapshot;
  get connectionGeneration() {
    return this.generation;
  }
  private desktopRoom?: string;
  desktop = async (
    value: DesktopAction["value"],
  ): Promise<DesktopResult["desktop"]> => {
    const room = this.snapshot.room;
    if (
      this.staff ||
      !room ||
      room !== this.desktopRoom ||
      this.snapshot.stage !== "online"
    )
      throw new Error("session");
    return invoke("support_desktop", {
      room,
      generation: this.generation,
      value,
    });
  };
  closeDesktop = () => {
    const room = this.desktopRoom;
    this.desktopRoom = undefined;
    if (room) void invoke("support_desktop_close", { room }).catch(() => {});
  };
  private documentRoom?: string;
  saveDocument: SaveDocument = async (doc) => {
    const room = this.snapshot.room;
    if (
      this.staff ||
      !room ||
      room !== this.documentRoom ||
      this.snapshot.stage !== "online"
    )
      throw new Error("session");
    return invoke("support_save_document", {
      room,
      generation: this.generation,
      doc,
    });
  };
  async linkQuality() {
    if (!this.connection) throw new Error("offline");
    return this.connection.linkQuality();
  }
  // Idle customers do not advertise presence. Only a saved acceptance can auto-prepare.
  async prepare(restoring = false) {
    const { stage, preparation } = this.snapshot;
    if (
      !this.running ||
      this.staff ||
      (restoring ? !this.rejoin || !this.acceptedRoom : stage !== "idle") ||
      (preparation && preparation.phase !== "failed")
    )
      return;
    const id = ++this.preparationId;
    const current = () => id === this.preparationId && this.running;
    this.update({ preparation: { phase: "checking" }, error: undefined });
    try {
      await prepareCore(this.userId, this.device, (progress) => {
        if (current()) this.update({ preparation: progress });
      });
      if (!current()) return;
      const { SupportConnection } = await loadConnection();
      if (!current()) return;
      if (typeof SupportConnection !== "function") throw "integrity";
      ++this.preparationId;
      this.prepared = SupportConnection;
      this.retryPreparation = 1200;
      this.update({ preparation: { phase: "ready" } });
      this.schedule(0);
    } catch (err) {
      if (!current()) return;
      ++this.preparationId;
      this.update({ preparation: { phase: "failed", error: String(err) } });
      if (restoring) {
        this.update({ reconnectHint: "正在恢复连接组件，网络可用后自动重试" });
        this.schedule(this.retryPreparation);
        this.retryPreparation = Math.min(15000, this.retryPreparation * 2);
      }
    }
  }
  cancelPreparation() {
    if (this.staff || this.snapshot.room || this.prepared) return;
    this.forgetPreparation();
    this.close("idle");
  }
  private forgetPreparation() {
    ++this.preparationId;
    if (this.snapshot.preparation && !this.staff)
      cancelPreparation(this.userId, this.device);
    this.prepared = undefined;
  }
  private update(delta: Partial<Status>) {
    this.snapshot = { ...this.snapshot, ...delta };
    if (this.snapshot.stage !== "online") this.snapshot.route = undefined;
    for (const listener of this.listeners) listener();
  }
  private send(action: Action, extra: Partial<Command> = {}) {
    return this.transport({
      action,
      device: this.device,
      staff: this.staff,
      room: this.snapshot.room,
      ...extra,
    });
  }
  private remember(phase: SessionMarker["phase"], room = "") {
    const mossnet = phase === "joined" && room === this.mossnetRoom ? true : undefined;
    if (!this.resume.write({ device: this.device, room, phase, mossnet })) {
      this.update({ error: "无法保存本机恢复记录，请勿退出客户端" });
    }
  }
  private restore() {
    const saved = this.resume.read();
    if (!saved) return;
    this.device = saved.device;
    this.mossnetRoom = saved.mossnet ? saved.room : undefined;
    if (saved.phase === "ending") {
      this.pendingEnd = saved.room;
      return;
    }
    this.rejoin = true;
    if (!this.staff) this.acceptedRoom = saved.room;
    if (saved.room) {
      this.update({
        room: saved.room,
        stage: saved.phase === "inviting" ? "invited" : "reconnecting",
        reconnectHint: "正在恢复上次支持会话",
        needsPermission: !this.staff,
      });
    }
  }
  start() {
    if (!this.userId || this.running) return;
    this.running = true;
    this.restore();
    window.addEventListener("online", this.networkReturned);
    this.schedule(100);
  }
  private networkReturned = () => {
    if (
      !this.snapshot.busy &&
      !this.connection?.active &&
      this.snapshot.stage !== "denied"
    )
      this.schedule(100);
  };
  waitForInvite(active: boolean) {
    if (this.staff) return;
    this.waiting = active;
    if (active && !this.snapshot.room && this.snapshot.reachable !== undefined)
      this.networkReturned();
  }
  dispose() {
    this.running = false;
    window.removeEventListener("online", this.networkReturned);
    // Unmount, logout, upgrade and process shutdown only release this transport.
    this.close("idle");
  }
  leave() {
    this.dispose();
  }
  clearInviteError() {
    if (this.staff && this.snapshot.stage === "idle" && this.snapshot.error)
      this.update({ error: undefined });
  }
  view(active: boolean) {
    this.viewing = active;
    if (active && this.snapshot.unread) this.update({ unread: 0 });
  }
  edit(draft: Draft) {
    this.update({ draft });
  }
  post() {
    if (
      this.snapshot.stage === "online" &&
      this.conversation?.post(this.snapshot.draft)
    ) {
      this.update({ draft: { text: "" }, error: undefined });
    } else this.update({ error: "消息未发送，请检查连接或附件大小。" });
  }
  private schedule(ms: number) {
    clearTimeout(this.timer);
    // Auth can be restored without remounting the app (same account).
    // Do not wake the customer service component for an unrelated login.
    if (this.running && (this.staff || this.prepared || this.pendingEnd || this.rejoin ||
        (this.snapshot.stage === "denied" && this.resume.read())))
      this.timer = setTimeout(() => void this.run("poll"), ms);
  }
  private disconnect() {
    this.connection?.disconnect();
    this.assistance.detach();
  }
  private close(stage: Stage = this.staff ? "closed" : "idle", label?: string) {
    ++this.current;
    clearTimeout(this.timer);
    if (this.running && stage !== "denied" && !this.pendingEnd)
      this.resume.clear(this.device, this.snapshot.room);
    this.rejoin = false;
    this.peerAway = false;
    const invited = this.snapshot.stage === "invited";
    this.acceptedRoom = undefined;
    this.mossnetRoom = undefined;
    this.documentRoom = undefined;
    this.assistance.reset();
    this.closeDesktop();
    if (!this.running || stage === "denied") this.forgetPreparation();
    this.disconnect();
    this.conversation?.clear();
    this.connection = undefined;
    this.generation = 0;
    this.update({
      ...initial(),
      stage,
      reconnectHint: undefined,
      needsPermission: undefined,
      closedLabel:
        stage === "closed"
          ? (label ?? (invited ? "邀请已结束" : "本次支持已结束"))
          : undefined,
      room: undefined,
      name: undefined,
      reachable: undefined,
      invitee: undefined,
      preparation: this.prepared ? { phase: "ready" } : undefined,
      error: undefined,
      rows: undefined,
      logsLoading: false,
      logsError: false,
    });
  }
  private finishPending() {
    const room = this.pendingEnd;
    if (!room) return Promise.resolve(true);
    if (!this.ending) {
      this.ending = this.send("end", { room })
        .then(
          (out) => out.state === "closed" || out.state === "idle",
          (error) => String(error) === "CONFLICT",
        )
        .then((finished) => {
          if (finished && this.pendingEnd === room) {
            this.resume.clear(this.device, room, true);
            this.pendingEnd = undefined;
            if (
              this.snapshot.stage === "closed" &&
              this.snapshot.closedLabel === "正在撤回邀请"
            )
              this.update({ closedLabel: "已撤回邀请", error: undefined });
          }
          this.ending = undefined;
          return finished;
        });
    }
    return this.ending;
  }
  end() {
    const { room, stage } = this.snapshot;
    if (!room) return;
    this.closedRoom = room;
    this.pendingEnd = room;
    this.remember("ending", room);
    void this.finishPending();
    this.close(
      this.staff ? "closed" : "idle",
      stage === "invited" ? "正在撤回邀请" : undefined,
    );
    this.schedule(1500);
  }
  reset() {
    const suspended = this.snapshot.stage === "denied";
    if (suspended) {
      this.close("denied");
      this.update({ stage: "idle" });
      this.restore();
    } else this.close("idle");
    this.schedule(0);
  }
  private observeLink(event: LinkEvent) {
    if (!this.running || !this.snapshot.room || !this.generation) return;
    void invoke("mosshub_ui_event", {
      action: "support_ice_" + event,
    }).catch(() => {});
  }
  private recover(reason: LinkFailure = "lost", localOnly = false) {
    if (!this.running || !this.snapshot.room || !this.generation) return;
    this.observeLink(reason);
    const reconnectHint =
      reason === "signal" ? "暂时无法联系支持服务，正在重试" :
      reason === "wait" ? "还没收到对方的连接响应，正在重试" :
      reason === "lost" ? "连接已中断，正在重新连接" :
      this.mossnetRoom === this.snapshot.room ? "支持连接暂时中断，正在重新连接" :
      localOnly ? "未获取到公网映射地址，正在重新协商。若持续失败，请尝试更换网络" :
      "双方未能建立直连，正在重试。若持续失败，请尝试更换网络";
    ++this.current;
    this.disconnect();
    this.update({
      stage: "reconnecting",
      reconnectHint,
      busy: false,
      rows: undefined,
      logsLoading: false,
      logsError: false,
    });
    this.schedule(this.connection?.retryDelay() ?? 1000);
  }
  // Rejoining restores conversation only. Remote actions require a fresh,
  // visible approval in this process, on the same authenticated room.
  async allowTools() {
    const { room, stage, needsPermission, busy } = this.snapshot;
    if (!this.running || this.staff || !needsPermission || !room || busy ||
        room !== this.acceptedRoom || stage !== "online" || !this.connection?.online) return;
    const id = ++this.current;
    const generation = this.generation;
    clearTimeout(this.timer);
    this.update({ busy: true, error: undefined });
    try {
      const poll = await this.send("poll", { room, generation, connected: true });
      if (id !== this.current) return;
      if (poll.state !== "accepted" || poll.room !== room || poll.generation !== generation || poll.peerAway ||
          (this.mossnetRoom === room && poll.mossnet !== true))
        return;
      this.desktopRoom = this.documentRoom = room;
      const grant = await this.send("accept", { room, generation });
      if (id !== this.current) return;
      if (grant.state !== "accepted" || grant.room !== room || grant.generation !== generation ||
          (this.mossnetRoom === room && grant.mossnet !== true))
        throw new Error("changed");
      this.assistance.grant(room, true, true);
      this.update({ needsPermission: false, stage: "reconnecting", reconnectHint: "正在连接远程协助" });
      this.disconnect();
    } catch {
      if (id !== this.current) return;
      this.closeDesktop();
      this.documentRoom = undefined;
      this.update({ error: "暂时无法启用远程协助，请稍后再试" });
    } finally {
      if (id === this.current) {
        this.update({ busy: false });
        this.schedule(0);
      }
    }
  }
  async logs() {
    if (
      !this.staff ||
      this.snapshot.stage !== "online" ||
      this.snapshot.logsLoading
    )
      return;
    const room = this.snapshot.room;
    const generation = this.generation;
    const active = () =>
      this.snapshot.room === room &&
      this.generation === generation &&
      this.snapshot.stage === "online";
    this.update({ logsLoading: true, logsError: false });
    try {
      const res = await this.send("logs");
      if (active()) this.update({ rows: res.rows ?? [], logsLoading: false });
    } catch (e) {
      if (!active()) return;
      if (["DENIED", "EXPIRED"].includes(String(e))) {
        this.close("denied");
        this.schedule(30000);
      } else
        this.update({ rows: undefined, logsError: true, logsLoading: false });
    }
  }
  async run(
    action: "poll" | "invite" | "accept",
    email?: string,
    agreement?:
      | typeof protocol
      | typeof documentAgreement
      | typeof desktopAgreement,
  ): Promise<void> {
    if (!this.running || this.snapshot.busy) return;
    if (this.snapshot.stage === "denied" && action === "poll") {
      this.update({ stage: "idle" });
      this.restore();
    }
    if (!this.staff && !this.prepared) {
      if (action !== "poll") return;
      if (this.pendingEnd) {
        if (!(await this.finishPending())) this.schedule(2500);
      } else if (this.rejoin) await this.prepare(true);
      return;
    }
    if (action === "invite" && (!this.staff || this.snapshot.room)) return;
    if (
      action === "accept" &&
      (this.staff ||
        this.snapshot.stage !== "invited" ||
        !this.prepared ||
        this.snapshot.preparation?.phase !== "ready" ||
        this.snapshot.reachable !== true)
    )
      return;
    if (action === "accept") {
      this.acceptedRoom = this.snapshot.room;
      this.remember("joined", this.acceptedRoom);
      this.desktopRoom =
        agreement === desktopAgreement ? this.acceptedRoom : undefined;
      this.documentRoom =
        agreement === documentAgreement || agreement === desktopAgreement
          ? this.acceptedRoom
          : undefined;
      if (
        (agreement === protocol ||
          agreement === documentAgreement ||
          agreement === desktopAgreement) &&
        this.acceptedRoom
      )
        this.assistance.grant(
          this.acceptedRoom,
          agreement === documentAgreement || agreement === desktopAgreement,
          agreement === desktopAgreement,
        );
    }
    const id = ++this.current;
    clearTimeout(this.timer);
    if (action !== "poll") this.update({ busy: true, error: undefined });
    try {
      // Don't refresh an abandoned room when ending it coincides with an outage.
      if (this.pendingEnd) {
        const finished = await this.finishPending();
        if (id !== this.current || !this.running) return;
        if (!finished) throw "OFFLINE";
      }
      if (action === "invite") this.remember("inviting");
      let out = await this.send(action, {
        generation: this.generation,
        connected:
          action === "poll" && this.snapshot.stage === "online"
            ? true
            : undefined,
        email: action === "invite" ? email : undefined,
      });
      if (id !== this.current || !this.running) return;
      // A restarted process has no live ICE state. Never feed its predecessor's
      // offer/answer to a new peer. Concurrent restarts converge on the server.
      if (out.state === "accepted" && out.room && out.generation &&
          (this.staff || this.acceptedRoom === out.room) &&
          (!this.snapshot.room || this.snapshot.room === out.room)) {
        if (out.generation < this.generation) return;
        // A missing capability cannot reopen SDP for a room locked to MossNet.
        // Only the authenticated control path may confirm the room again.
        if (this.mossnetRoom === out.room && out.mossnet !== true) {
          if (this.connection?.active) this.recover("signal");
          return;
        }
        if (out.peerAway) {
          if (!this.peerAway || (out.mossnet === true && this.mossnetRoom !== out.room)) {
            if (out.mossnet === true) this.mossnetRoom = out.room;
            this.disconnect();
            this.remember("joined", out.room);
          }
          this.peerAway = true;
          this.rejoin = true;
          this.update({
            room: out.room, name: out.name, stage: "reconnecting", reachable: true,
            reconnectHint: "对方暂时离线，回来后会自动连接", error: undefined,
          });
          return;
        }
        this.peerAway = false;
        // MossNet owns the network restart. Reopen a fresh local link in the
        // authenticated generation instead of generating new offers on every retry.
        if (out.mossnet === true) this.rejoin = false;
        if (this.rejoin) {
          const room = out.room;
          const generation = out.generation;
          out = await this.send("restart", { room, generation });
          if (id !== this.current || !this.running) return;
          if (out.state === "accepted" &&
              (out.room !== room || !out.generation || out.generation <= generation || out.peerAway)) return;
          this.rejoin = false;
        }
      }
      // Check that consent is still active. If the other end has already
      // recovered, join its new generation without requesting a second one.
      if (
        action === "poll" &&
        this.generation &&
        this.connection &&
        !this.connection.active &&
        this.snapshot.stage === "reconnecting" &&
        out.state === "accepted" &&
        out.mossnet !== true &&
        this.mossnetRoom !== out.room &&
        out.room === this.snapshot.room &&
        out.generation === this.generation
      ) {
        out = await this.connection.restart(this.generation);
        if (id !== this.current || !this.running) return;
        if (out.state === "accepted" && out.generation === this.generation) {
          this.recover();
          return;
        }
      }
      if (out.state === "closed") {
        this.close();
        this.schedule(2500);
        return;
      }
      if (out.state === "idle") {
        if (!this.snapshot.room && this.staff) {
          this.resume.clear(this.device);
          this.rejoin = false;
        }
        if (this.snapshot.room) {
          this.close();
          this.schedule(2000);
          return;
        }
        this.update({
          stage: this.snapshot.stage === "closed" ? "closed" : "idle",
          reachable: true,
          error:
            action !== "poll" || this.snapshot.error === "支持服务暂不可用"
              ? undefined
              : this.snapshot.error,
        });
        return;
      }
      if (!out.room || out.room === this.closedRoom) return;
      if (
        this.generation &&
        (out.room !== this.snapshot.room || out.state !== "accepted")
      ) {
        this.close();
        this.schedule(1000);
        return;
      }
      if (out.state === "invited") {
        this.rejoin = false;
        if (this.staff) this.remember("inviting", out.room);
        else if (this.acceptedRoom) {
          // The app may have exited before an acceptance reached the server.
          // A still-pending invitation always requires another explicit click.
          this.resume.clear(this.device, out.room);
          this.acceptedRoom = this.documentRoom = undefined;
          this.assistance.reset();
          this.closeDesktop();
        }
        this.update({
          needsPermission: undefined,
          room: out.room,
          name: out.name,
          reachable: true,
          invitee:
            this.staff && action === "invite" && email
              ? email.replace(/^(.).*@/u, "$1•••@")
              : this.snapshot.invitee,
          stage: out.state,
          error: undefined,
        });
        return;
      }
      if (out.state !== "accepted" || !out.generation ||
          (this.snapshot.room && out.room !== this.snapshot.room)) return;
      // Never start a customer connection from a poll without a local acceptance.
      if (!this.staff && this.acceptedRoom !== out.room) {
        if (this.snapshot.stage === "invited") this.close();
        return;
      }
      // A legacy restart can itself be the first response to select MossNet.
      const switched = out.mossnet === true && this.mossnetRoom !== out.room;
      if (switched) this.mossnetRoom = out.room;
      if (switched || !this.connection || this.snapshot.stage === "invited")
        this.remember("joined", out.room);
      if (!this.connection) {
        const Connection = this.staff
          ? (await loadConnection()).SupportConnection
          : this.prepared;
        if (id !== this.current || !this.running || !Connection) return;
        const device = this.device;
        this.connection = new Connection(this.staff, {
          signal: (action, extra) => this.send(action, extra),
          net: (request) =>
            invoke<NetReply>("mosshub_support_net", {
              userId: this.userId,
              request: { ...request, device, staff: this.staff },
            }),
          denied: () => {
            this.close("denied");
            this.schedule(30000);
          },
          lost: (reason, localOnly) => this.recover(reason, localOnly),
          observe: (event) => this.observeLink(event),
          messages: (messages, incoming) =>
            this.update({
              messages,
              unread: this.snapshot.unread + Number(incoming && !this.viewing),
            }),
          pathChanged: (route) => this.update({ route }),
          open: (tools, path) => {
            this.observeLink(this.snapshot.stage === "reconnecting" ? "restored" : "open");
            this.update({
              stage: "online", reconnectHint: undefined,
              route: path ?? (this.connection?.onMossNet ? "mossnet" : "legacy"),
            });
            if (tools && this.snapshot.room)
              this.assistance.attach(
                tools,
                this.snapshot.room,
                this.generation,
              );
          },
        });
      }
      this.update({
        room: out.room,
        name: out.name,
        reachable: true,
        error: undefined,
      });
      if (this.generation !== out.generation ||
          (this.connection.active && this.connection.onMossNet !== (out.mossnet === true))) {
        const reconnecting = this.generation > 0 || this.snapshot.stage === "reconnecting";
        this.disconnect();
        this.generation = out.generation;
        this.update({
          stage: reconnecting ? "reconnecting" : "connecting",
          rows: undefined,
          logsLoading: false,
          logsError: false,
        });
      }
      this.connection.renew();
      if (this.snapshot.stage !== "online")
        await this.connection.negotiate(out);
    } catch (e) {
      if (id !== this.current) return;
      const code = String(e);
      if (code === "DENIED" || code === "EXPIRED") {
        this.close("denied");
        this.schedule(30000);
        return;
      }
      if (this.generation) {
        // A temporary failure of the control path does not invalidate a
        // healthy direct connection. Only a successful poll renews its lease.
        if (
          action === "poll" &&
          code === "OFFLINE" &&
          this.snapshot.stage === "online" &&
          this.connection?.online
        ) {
          this.update({ reachable: false });
          return;
        }
        this.recover(code === "OFFLINE" ? "signal" : "failed");
        return;
      }
      if (this.rejoin && this.snapshot.room) {
        this.update({ stage: "reconnecting", reachable: false, reconnectHint: "网络暂时中断，恢复后会自动连接" });
        return;
      }
      if (code === "CONFLICT" && this.snapshot.room) {
        if (action === "accept" && this.acceptedRoom === this.snapshot.room) {
          // An earlier acceptance may already have reached the service.
          // Read that exact room before clearing the resume record.
          this.assistance.reset();
          this.closeDesktop();
          this.documentRoom = undefined;
          this.rejoin = true;
          this.update({ stage: "reconnecting", needsPermission: true, reconnectHint: "正在确认会话状态" });
          return;
        }
        this.close();
        this.schedule(1000);
        return;
      }
      this.update({
        reachable: ["BUSY", "INVALID", "CONFLICT"].includes(code),
        error:
          code === "BUSY"
            ? "请稍后再试"
            : code === "INVALID"
              ? "请输入完整邮箱"
              : code === "CONFLICT"
                ? "暂时无法送达，请核对邮箱并确认对方在线。"
                : "支持服务暂不可用",
      });
    } finally {
      if (id === this.current) {
        if (this.snapshot.busy) this.update({ busy: false });
        const { room, stage } = this.snapshot;
        if (this.pendingEnd || stage === "invited") this.schedule(2500);
        else if (!room)
          this.schedule(this.staff ? 6000 : this.waiting ? 3000 : 12000);
        else if (this.peerAway) this.schedule(4000);
        else if (stage === "online")
          this.schedule(this.snapshot.reachable === false ? 2000 : 12000);
        else this.schedule(1200);
      }
    }
  }
}
