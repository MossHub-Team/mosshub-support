# MossHub Support

Windows 客户端和客服端从同一份[原客服界面](ui/feature.tsx)构建。客户登录等待，客服启用本地 Codex 插件后按邮箱邀请，客户接受后才建立聊天、文件和协助通道。普通附件由接收方确认，客户可以随时结束支持。客服权限由服务端检查。

[独立宿主](desktop/) 接入原账户、工具和会话模块。[服务端](network/server/) 提供账户、房间、授权和协商。[网络宿主](network/host/) 随两端分发，通过进程管道接入[客服专用 MossNet](network/internal/)。部署无需原主站凭据。

## 本机部署示例

在隔离 Windows 账户下使用 PowerShell 7。准备 Docker Compose v2（Linux 容器）、Node.js 24、npm、Go 1.26+、Rust stable MSVC x64、Visual Studio C++ 构建工具、Windows SDK 和 WebView2。客服端 PATH 需有 codex.exe，使用独立 CODEX_HOME。

从仓库根目录执行，首次使用全新的私有目录和空数据库卷。不要上传生成的凭据文件。

```powershell
$env:LAB_DIR = Join-Path $HOME 'support-private-lab'
node deploy/init-lab.mjs $env:LAB_DIR
$opts = @('-f','deploy/compose.yaml','--env-file',"$env:LAB_DIR/lab.env")
docker compose @opts up -d --build
docker compose @opts --profile bootstrap run --rm --build provision
docker compose @opts ps
curl.exe -i http://127.0.0.1:56934/v1/me
```

provision 只在首次初始化执行。等待 Keycloak 完成导入，匿名请求预期 401。启动失败查看 docker compose @opts logs --tail 30 identity server。示例使用开发模式，仅供本机测试。

```powershell
$out = Join-Path $HOME 'support-build-01'
./deploy/build-windows.ps1 -Origin http://127.0.0.1:56934 -Output $out
```

输出路径必须尚不存在。保留各端完整目录，包括 support-host.exe、Node 和 modules。分别运行 customer/customer.exe 和 staff/staff.exe。账号为 customer@example.invalid 和 staff@example.invalid。私下查看 support-realm.json 中相应用户的 credentials[0].value。桌面会话保存在内存中，重启需重新登录。独立宿主提供邮箱密码及按需 TOTP，未包含主站扫码、第三方登录和自助注册。

## 原生部署

原生联调使用 PostgreSQL 18、Keycloak 26.3.5、Java 21 和 Go。创建两个独立空库。将 DATABASE_URL 指向房间库，ACCOUNT_DATABASE_URL 指向账户库。下列变量只在服务进程环境中提供。

1. 实验环境用上面的 init-lab.mjs 生成文件，把 support-realm.json 放入独立 Keycloak 的 data/import，运行 `kc.bat start-dev --http-host=127.0.0.1 --http-port=56931 --import-realm`。
2. OIDC_ISSUER 设为 http://127.0.0.1:56931/realms/support，MOBILE_PASSWORD_CLIENT_ID 为 support-desktop，MOBILE_PASSWORD_CLIENT_SECRET 取 lab.env 同名值。LISTEN 设为 127.0.0.1:56934，PUBLIC_ORIGIN 设为 http://127.0.0.1:56934。
3. 从 network 目录执行前三行初始化一次，最后一行启动服务。客户端构建与上文相同。

```powershell
psql "$env:DATABASE_URL" -v ON_ERROR_STOP=1 -1 -f server/schema.sql
psql "$env:ACCOUNT_DATABASE_URL" -v ON_ERROR_STOP=1 -1 -f server/accounts.sql
go run ./provision lab "$env:LAB_DIR/support-realm.json"
go run ./server
```

正式部署使用自有 OIDC realm 和带直接访问授权的 confidential client，密钥至少 24 字符。OIDC_ISSUER 须与令牌签发者一致。用 `go run ./provision SUBJECT VERIFIED_EMAIL NAME customer` 绑定已核实用户，最后一个参数 staff 仅供获准客服。不要在正式库运行 lab 初始化。

使用相同的自有 HTTPS 域名作为 PUBLIC_ORIGIN 和 -Origin，不带路径和末尾斜杠。反向代理将 /auth/desktop/password 和 /v1/me 及其子路径转发到 LISTEN，保留 Cookie，允许长轮询。运营方需提供 /terms 和 /privacy 页面及 remote-support 锚点。

## 联调与排障

- AI 部署助手先读取 [Compose](deploy/compose.yaml)、[构建脚本](deploy/build-windows.ps1) 和[账户初始化器](network/provision/main.go)。只检查变量是否存在，禁止输出秘密、会话内容或客户文件。不要在真实客户机尝试示例。
- 使用两个隔离账户，确认接受前不连接、接受后消息双向签收、附件确认接收、本次日志可查看、客户结束后协助通道关闭。登录失败检查 issuer、subject、邮箱验证和两库绑定。
- 连接失败检查 support-host.exe 和防火墙。服务端可设 MOSSHUB_SUPPORT_STUN，例如 stun:stun.example.org:3478，替换成实际地址。STUN 服务可见公网地址。示例未部署公网中继，严格 NAT 下可能无法直连。
- 根目录执行 npm ci、npm run typecheck 和 npm test，network 目录执行 go test ./...。原生本机实测覆盖双端会话、附件、日志和结束。Compose 示例、跨公网 NAT、付费模型和发行安装器未做端到端验收。

## 公开范围

双端为 Windows 客户侧与客服侧。Codex CLI 是本地插件依赖。未另造 Android 或 CLI 客服流程。通用 MossNet 核心和入口 SDK、广场、设备互联、好友、同步中心、云核心和云笔记核心仍在内测，接口尚不稳定，暂不公开。仅保留客服所需传输实现。

自研部分保留所有权利，目前未授予开源许可证。Desktop Commander 衍生代码保留[原作者的 MIT 声明](ui/desktopCommander/LICENSE)。其他依赖遵循各自许可证。
