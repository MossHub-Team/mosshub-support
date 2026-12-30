# MossHub Support

可自托管的双端技术支持工作台。客服发出邀请，用户自行接受或拒绝。双方可以发送文字消息、刷新恢复会话、主动结束。用户和客服使用同一个服务，登录后的功能由服务端账号角色决定。

| 入口 | 使用方式 |
| --- | --- |
| 网页用户端和客服端 | 打开部署地址，分别用 user 和 staff 账号登录 |
| 桌面端 | [独立窗口启动器](clients/desktop.py)，可用 Edge 或 Chromium 打开，找不到时用默认浏览器 |
| Android | [WebView 客户端](android/)，绑定自己的 HTTPS 站点。也可以直接在移动浏览器中使用 |
| CLI | [Python 终端客户端](clients/support.py)，支持邀请、确认、文字收发和结束 |
| 自托管服务 | [Node.js 服务](server/main.mjs)，使用独立本地账号和 SQLite |
| 原生扩展 | [React 组件](ui/feature.tsx)、[Rust 库](crates/) 和 [Codex 插件](crates/assistant/native-plugin/) |

## 五分钟本机体验

安装 Node.js 24 LTS 和 Python 3.10 或以上版本。在仓库根目录运行下列命令。服务端和自带网页无需安装 npm 依赖。密码通过交互输入，至少 12 位。两个账号使用不同密码。

    python server/add.py alex staff
    python server/add.py sam user
    node server/main.mjs

打开 http://127.0.0.1:8080 。使用两个独立浏览器配置或一个普通窗口和一个隐私窗口，分别登录 alex 和 sam。客服输入 sam 并发出邀请，用户点击接受。互发一条消息，刷新后检查内容，再从任意一端结束。

桌面端和命令行示例

    python clients/desktop.py http://127.0.0.1:8080
    python clients/support.py http://127.0.0.1:8080 sam

CLI 使用 /invite sam 发邀请，/accept 接受，直接输入消息发送，回车刷新，/end 拒绝或结束，/quit 退出。每个账号只保留一个有效登录，再次登录会结束原会话。请不要在不同端同时使用同一个账号测试。

[部署指南](deploy/README.md) 包含 HTTPS、Docker Compose、Android 编译、配置说明及常见问题。

## 功能边界

默认部署提供文字客服。消息由自己的服务端转发，未做端到端加密。原生扩展另提供 WebRTC、截图、文件、文档、桌面工具及助手接口。使用这些扩展需要宿主提供 Tauri IPC、运行时和按次授权。默认网页、Android 和 CLI 没有远程命令执行权限。接受文字邀请不会授予桌面权限。

自托管版本使用独立账号。未包含主站私有服务、生产配置、网络核心或通用入口 SDK。广场、设备互联、好友、同步中心、云核心与云笔记仍处于内测，接口和行为尚不稳定，本仓库不公开相关核心实现。

## 扩展开发

- 运行 npm test 验证本地角色、邀请和撤销。可选环境变量 CLI_TEST 设为 Python 可执行文件路径。BROWSER_TEST=1 需要已安装 Playwright 和 Chromium，增加两个隔离浏览器上下文的会话测试。
- 使用 npm install --ignore-scripts 和 npm run typecheck 检查 React 集成源。浏览器宿主可在登录后将 [同源传输适配器](ui/selfHostedTransport.ts) 传入 SupportClient。独立桌面宿主必须自行提供原生能力和单独授权，不能将网页账号直接映射为本机执行权限。
- 使用稳定版 Rust 运行 cargo check --locked --workspace。Windows 需要 MSVC x64 和 Windows SDK。桌面工具集成测试另需 Node.js 和独立构建的 [Desktop Commander](https://github.com/wonderwhy-er/DesktopCommanderMCP)，预期路径为 crates/third-party/DesktopCommanderMCP。仅在隔离环境运行。
- 自研部分保留所有权利，未授予开源许可证。Desktop Commander 衍生代码保留[原有 MIT 声明](ui/desktopCommander/LICENSE)。
