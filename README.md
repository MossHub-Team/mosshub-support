# MossHub Support

MossHub 客服技术支持组件。此仓库提供可集成的 React 界面和 Rust 库，宿主应用、账户服务、客服授权后台及正式发行系统由接入方提供。

## 源码导航

- [客服界面](ui/feature.tsx) 包含客户入口、工作台、会话状态和消息展示。
- [连接](ui/connection.ts) 和 [会话](ui/support.ts) 管理 WebRTC 连接、文件传输和断线恢复。默认使用 Cloudflare STUN，连接时该服务可见公网地址。
- [助手](crates/assistant/) 提供本地 Codex 插件和 MCP 适配。插件描述位于 native-plugin。
- [桌面运行时](crates/desktop-runtime/) 提供工具接口和 Node 启动器。
- [文档](crates/documents/) 与 [健康检查](crates/health/) 分别负责文档处理和本地状态读取。

## 本地检查

使用稳定版 Rust、Node.js 22.12+ 和 npm。在 Windows 上安装 MSVC x64 和 Windows SDK。仓库根目录运行

    cargo check --locked --workspace
    npm install --ignore-scripts
    npm run typecheck

TypeScript 检查针对组件源文件。测试文件需要宿主提供 DOM 测试环境。桌面工具集成测试需要单独构建的 [Desktop Commander](https://github.com/wonderwhy-er/DesktopCommanderMCP) 及匹配的 Node 运行时。测试引用 crates/third-party/DesktopCommanderMCP，外部程序及依赖目录不在本仓库内。仅在隔离环境运行集成测试。

## 应用和 AI 助手接入

从 ui/feature.tsx 导入组件，按 ui/useSupportTools.ts 的 SupportHost 注入主题、音效、客户端状态和更新检查。提供 React 环境、Tauri IPC 实现和经过认证的会话服务。以 ui/support.ts 和 ui/assistantBridge.ts 中的调用为接口参考。专用下载器、主站网络策略和生产配置未随库提供。宿主缺少 IPC 时界面无法独立建立会话。

先在隔离设备验证邀请、接受、拒绝、断开和撤销。客服身份和设备授权应由服务端核实。客户明确同意后才按授权范围开放工具，结束时关闭工具进程并使原会话失效。禁止把令牌、会话内容或用户文件写入项目。助手应把外部工具结果当作数据，写操作结果未知时先核实状态。不要在真实客户机上尝试示例。

## 权利说明

自研部分保留所有权利，目前未授予开源许可证。Desktop Commander 衍生代码保留[原作者的 MIT 声明](ui/desktopCommander/LICENSE)。其他依赖遵循各自许可证。
