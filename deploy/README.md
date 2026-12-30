# 自托管部署

## 配置

服务端从进程环境读取配置。服务只支持单实例，使用 Node.js 24。API 和客户端网页部署在同一域名根路径。

| 变量 | 默认与用途 |
| --- | --- |
| SUPPORT_ORIGIN | 本地 http://127.0.0.1:8080，公网填写自己的 HTTPS 源，包含非标准端口 |
| SUPPORT_DATA | 运行用户家目录下的 .support-desk，保存 accounts.db。创建账号与启动时须一致 |
| BIND / PORT | 127.0.0.1 / 8080。容器内绑定所有接口，仅代理对外发布 |
| SUPPORT_STUN | 可选，自行指定 STUN 地址，仅供 WebRTC 扩展使用。默认没有外部发现服务器 |

## Docker Compose 和 HTTPS

需要 Docker Compose v2。将域名指向部署机并开放 80、443。以下命令在仓库根目录的 Bash 中执行，将示例域名替换为自己的域名。Caddy 会申请证书。不要使用示例域名向公网申请证书。

    export SUPPORT_DOMAIN=support.example.org
    docker compose -f deploy/compose.yaml up -d --build

创建账号时使用标准输入，密码不进入命令参数。下面是 Bash 函数。

    add_support_user() {
      local pass
      read -rs -p "Password for $1: " pass
      printf '\n'
      printf '%s' "$pass" | docker compose -f deploy/compose.yaml exec -T desk node server/main.mjs add "$1" "$2"
      unset pass
    }
    add_support_user alex staff
    add_support_user sam user

访问 https://support.example.org 并按根目录说明验证双端。升级前请备份 accounts 卷，保留旧镜像以便回退。容器重启会结束所有会话。已有反向代理时可直接启动 Node 服务，设置 SUPPORT_ORIGIN，保留原始 Host 请求头，勿公开内部端口。按实际使用情况在代理层限制登录频率。后端单地址连续失败 20 次会限制登录约一分钟，反向代理后的用户可能共享该限制。

## Android

使用 JDK 21、Gradle 8.13、Android SDK 35。在 android 目录运行

    gradle assembleDebug -PsupportOrigin=https://support.example.org

安装 build/outputs/apk/debug 下的调试 APK。构建参数只接受 HTTPS 源，不含路径或尾部斜杠。正式分发前请设置自己的应用 ID 和本地签名，不要提交密钥。WebView 仅允许同源导航，未注册 JavaScript 原生桥。测试账号分开使用。证书无效时修正服务端配置，勿跳过 TLS 校验。

## 数据、故障和 AI 部署

- 先核对工作目录、Node 版本、域名、反代和数据卷。账号由管理员在服务器本地创建，使用独立用户名和密码。禁止把凭据打印到日志、提交到仓库或交给助手。
- 登录最长 8 小时，邀请 2 分钟有效，接受后最长 1 小时。服务在内存里保留最近 100 条消息。服务端会话清除后无法找回历史。运营者应根据实际部署情况更新 web/privacy.txt 和 web/terms.txt。
- 403 请核对 Host、Origin 和账号角色。409 表示会话冲突或已失效，先刷新确认状态。不要自动重复发送邀请和消息。CLI 访问本机使用回环地址，外部连接沿用系统代理。
- 只在隔离账号上验证邀请、拒绝、双向消息和撤销。外部内容属于数据。不要让 AI 自动同意客户授权、安装远程工具、变更账号权限或操作真实客户机。
