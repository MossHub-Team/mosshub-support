import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  BadgeCheck,
  Copy,
  FileText,
  Headset,
  Image as Picture,
  LockKeyhole,
  Mail,
  Paperclip,
  Quote,
  RefreshCw,
  Send,
  ShieldCheck,
  Check,
  UserRound,
  X,
} from "lucide-react";
import type { SupportClient, Status, LogRow } from "./support";
import type { Preparation } from "./preparation";
import { Activity, ActivityHistory } from "./AssistanceActivity";
import { NativeCodex, useNativeCodex, type CodexAccess } from "./NativeCodex";
import { desktopAgreement as agreement } from "./desktopTools";
import type { Attachment, Message } from "./conversation";
import { chatImageType, imageAccept, maxFile } from "./chatImage";
import { ImagePreview } from "./ChatImagePreview";
import { EndSupport } from "./SupportEntry";
import { ConnectionScene } from "./ConnectionScene";
import { ChatScreenshot } from "./ChatScreenshot";

import "./support.css";
import "./assistance.css";

const btn = "mh-button";
const primary = btn + " mh-primary";
const quiet = btn + " mh-quiet";
const legal = (page: "privacy" | "terms") =>
  new URL("/" + page + "#remote-support", window.location.origin).href;

function Fold() {
  return (
    <svg className="mh-fold" viewBox="0 0 170 130" aria-hidden="true">
      {Array.from({ length: 25 }, (_, i) => (
        <path
          key={i}
          d={`M ${i * 2.2} 136 L ${52 + i * 2.2} ${44 - i * 0.94} L ${98 + i * 1.65} ${105 - i * 0.8} L ${160 + i * 1.5} -12`}
        />
      ))}
    </svg>
  );
}

function Identity({
  children,
  person = "客户",
}: {
  children?: ReactNode;
  person?: string;
}) {
  return (
    <div className="identity">
      <span className="profile">
        <UserRound size={16} />
      </span>
      <bdi title={person}>{person}</bdi>
      {children}
    </div>
  );
}
function Intro({
  children,
  title,
  action,
  symbol = <Headset size={22} />,
}: {
  children?: ReactNode;
  title: string;
  action: ReactNode;
  symbol?: ReactNode;
}) {
  return (
    <section className="mh-card mh-wallet-summary intro">
      <Fold />
      <div className="feature-icon">{symbol}</div>
      <h2>{title}</h2>
      {children}
      <div className="intro-actions">{action}</div>
    </section>
  );
}

function Legal({
  open,
  inline = false,
}: {
  open: (url: string) => void;
  inline?: boolean;
}) {
  function link(page: "terms" | "privacy", label: string) {
    const url = legal(page);
    return (
      <a
        href={url}
        onClick={(event) => {
          event.preventDefault();
          open(url);
        }}
      >
        {label}
      </a>
    );
  }
  return (
    <div className="legal">
      {link("terms", "《服务条款》")}
      {inline && "和"}
      {link("privacy", "《隐私政策》")}
    </div>
  );
}

function CustomerEmail({ email }: { email: string }) {
  const address = useRef<HTMLSpanElement>(null);
  const [label, setLabel] = useState("复制邮箱");
  useEffect(() => {
    if (label === "复制邮箱") return;
    const timer = setTimeout(() => setLabel("复制邮箱"), 2000);
    return () => clearTimeout(timer);
  }, [label]);
  async function copy() {
    if (!email) return;
    try {
      await navigator.clipboard.writeText(email);
      setLabel("已复制");
    } catch {
      if (!address.current) return;
      window.getSelection()?.selectAllChildren(address.current);
      setLabel("请手动复制");
    }
  }
  return (
    <div className="customer-email">
      <span ref={address} dir="ltr" title={email || undefined}>
        {email || "暂未绑定邮箱"}
      </span>
      <button
        className={primary}
        type="button"
        disabled={!email}
        onClick={copy}
      >
        {label === "已复制" ? <Check size={17} /> : <Copy size={17} />}
        <span aria-live="polite">{label}</span>
      </button>
    </div>
  );
}

function StaffStart({
  client,
  state,
  codex,
}: {
  client: SupportClient;
  state: Status;
  codex: CodexAccess;
}) {
  const [address, setAddress] = useState("");
  const [invalid, setInvalid] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const canInvite =
    codex.enabled && !codex.busy && !state.busy && !!address.trim();
  return (
    <form
      className="invite-form"
      noValidate
      onSubmit={async (event) => {
        event.preventDefault();
        if (!canInvite) return;
        if (
          !field.current?.validity.valid ||
          !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address.trim())
        ) {
          field.current?.focus();
          setInvalid(true);
          return;
        }
        // The plugin may have been disabled outside MossHub since the page opened.
        if (!(await codex.apply("status"))) return;
        if (client.read().stage !== "idle" || field.current?.value !== address)
          return;
        void client.run("invite", address.trim());
      }}
    >
      <div className="address-field">
        <Mail size={19} aria-hidden="true" />
        <input
          ref={field}
          type="email"
          id="support-email"
          aria-label="客户邮箱"
          aria-invalid={invalid}
          aria-describedby={invalid ? "support-email-error" : undefined}
          readOnly={state.busy || (codex.enabled && codex.busy)}
          placeholder="输入客户绑定的邮箱"
          spellCheck={false}
          autoComplete="off"
          maxLength={254}
          required
          value={address}
          onChange={(event) => {
            setAddress(event.target.value);
            setInvalid(false);
            client.clearInviteError();
          }}
        />
      </div>
      <button
        className={primary}
        disabled={!canInvite}
        title={!codex.enabled && !codex.busy ? "请先启用 Codex" : undefined}
      >
        {state.busy ? <span className="mh-ring" /> : <Send size={16} />}
        {state.busy ? "正在发送" : "发起远程支持"}
      </button>
      {invalid && (
        <span id="support-email-error" role="alert">
          请输入完整的客户邮箱
        </span>
      )}
    </form>
  );
}

function SupportIllustration({ staff }: { staff: boolean }) {
  const id = useId();
  const paper = `url(#${id}-paper)`;
  const fold = `url(#${id}-fold)`;
  return (
    <svg
      className="support-paper"
      viewBox="0 0 168 112"
      fill="none"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={id + "-paper"} x2="0.4" y2="1">
          <stop stopColor="var(--mh-field-focus)" />
          <stop offset="1" stopColor="var(--mh-blue-wash)" />
        </linearGradient>
        <linearGradient id={id + "-fold"} x2="0.9" y2="1">
          <stop stopColor="var(--mh-blue-wash)" />
          <stop offset="1" stopColor="var(--mh-blue-line)" />
        </linearGradient>
      </defs>
      {staff ? (
        <>
          <path
            fill={fold}
            d="M70 44H137Q150 44 150 57V79Q150 92 137 92H133L134 104L116 92H70Q57 92 57 79V57Q57 44 70 44Z"
          />
          <path
            stroke="var(--mh-bar)"
            strokeWidth="3.5"
            strokeLinecap="round"
            d="M115 64H134M96 74H127"
          />
          <g transform="rotate(-5 65 45)">
            <path
              fill={paper}
              d="M33 12H99Q115 12 115 28V56Q115 72 99 72H54L33 87V72Q17 72 17 56V28Q17 12 33 12Z"
            />
            <path
              stroke="var(--mh-bar-accent)"
              strokeWidth="8"
              strokeLinecap="round"
              d="M47 42h.1M66 42h.1M85 42h.1"
            />
          </g>
        </>
      ) : (
        <>
          <path
            fill={fold}
            d="M26 44L77 10Q84 5 91 10L142 44V94Q142 102 134 102H34Q26 102 26 94Z"
          />
          <g transform="rotate(-7 84 58)">
            <rect x="40" y="17" width="88" height="72" rx="6" fill={paper} />
            <circle cx="84" cy="37" r="12" fill="currentColor" />
            <path
              stroke="var(--mh-bar)"
              strokeWidth="2.4"
              strokeLinecap="round"
              strokeOpacity=".62"
              d="M58 54H110M65 61H103"
            />
          </g>
          <path
            d="M26 44L84 79L142 44V94Q142 102 134 102H34Q26 102 26 94Z"
            fill={fold}
          />
          <path
            d="M28 100L76 69Q84 64 92 69L140 100Q138 102 134 102H34Q30 102 28 100Z"
            fill={paper}
          />
        </>
      )}
    </svg>
  );
}

interface SupportPageProps {
  client: SupportClient;
  open: (url: string) => void;
  profile: string;
  avatar?: ReactNode;
  email?: string | null;
}

function SupportLobby({
  client,
  state,
  codex,
  profile,
  avatar,
  email,
  open,
}: SupportPageProps & { state: Status; codex: CodexAccess }) {
  const { staff } = client;
  const consentId = useId();
  useEffect(() => {
    const watch = () => client.waitForInvite(!document.hidden);
    watch();
    document.addEventListener("visibilitychange", watch);
    return () => {
      client.waitForInvite(false);
      document.removeEventListener("visibilitychange", watch);
    };
  }, [client]);
  const invited = state.stage === "invited";
  const customerInvite = invited && !staff;
  const offline = state.reachable === false;
  if (!staff && state.preparation?.phase !== "ready") {
    return (
      <PrepareSupport client={client} prep={state.preparation} open={open} />
    );
  }
  const address = email?.trim() ?? "";
  const status = offline ? "离线" : state.reachable ? "在线" : "连接中";
  const hint = staff
    ? "客户接受邀请后，双方将建立加密连接。"
    : invited
      ? "授权仅限本次支持。断网或重启后会话自动恢复，你可随时结束。"
      : "接受邀请后才会连接，随时可以结束。";
  return (
    <div className="mh-card support-lobby" data-waiting={!staff && !invited}>
      <div className="mh-wallet-summary support-account">
        <Fold />
        <div className="account-line">
          <span className="account-avatar">
            {avatar ??
              (staff ? <Headset size={25} /> : <UserRound size={25} />)}
          </span>
          <span className="account-name" title={profile}>
            {!staff && profile === address ? "MossHub 账户" : profile}
          </span>
          {staff && <BadgeCheck size={18} aria-label="客服" />}
          <span className="presence" data-ready={state.reachable} role="status">
            <span className="mh-dot" />
            {status}
          </span>
          {staff && !invited && (
            <NativeCodex codex={codex} disabled={state.busy} />
          )}
        </div>
        {staff ? (
          invited ? (
            <div className="sent-address">
              <Mail size={20} aria-hidden="true" />
              <span title={state.invitee}>{state.invitee ?? "邀请已发出"}</span>
            </div>
          ) : (
            <StaffStart client={client} state={state} codex={codex} />
          )
        ) : (
          <CustomerEmail key={address} email={address} />
        )}
        {state.error && !offline ? (
          <p className="support-error" role="alert">
            {state.error}
          </p>
        ) : !staff && address && !invited ? (
          <p className="support-prepared">
            <Check size={15} /> 已准备好，请将邮箱发给客服。
          </p>
        ) : null}
      </div>

      <div className="invitation-slot" aria-live="polite">
        {customerInvite ? (
          <div className="permission">
            <div className="agent-name">
              <Headset size={21} />
              {state.name && <bdi title={state.name}>{state.name}</bdi>}
              <span>MossHub 客服</span>
              <BadgeCheck size={17} />
            </div>
            <div className="assist-consent">
              <p>是否接受客服和 AI 助手的远程支持？</p>
              <div className="consent-terms" id={consentId}>
                <span>点击「同意并连接」即表示你同意</span>
                <Legal open={open} inline />
              </div>
            </div>
            <div className="intro-actions">
              <button className={btn} onClick={() => client.end()}>
                拒绝
              </button>
              <button
                className={primary}
                aria-describedby={consentId}
                disabled={state.busy || offline}
                onClick={() => void client.run("accept", undefined, agreement)}
              >
                同意并连接
              </button>
            </div>
          </div>
        ) : invited ? (
          <>
            <ConnectionScene phase="waiting" />
            <button className={btn} onClick={() => client.end()}>
              撤回邀请
            </button>
          </>
        ) : !state.reachable && !offline ? (
          <ConnectionScene phase="service" />
        ) : (
          <>
            <SupportIllustration staff={staff} />
            <p>
              {offline
                ? "暂时无法连接，正在重试"
                : staff
                  ? "暂无支持会话"
                  : "等待客服连接"}
            </p>
          </>
        )}
        {invited && offline && <span role="alert">暂时无法连接，正在重试</span>}
      </div>

      <div className="support-notice">
        <span>
          <ShieldCheck size={17} />
          {hint}
        </span>
        {!customerInvite && <Legal open={open} />}
      </div>
    </div>
  );
}

function PrepareSupport({
  client,
  prep,
  open,
}: {
  client: SupportClient;
  prep?: Preparation;
  open: (url: string) => void;
}) {
  const preparing = !!prep && prep.phase !== "failed";
  return (
    <div className="mh-card support-setup">
      <div className="support-setup-body">
        <SupportIllustration staff={false} />
        <h2>{preparing ? "正在准备远程支持" : "远程技术支持"}</h2>
        <div className="support-setup-detail" role="status">
          {prep ? (
            <PreparationStatus prep={prep} />
          ) : (
            <p>先准备连接组件和协助运行环境，再将账户邮箱发给客服。</p>
          )}
        </div>
        {preparing ? (
          <button
            key="cancel"
            className={btn}
            type="button"
            onClick={() => client.cancelPreparation()}
          >
            取消准备
          </button>
        ) : (
          <button
            key="start"
            type="button"
            className={primary}
            onClick={() => void client.prepare()}
          >
            <Headset size={17} aria-hidden="true" />
            {prep ? "重新准备" : "准备远程支持"}
          </button>
        )}
      </div>
      <div className="support-notice">
        <span>
          <ShieldCheck size={17} />
          只有你同意邀请后，客服才能连接。
        </span>
        <Legal open={open} />
      </div>
    </div>
  );
}

function PreparationStatus({ prep }: { prep: Preparation }) {
  if (prep.phase === "ready") return null;
  if (prep.phase === "failed") {
    const reason =
      prep.error === "network"
        ? "下载中断，请检查网络"
        : prep.error === "storage"
          ? "无法写入组件，请检查磁盘空间"
          : prep.error === "integrity"
            ? "组件校验失败"
            : prep.error === "session"
              ? "登录状态已变化，请重新打开技术支持"
              : "组件准备失败，请重试";
    return (
      <span className="support-error" role="alert">
        {reason}
      </span>
    );
  }
  const label =
    prep.phase === "downloading"
      ? prep.part === "connection"
        ? "正在下载连接组件"
        : "正在下载协助运行环境"
      : prep.phase === "unpacking"
        ? "正在解压协助组件"
        : "正在校验协助组件";
  const percent = prep.total
    ? Math.floor((100 * (prep.done ?? 0)) / prep.total)
    : undefined;
  return (
    <div className="support-preparing">
      <span>
        {label}
        {percent != null && " · " + percent + "%"}
      </span>
      <progress aria-label={label} max={100} value={percent} />
    </div>
  );
}

function LogPane({
  state,
  client,
  close,
}: {
  state: Status;
  client: SupportClient;
  close: () => void;
}) {
  const activity = useSyncExternalStore(
    client.assistance.subscribe,
    client.assistance.read,
  );
  const inspectedRows = useRef<LogRow[]>();
  const refreshSummary = useRef(false);
  // Read the existing MossHub snapshot only after the staff member opens
  // the log and the server has confirmed access to this session's records.
  useEffect(() => {
    if (
      !client.staff ||
      state.stage !== "online" ||
      state.logsLoading ||
      state.logsError ||
      !state.rows ||
      inspectedRows.current === state.rows ||
      !activity.ready ||
      activity.pending ||
      activity.thinking
    )
      return;
    inspectedRows.current = state.rows;
    if (!activity.summary || refreshSummary.current)
      void client.assistance.request({ op: "inspect" });
    refreshSummary.current = false;
  }, [
    client,
    state.stage,
    state.logsLoading,
    state.logsError,
    state.rows,
    activity.ready,
    activity.pending,
    activity.thinking,
    activity.summary,
  ]);
  const inspecting = activity.pending?.op === "inspect";
  const version = activity.summary?.version;
  const label = (r: LogRow) =>
    r.result === "ok"
      ? "完成"
      : r.result === "recovered"
        ? "已恢复"
        : r.result === "timeout"
          ? "超时"
          : "未完成";
  return (
    <aside className="logs" aria-label="本次日志">
      <div className="log-title">
        <h2>本次日志</h2>
        <button
          className="mh-icon-button"
          aria-label="刷新日志"
          disabled={state.logsLoading || inspecting || state.stage !== "online"}
          onClick={() => {
            refreshSummary.current = true;
            void client.logs();
          }}
        >
          <RefreshCw size={14} />
        </button>
        <button
          className="mh-icon-button"
          aria-label="收起日志"
          onClick={close}
        >
          <X size={15} />
        </button>
      </div>
      {state.stage !== "online" ? (
        <p>连接恢复后可查看</p>
      ) : state.logsLoading ? (
        <p>正在读取…</p>
      ) : state.logsError ? (
        <p>主站日志暂不可用</p>
      ) : !state.rows?.length ? (
        !activity.history.length && !inspecting && <p>暂无关联记录</p>
      ) : (
        <ul>
          {state.rows.map((r, i) => (
            <li key={i}>
              <span>{r.title}</span>
              <small>
                {r.ms != null && r.ms + " ms · "}
                <span className={r.result === "ok" ? "positive" : ""}>
                  {label(r)}
                </span>
              </small>
            </li>
          ))}
        </ul>
      )}
      {state.stage === "online" && <ActivityHistory state={activity} />}
      <small className="log-origin">
        <LockKeyhole size={13} />
        {inspecting
          ? "正在读取应用摘要…"
          : version && version !== "-"
            ? "MossHub " + version + " · 仅本次协助"
            : "仅本次协助"}
      </small>
    </aside>
  );
}

function save(f: Attachment) {
  if (!f.blob) return;
  const url = URL.createObjectURL(f.blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = f.name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
function messageLabel({ mine, delivered, file }: Message, peer: string) {
  if (!mine) return peer;
  if (file?.status === "cancelled") return "我";
  if (!delivered) return "待确认";
  if (!file || (file.type.startsWith("image/") && file.status === "done"))
    return "已送达";
  return "我";
}
function FileView({
  message,
  client,
}: {
  message: Message;
  client: SupportClient;
}) {
  const f = message.file!;
  const { id, mine } = message;
  const image = f.type.startsWith("image/");
  const label = {
    offered: image ? "发送中" : mine ? "等待接收" : "待接收",
    running: Math.floor((f.offset / f.size) * 100) + "%",
    cancelled: "已取消",
    done: mine ? "已送达" : "已接收",
  };
  const control = (action: "accept" | "cancel") =>
    client.conversation?.control(id, action);
  if (image) {
    return (
      <div className="chat-photo">
        {f.blob && <ImagePreview file={f.blob} name={f.name} />}
        {f.status !== "done" && (
          <div className="photo-progress">
            {!f.blob && <Picture size={15} />}
            <small>{label[f.status]}</small>
            {f.status === "running" && (
              <progress
                aria-label={f.name + " 传输进度"}
                max={f.size}
                value={f.offset}
              />
            )}
            {f.status !== "cancelled" && (
              <button onClick={() => control("cancel")}>
                {f.status === "offered" ? "撤回" : "取消"}
              </button>
            )}
          </div>
        )}
      </div>
    );
  }
  return (
    <div className="transfer">
      <div>
        <FileText size={15} />
        <span>{f.name}</span>
        <small>
          {f.size >= 1048576
            ? (f.size / 1048576).toFixed(1) + " MB"
            : Math.ceil(f.size / 1024) + " KB"}
        </small>
      </div>
      {f.status === "running" && (
        <progress
          aria-label={f.name + " 传输进度"}
          max={f.size}
          value={f.offset}
        />
      )}
      <div>
        <small>{label[f.status]}</small>
        {f.status === "offered" && !mine && (
          <button onClick={() => control("accept")}>接收</button>
        )}
        {(f.status === "offered" || f.status === "running") && (
          <button onClick={() => control("cancel")}>
            {f.status === "offered" ? (mine ? "撤回" : "拒绝") : "取消"}
          </button>
        )}
        {f.status === "done" && !mine && (
          <button onClick={() => save(f)}>保存</button>
        )}
      </div>
    </div>
  );
}
function Composer({ client, state }: { client: SupportClient; state: Status }) {
  const { draft } = state;
  const [error, setError] = useState("");
  const files = useRef<HTMLInputElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const offline = state.stage !== "online";
  const disabled = offline || !(draft.text.trim() || draft.file);
  function attach(list: FileList | File[] | null) {
    if (!list?.length) return;
    const current = client.read().draft;
    if (list.length !== 1 || current.file) {
      setError("请一次发送一个附件");
      return;
    }
    const file = list[0];
    if (!file.size || file.size > maxFile) {
      setError("请选择不超过 32 MB 的非空文件");
      return;
    }
    setError("");
    client.edit({ ...current, file });
    requestAnimationFrame(() => input.current?.focus());
  }
  const post = () => {
    if (disabled) return;
    setError("");
    client.post();
  };
  return (
    <div
      className="editor"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        attach(e.dataTransfer.files);
      }}
    >
      {draft.quote && (
        <div className="chip">
          <Quote size={13} />
          <span>{draft.quote}</span>
          <button
            className="mh-icon-button"
            aria-label="取消引用"
            onClick={() => client.edit({ ...draft, quote: undefined })}
          >
            <X size={14} />
          </button>
        </div>
      )}
      {draft.file && (
        <div className="chip">
          {chatImageType(draft.file) ? (
            <ImagePreview file={draft.file} name={draft.file.name} />
          ) : (
            <FileText size={16} />
          )}
          <span>{draft.file.name}</span>
          <button
            className="mh-icon-button"
            aria-label="移除附件"
            onClick={() => {
              setError("");
              client.edit({ ...draft, file: undefined });
            }}
          >
            <X size={14} />
          </button>
        </div>
      )}
      <textarea
        ref={input}
        rows={2}
        maxLength={4000}
        aria-label="输入消息"
        placeholder={offline ? "连接恢复前保留草稿" : "输入消息"}
        value={draft.text}
        onPaste={(e) => {
          if (e.clipboardData.files.length) {
            e.preventDefault();
            attach(e.clipboardData.files);
          }
        }}
        onChange={(e) => client.edit({ ...draft, text: e.target.value })}
        onKeyDown={(e) => {
          if (
            e.key === "Enter" &&
            !e.shiftKey &&
            !e.nativeEvent.isComposing &&
            e.keyCode !== 229
          ) {
            e.preventDefault();
            post();
          }
        }}
      />
      <div className="tools">
        <input
          type="file"
          hidden
          ref={files}
          onChange={(e) => {
            attach(e.target.files);
            e.target.value = "";
          }}
        />
        <button
          className={quiet}
          onClick={() => {
            if (files.current) {
              files.current.accept = imageAccept;
              files.current.click();
            }
          }}
        >
          <Picture size={16} />
          图片
        </button>
        <button
          className={quiet}
          onClick={() => {
            if (files.current) {
              files.current.accept = "";
              files.current.click();
            }
          }}
        >
          <Paperclip size={16} />
          文件
        </button>
        <ChatScreenshot
          disabled={!!draft.file}
          attach={(file) => attach([file])}
          onError={(message) => {
            setError(message);
            if (message) input.current?.focus();
          }}
        />
        <button className={primary} disabled={disabled} onClick={post}>
          <Send size={14} />
          发送
        </button>
      </div>
      {error && <small role="alert">{error}</small>}
    </div>
  );
}

const routeNames = {
  direct: "MossNet 直连",
  public: "MossNet 公益中继",
  manual: "MossNet 手动中继",
  mossnet: "MossNet",
  legacy: "兼容连接",
};

function Chat({ client, state }: { client: SupportClient; state: Status }) {
  const [logs, setLogs] = useState(false);
  const [copied, setCopied] = useState("");
  const thread = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const [newMessages, setNewMessages] = useState(0);
  const peer = client.staff ? "客户" : state.name || "MossHub 客服";
  const offline = state.stage !== "online";
  const route = !offline && state.route ? routeNames[state.route] : undefined;
  useEffect(() => {
    if (offline) setLogs(false);
  }, [offline]);
  const last = state.messages.at(-1);
  function goToLatest() {
    following.current = true;
    setNewMessages(0);
    if (thread.current) thread.current.scrollTop = thread.current.scrollHeight;
  }
  useLayoutEffect(() => {
    if (following.current || last?.mine) goToLatest();
    else setNewMessages((n) => n + 1);
  }, [last?.id, last?.mine]);
  useLayoutEffect(() => {
    if (!thread.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (following.current) goToLatest();
    });
    observer.observe(thread.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(""), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  useEffect(() => {
    const view = () => client.view(!document.hidden);
    view();
    document.addEventListener("visibilitychange", view);
    return () => {
      client.view(false);
      document.removeEventListener("visibilitychange", view);
    };
  }, [client]);
  return (
    <section className="mh-card conversation">
      <div className="chat-header">
        <Identity person={peer}>
          <small
            className={offline ? "" : "positive"}
            role="status"
            title={route}
            aria-label={route ? `加密连接，${route}` : undefined}
          >
            {offline ? "正在恢复连接" : "加密连接"}
          </small>
        </Identity>
        <div className="chat-actions">
          {client.staff && (
            <button
              className={quiet + " toggle-logs"}
              aria-expanded={logs}
              disabled={offline}
              onClick={() => {
                if (!logs) void client.logs();
                setLogs(!logs);
              }}
            >
              <FileText size={14} />
              本次日志
            </button>
          )}
          <EndSupport client={client} />
        </div>
      </div>
      <div className="workspace">
        <div className="chat">
          {!client.staff && <Activity controller={client.assistance} />}
          {!client.staff && !offline && state.needsPermission && (
            <div className="link-resume support-permission" role="status">
              <span>会话已恢复，远程操作已暂停</span>
              <button className={quiet} disabled={state.busy} onClick={() => void client.allowTools()}>
                重新允许远程协助
              </button>
            </div>
          )}
          {offline && state.messages.length > 0 && (
            <div className="link-resume" role="status">
              {state.reconnectHint ?? "正在重新连接"}，草稿已保留
            </div>
          )}
          <div
            ref={thread}
            className="thread"
            role="log"
            aria-label="支持会话"
            onScroll={({ currentTarget: el }) => {
              following.current =
                el.scrollHeight - el.clientHeight - el.scrollTop < 32;
              if (following.current) setNewMessages(0);
            }}
            onLoadCapture={() => {
              if (following.current) goToLatest();
            }}
          >
            {!state.messages.length && (
              <div className="empty">
                <ConnectionScene
                  phase={offline ? "reconnecting" : "online"}
                  detail={offline ? state.reconnectHint : undefined}
                />
              </div>
            )}
            {state.messages.map((m) => (
              <div key={m.id} className={"message" + (m.mine ? " mine" : "")}>
                <div className="bubble">
                  {m.quote && <blockquote>{m.quote}</blockquote>}
                  {m.file && <FileView message={m} client={client} />}
                  {m.text && <div>{m.text}</div>}
                </div>
                <div className="msg-actions">
                  <span>{messageLabel(m, peer)}</span>
                  {!m.mine &&
                    m.file?.type.startsWith("image/") &&
                    m.file.status === "done" && (
                      <button onClick={() => save(m.file!)}>保存</button>
                    )}
                  <button
                    onClick={() =>
                      client.edit({
                        ...state.draft,
                        quote: (m.text || m.file?.name || "").slice(0, 120),
                      })
                    }
                  >
                    <Quote size={12} />
                    引用
                  </button>
                  {m.text && (
                    <button
                      onClick={async () => {
                        try {
                          await navigator.clipboard.writeText(m.text);
                          setCopied(m.id);
                        } catch {
                          setCopied("failed" + m.id);
                        }
                      }}
                    >
                      <Copy size={12} />
                      {copied === m.id
                        ? "已复制"
                        : copied === "failed" + m.id
                          ? "请手动复制"
                          : "复制"}
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
          {newMessages > 0 && (
            <button className="latest" onClick={goToLatest}>
              {newMessages} 条新消息 ↓
            </button>
          )}
          <Composer client={client} state={state} />
        </div>
        {logs && client.staff && (
          <LogPane state={state} client={client} close={() => setLogs(false)} />
        )}
      </div>
    </section>
  );
}

export function SupportPage(props: SupportPageProps) {
  const { client } = props;
  const state = useSyncExternalStore(client.subscribe, client.read);
  const { stage } = state;
  const staff = client.staff;
  const codex = useNativeCodex(client, state);
  return (
    <section className="mh-scroll mh-support">
      {(stage === "idle" || stage === "invited") && (
        <SupportLobby {...props} state={state} codex={codex} />
      )}
      {stage === "denied" && (
        <Intro
          title={staff ? "请使用已获客服权限的账号" : "登录状态已失效"}
          action={
            <button className={btn} onClick={() => client.reset()}>
              重新检查
            </button>
          }
        />
      )}
      {stage === "connecting" && (
        <section className="mh-card linking">
          <ConnectionScene phase="connecting" />
          <EndSupport client={client} />
        </section>
      )}
      {(stage === "online" || stage === "reconnecting") && (
        <Chat key={state.room} state={state} client={client} />
      )}
      {stage === "closed" && (
        <Intro
          title={state.closedLabel || "本次支持已结束"}
          action={
            <button className={primary} onClick={() => client.reset()}>
              返回
            </button>
          }
        />
      )}
      {state.error && stage !== "idle" && stage !== "invited" && (
        <p className="support-error" role="alert">
          {state.error}
        </p>
      )}
    </section>
  );
}
