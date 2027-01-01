# @moon16u/dsh-restart

[English](./README.md) | **中文**

使用 `/restart`、`/dsh-restart` 或 Agent 工具 `dsh_restart`，为当前 DSH Web 宿主安排重启。Web 菜单将两个命令合并为一个带图标的本地化候选项。独立进程等待 3 秒后请求关闭宿主。命令成功表示已完成调度。能否重新连接和恢复对话由宿主策略决定，可能需要刷新页面或再次发送消息。

## 支持范围

DSH 0.4.0-rc.2 的官方安装器不会根据包内的 `dsh.unsupportedProfiles` 声明拦截安装。插件激活时会拒绝 Desktop，桌面端请退出应用后重新打开。调度要求 `webServer` 已经监听，同时拒绝 headless、ACP 和 SDK profile。支持自定义 Web profile。

- **Linux 和 WSL** 使用 Bash 和 Node。重启进程通过 `/proc` 核对 PID、进程启动时间、可执行文件、命令行、DSH 主目录和监听套接字。无法确认归属时会拒绝停止目标。只有用户级 `dsh.service` 的 `MainPID` 与发起请求的宿主一致时，才会委托 systemd 按单元配置重启。其他情况下仅向通过校验的宿主发送 SIGTERM。
- **Windows 和 macOS** 使用官方启动器的 `appExit` 服务和独立 Node 进程。启动器的 5 秒超时只约束资源清理，仍有活动句柄时进程可能继续运行。重启进程最多等待 10 秒，旧宿主未退出就取消新进程启动。请使用独立的 Node CLI 宿主。暂不支持 Electron、IPC 托管、Bun 或嵌入式可执行程序。

重新启动时保留 Node 可执行文件及参数、CLI 入口、profile、补丁、Web 选项、工作目录和 DSH 主目录，并按需补充 `--no-open`。**请使用固定端口。** `--port 0` 可能分配不同的随机端口，导致原地址无法用于就绪探测，因此插件会拒绝调度。为避免覆盖自定义 profile，插件也会拒绝 `--from-default-profile`。请先去掉该参数并手动启动。就绪探针访问宿主实际监听的 HTTP 或 HTTPS 地址，接受 2xx 或 401 响应。标准回环 Web 实例仍可从外部终端调用 Linux 脚本，沿用 `dev`、`--port` 和 `--profile-home`。

## 故障与恢复

调度错误会显示在命令或工具结果中。DSH 可访问时，Web 客户端按页面基础路径轮询需认证的状态接口，在发起会话中提示一次调度失败。近期的 `restart-failed.json` 可为后续模型请求提供上下文，不会自行发起对话。

启动失败时，若 `127.0.0.1` 上的目标端口空闲，重启进程可能提供独立的 HTTP 错误页，展示日志片段和重试按钮。该页面没有 DSH 身份认证，不提供 TLS 或反向代理适配。**错误页成功监听后会持续占用端口**，直到点击重试或停止该错误页进程。手动启动前，请先停止对应的错误页进程。若无法打开错误页，请检查 DSH 主目录下的 `restart-failed.json`、重启日志和 Web 日志。

## 安装

独立安装本插件：

```bash
dsh plugin --profile web add @moon16u/dsh-restart
```

安装或更新后，需**通过外部终端或服务管理器重启宿主**。没有 HMR 时，已安装的更新等待此次重启生效，旧命令处理器仍在运行。无需手改 `cordis.patch.yml`，包内自带挂载补丁。

从 `@moon16u/dsh-plugin-restart` 迁移时，先移除旧包，再安装新包：

```bash
dsh plugin --profile web remove @moon16u/dsh-plugin-restart
dsh plugin --profile web add @moon16u/dsh-restart
```

不要同时保留这两个包。迁移后的第一次重启使用外部终端或服务管理器。

## 测试
```bash
npm test
```
冒烟测试设置 `DSH_RESTART_DRY_RUN=1` 并使用临时 `DSH_HOME`，只写 helper、不启动进程。打包测试检查实际离线 npm tarball，缺少执行位时拒绝通过。Shell 集成测试执行包中的完整脚本，进程发现、服务控制、HTTP 探针和 DSH 均替换为无害桩，覆盖旧处理器直接执行及新处理器通过 Bash 执行两条路径。调度失败测试执行临时包副本中的无害脚本；客户端 bundle 使用模拟 RPC 结果和状态响应验证。在这些隔离副本之外，不设此标志会调度真实的分离重启。

测试入口按平台选择用例。原生测试在 Linux、Windows 和 macOS 上使用一次性的 Node/HTTP 测试宿主。若沙箱禁止监听回环端口，则使用 HTTP 传输桩并保留实际 IPC 交接。非 Linux 平台略过仅针对 Shell 路径的测试。`Restart Native Platforms` workflow 在三个操作系统上运行不依赖外部包的原生测试；原生错误页的重试使用 Node，不再使用 Bash。

## 许可
[MIT](../../LICENSE)
