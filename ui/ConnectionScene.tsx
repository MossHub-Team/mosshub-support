import { useId } from "react";
import { Check, Headset, LockKeyhole, Mail, UserRound } from "lucide-react";
import "./ConnectionScene.css";

type Phase = "waiting" | "connecting" | "reconnecting" | "online" | "service";
const captions = {
  service: ["正在连接支持服务", ""],
  waiting: ["等待客户接受", ""],
  connecting: ["正在建立加密连接", "连接成功后，会自动进入会话"],
  reconnecting: ["正在恢复连接", "草稿已保留，连接恢复后可继续发送"],
  online: ["已连接", "可以发送消息、图片或截图了"],
};

export function ConnectionScene({ phase, detail }: { phase: Phase; detail?: string }) {
  const id = useId().replace(/:/g, "");
  const [title, hint] = captions[phase];
  const Symbol =
    phase === "online" ? Check : phase === "waiting" ? Mail : LockKeyhole;
  return (
    <div className="support-scene" data-phase={phase} role="status">
      <div className="support-orbit" aria-hidden="true">
        <svg viewBox="0 0 400 142" fill="none">
          <defs>
            <linearGradient id={id + "line"}>
              <stop stopColor="currentColor" stopOpacity="0" />
              <stop offset=".38" stopColor="currentColor" stopOpacity=".75" />
              <stop offset=".62" stopColor="currentColor" stopOpacity=".75" />
              <stop offset="1" stopColor="currentColor" stopOpacity="0" />
            </linearGradient>
          </defs>
          {Array.from({ length: 9 }, (_, i) => (
            <path
              key={i}
              opacity={0.12 + i * 0.021}
              stroke={"url(#" + id + "line)"}
              strokeWidth=".85"
              d={
                "M0 " +
                (72 + i * 5) +
                " C88 " +
                (8 + i * 5) +
                " 123 " +
                (143 - i * 7) +
                " 200 71 S304 " +
                (36 + i * 9) +
                " 400 " +
                (90 - i * 6)
              }
            />
          ))}
          <path
            stroke={"url(#" + id + "line)"}
            strokeDasharray="1 5"
            strokeLinecap="round"
            d="M15 71H385"
          />
          <g stroke="currentColor">
            <circle cx="200" cy="71" r="43" opacity=".26" />
            <circle
              className="orbit-wave"
              cx="200"
              cy="71"
              r="46"
              opacity=".2"
            />
            <path
              d="M126 24v10m-5-5h10m143 76v8m-4-4h8"
              strokeLinecap="round"
              opacity=".6"
            />
          </g>
          <g fill="currentColor">
            <circle cx="286" cy="38" r="1.6" />
            <circle cx="94" cy="108" r="1.3" />
          </g>
        </svg>
        <span className="orbit-person">
          <UserRound />
        </span>
        <i className="orbit-light" />
        <i className="orbit-light" />
        <span className="orbit-seal">
          <Symbol />
        </span>
        <span className="orbit-person">
          <Headset />
        </span>
      </div>
      <strong>{title}</strong>
      {(detail || hint) && <small>{detail || hint}</small>}
    </div>
  );
}
