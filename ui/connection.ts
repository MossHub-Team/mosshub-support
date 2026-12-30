// Standalone ES module. Customer builds stage this chunk outside the installer.
// Importing it must have no side effects. Only an accepted room can connect.
import type { Command, Response } from "./support";
import { Conversation, type Message } from "./conversation";
import { MossNetLink, type MossNetPath, type NetCall, type OrderedChannel } from "./mossnet";

export type LinkFailure = "timeout" | "failed" | "lost" | "signal" | "wait";
export type LinkEvent = LinkFailure | "default" | "mapped" | "local" | "empty" | "open" | "restored";

// Same discovery endpoint as the accounts service. An omitted ICE field on a
// rolling deployment must not reduce both peers to mDNS-only negotiation.
const defaultStun = "stun:stun.cloudflare.com:3478";
const mapped = (sdp: string) => /^a=candidate:.* typ (srflx|relay)\b/m.test(sdp);

interface Hooks {
  signal(
    action: "offer" | "answer" | "restart",
    extra: Partial<Command>,
  ): Promise<Response>;
  messages(messages: Message[], incoming: boolean): void;
  net: NetCall;
  denied(): void;
  open(tools?: OrderedChannel, path?: MossNetPath): void;
  pathChanged?(path: MossNetPath): void;
  lost(reason?: LinkFailure, localOnly?: boolean): void;
  observe?(event: LinkEvent): void;
}

const gathering = (pc: RTCPeerConnection) =>
  new Promise<void>((resolve) => {
    if (pc.iceGatheringState === "complete") return resolve();
    const done = () => {
      clearTimeout(timer);
      pc.removeEventListener("icegatheringstatechange", onState);
      resolve();
    };
    const onState = () => {
      if (pc.iceGatheringState === "complete") done();
    };
    // We signal one SDP per generation, not trickle ICE. Give late STUN
    // replies time to arrive, without keeping a usable address waiting.
    let timer = setTimeout(() => {
      if (mapped(pc.localDescription?.sdp ?? "")) done();
      else timer = setTimeout(done, 3000);
    }, 5000);
    pc.addEventListener("icegatheringstatechange", onState);
  });

export class SupportConnection {
  private connectTimer?: ReturnType<typeof setTimeout>;
  private lossTimer?: ReturnType<typeof setTimeout>;
  private peer?: RTCPeerConnection;
  private net?: MossNetLink;
  private channel?: OrderedChannel;
  private sent = false;
  private lease?: ReturnType<typeof setTimeout>;
  private recoveryDelay = 1000;
  private localOnly = false;

  readonly conversation: Conversation;

  constructor(
    private readonly staff: boolean,
    private readonly hooks: Hooks,
  ) {
    this.conversation = new Conversation(hooks.messages, hooks.lost);
  }

  restart(generation: number) {
    return this.hooks.signal("restart", { generation });
  }

  get active() {
    return !!this.peer || !!this.net;
  }
  get onMossNet() {
    return !!this.net;
  }
  get online() {
    return this.channel?.readyState === "open";
  }

  renew() {
    clearTimeout(this.lease);
    this.lease = setTimeout(() => this.hooks.lost("signal"), 35000);
  }

  retryDelay() {
    const delay = this.recoveryDelay;
    this.recoveryDelay = Math.min(8000, delay * 2);
    return delay;
  }

  disconnect() {
    clearTimeout(this.connectTimer);
    clearTimeout(this.lossTimer);
    clearTimeout(this.lease);
    const peer = this.peer;
    const net = this.net;
    this.net = undefined;
    this.peer = undefined;
    this.channel = undefined;
    this.conversation.attach();
    this.sent = false;
    this.localOnly = false;
    peer?.close();
    net?.close();
  }
  async linkQuality() {
    if (this.net) return this.net.quality();
    const peer = this.peer;
    if (!peer || !this.channel) throw new Error("offline");
    const stats = await peer.getStats();
    let active: string | undefined;
    stats.forEach((row) => {
      if (row.type === "transport" && row.selectedCandidatePairId)
        active = row.selectedCandidatePairId;
    });
    let rtt = -1,
      bandwidth = -1;
    const measure = (n: number) =>
      Number.isFinite(n) && n >= 0 ? Math.min(2147483647, Math.round(n)) : -1;
    stats.forEach((row) => {
      if (
        row.type !== "candidate-pair" ||
        row.state !== "succeeded" ||
        (active ? row.id !== active : !row.nominated)
      )
        return;
      rtt = measure(row.currentRoundTripTime * 1000);
      bandwidth = measure(row.availableOutgoingBitrate / 1000);
    });
    if (peer !== this.peer || !this.channel) throw new Error("changed");
    return {
      kind: "link" as const,
      rtt,
      bandwidth,
      queued: measure(this.channel.bufferedAmount),
    };
  }
  async negotiate(out: Response) {
    if (out.mossnet === true) {
      if (this.net) return;
      if (this.peer || out.state !== "accepted" || !out.room || !out.generation)
        throw Error("invalid room");
      const link = new MossNetLink(out.room, out.generation, this.hooks.net, {
        open: (chat, file, assist, path) => {
          if (this.net !== link) return;
          this.channel = chat;
          this.recoveryDelay = 1000;
          this.conversation.attach(chat, file);
          if (this.net === link) this.hooks.open(assist, path);
        },
        pathChanged: (path) => {
          if (this.net === link) this.hooks.pathChanged?.(path);
        },
        failed: (reason) => {
          if (this.net !== link) return;
          if (reason === "denied") this.hooks.denied();
          else this.hooks.lost(reason);
        },
      });
      this.net = link;
      void link.start();
      return;
    }
    if (this.net) return;
    const pc = this.peer ?? this.createPeer(out.stun);
    if (!this.staff && !out.sdp) return;
    if (!pc.localDescription) {
      if (!this.staff)
        await pc.setRemoteDescription({ type: "offer", sdp: out.sdp! });
      const local = this.staff
        ? await pc.createOffer()
        : await pc.createAnswer();
      if (this.peer !== pc) return;
      await pc.setLocalDescription(local);
      await gathering(pc);
    }
    if (this.peer !== pc) return;
    if (!this.sent) {
      const sdp = pc.localDescription!.sdp;
      const hasCandidate = /^a=candidate:/m.test(sdp);
      this.localOnly = !mapped(sdp);
      this.hooks.observe?.(!hasCandidate ? "empty" : this.localOnly ? "local" : "mapped");
      // A LAN-only offer can still work. Never discard it solely for lacking STUN.
      this.sent = true;
      await this.hooks.signal(this.staff ? "offer" : "answer", {
        sdp,
        generation: out.generation,
      });
    }
    if (this.peer === pc && this.staff && out.sdp && !pc.remoteDescription) {
      await pc.setRemoteDescription({ type: "answer", sdp: out.sdp });
    }
  }
  private createPeer(stun?: string) {
    const configured = stun?.trim();
    const urls = configured && /^stuns?:[a-zA-Z0-9.-]+(:[0-9]{1,5})?$/.test(configured)
      ? configured : defaultStun;
    if (urls !== configured) this.hooks.observe?.("default");
    const pc = new RTCPeerConnection({ iceServers: [{ urls }] });
    this.peer = pc;
    // Reserve a separate ordered SCTP stream for bulk data. No frames go to
    // this stream until both peers confirm support on the original channel.
    let bulk: RTCDataChannel | undefined;
    try {
      bulk = pc.createDataChannel("mosshub-files-v2", {
        negotiated: true,
        id: 12,
        ordered: true,
      });
    } catch {
      /* Legacy runtimes continue on the original stream. */
    }
    let assistance: RTCDataChannel | undefined;
    try {
      assistance = pc.createDataChannel("mosshub-assist-v1", {
        negotiated: true,
        id: 14,
        ordered: true,
      });
    } catch {
      /* Optional. Chat and file transfers remain available. */
    }
    this.connectTimer = setTimeout(() => {
      if (pc === this.peer && !this.online)
        this.hooks.lost(pc.remoteDescription ? "timeout" : "wait", this.localOnly);
    }, 25000);
    const bind = (channel: RTCDataChannel) => {
      if (
        this.peer !== pc ||
        this.channel ||
        channel.label !== "mosshub-support-v1"
      ) {
        channel.close();
        return;
      }
      this.channel = channel;
      let opened = false;
      const open = () => {
        // Chromium may already report "open" inside ondatachannel, then
        // deliver the actual open event for the very same channel.
        if (opened || pc !== this.peer) return;
        opened = true;
        clearTimeout(this.connectTimer);
        this.recoveryDelay = 1000;
        this.conversation.attach(channel, bulk);
        this.hooks.open(
          assistance !== channel && assistance !== bulk
            ? assistance
            : undefined,
        );
      };
      channel.onopen = open;
      if (channel.readyState === "open") open();
      channel.onclose = () => {
        if (pc === this.peer) this.hooks.lost(opened ? "lost" : "failed", this.localOnly);
      };
    };
    pc.oniceconnectionstatechange = () => {
      if (pc === this.peer && pc.iceConnectionState === "failed")
        this.hooks.lost("failed", this.localOnly);
    };
    pc.onconnectionstatechange = () => {
      if (pc !== this.peer) return;
      clearTimeout(this.lossTimer);
      if (pc.connectionState === "disconnected") {
        this.lossTimer = setTimeout(() => {
          if (this.peer === pc && pc.connectionState === "disconnected")
            this.hooks.lost("lost", this.localOnly);
        }, 2500);
      } else if (
        pc.connectionState === "failed" ||
        pc.connectionState === "closed"
      )
        this.hooks.lost("failed", this.localOnly);
    };
    if (this.staff)
      bind(pc.createDataChannel("mosshub-support-v1", { ordered: true }));
    else pc.ondatachannel = (e) => bind(e.channel);
    return pc;
  }
}
