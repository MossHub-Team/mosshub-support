// A device may resume only a room it initiated or explicitly accepted. Do not
// persist the transcript, SDP, staff tools, consent flags or an account token.
export type SessionMarker = {
  device: string;
  room: string;
  phase: "inviting" | "joined" | "ending";
  mossnet?: true;
};

const id = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export class SupportResume {
  private readonly key: string;

  constructor(user: string, private readonly staff: boolean) {
    this.key = "mosshub.support.resume.1." + (staff ? "agent." : "customer.") + user;
  }

  read(): SessionMarker | undefined {
    try {
      const record = JSON.parse(localStorage.getItem(this.key) ?? "null");
      if (!record || !id.test(record.device) || typeof record.room !== "string") return;
      const inviting = this.staff && record.phase === "inviting";
      if (!inviting && record.phase !== "joined" && record.phase !== "ending") return;
      if (!id.test(record.room) && !(inviting && !record.room)) return;
      return {
        device: record.device, phase: record.phase, room: record.room,
        mossnet: record.phase === "joined" && record.mossnet === true ? true : undefined,
      };
    } catch {
      return;
    }
  }

  write(record: SessionMarker) {
    try {
      const data = JSON.stringify(record);
      if (localStorage.getItem(this.key) !== data) localStorage.setItem(this.key, data);
      return true;
    } catch {
      return false;
    }
  }

  clear(device: string, room?: string, ended = false) {
    const saved = this.read();
    if (!saved || saved.device !== device || (room && saved.room && saved.room !== room)) return;
    if ((saved.phase === "ending") !== ended) return;
    try {
      localStorage.removeItem(this.key);
    } catch {
      // The server is authoritative. A stale marker can only see a closed room.
    }
  }
}
