<p align="center">
  <img src="./assets/logo.png" width="96" height="96" alt="dsh-pouch logo" />
</p>

# dsh-pouch

[English](./README.md) | **中文**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![DeepSeek Harness](https://img.shields.io/badge/DSH-0.4.0--rc.2-purple.svg)](https://github.com/deepseek-ai/deepseek-harness)
[![pnpm workspace](https://img.shields.io/badge/pnpm-workspace-orange.svg)](https://pnpm.io/workspaces)

> **dsh-pouch** 是一个包含多个**相互独立、可单独安装**的 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 插件的 monorepo。
> 仓库根目录只是 pnpm workspace——它**不是** DSH bundle，不能安装，也从不发布到 npm。按需安装其中任意插件即可。

---

## 📦 包含插件

| 插件 | 类型 | 描述 |
| :--- | :--- | :--- |
| **[`@moon16u/dsh-restart`](./packages/dsh-restart)** | Host / Web UI | 提供 `/restart` 与 `/dsh-restart` 命令、原生 `🔄 重启` 候选菜单与 `dsh_restart` Agent 工具，实现进程分离的安全 3 秒平滑重启。 |
| **[`@moon16u/dsh-hooks`](./packages/dsh-hooks)** | Host / Web UI | 文件声明的 DSH 命令钩子，覆盖会话启动、提问、工具、审批、Stop 与压缩后等事件，配套只读审批界面。未经批准的命令不执行；信任绑定精确定义、实际执行目录与固定内容文件。 |

---

## 🚀 安装

每个插件都是独立的 DSH bundle，拥有独立的 npm 包与版本号。按需安装：

```bash
dsh plugin --profile web add @moon16u/dsh-restart
dsh plugin --profile web add @moon16u/dsh-hooks
```

安装后**重启一次 `dsh web`**（bundle 层只在启动时组合）。无需手改 `cordis.patch.yml`——每个包都自带挂载补丁。

更新 restart 包或从 `@moon16u/dsh-plugin-restart` 迁移时，参照 [restart 安装说明](./packages/dsh-restart/README.zh-CN.md#安装)。更新需通过外部重启宿主生效；更名迁移还需移除旧包。

### 从本地检出的仓库安装

```bash
git clone https://github.com/moon16u/dsh-pouch.git ~/dsh-pouch
dsh plugin --profile web add file:~/dsh-pouch/packages/dsh-restart
```

### 从旧的一体化 bundle 迁移

`@moon16u/dsh-pouch` 曾经是一个加载全部插件的单一 bundle。最后一个 bundle 版本是 **0.7.3**，现已弃用、不再更新。如果你的 profile 仍依赖它，请**先移除**再安装各独立包：

```bash
dsh plugin --profile web remove @moon16u/dsh-pouch
```

不要把旧 bundle 与独立包同时安装——两者会加载同一批插件，导致重复的 restart 命令和重复的设置卡片。

---

## 🛠️ 单个插件详解

### 1. `@moon16u/dsh-restart`
* **痛点**：在修改插件或配置后，需要手动到外部终端重启 DSH 进程；如果在 Agent 内部直接 kill 自身会导致会话卡死；第三方命令在 Web 下拉菜单中缺乏原生图标与中文描述。
* **解决**：在 DSH 内部注册 `/restart` 与兼容旧版的 `/dsh-restart` 斜杠命令、原生风格的 `🔄 重启 restart` 下拉候选装饰与 `dsh_restart` Agent 工具。采用 detached setsid 异步工作进程，回车或点击后即刻响应并在 3 秒后安全平滑重启。

### 2. `@moon16u/dsh-hooks`
* **痛点**：DSH 默认没有可审计审批的命令钩子机制，难以在会话启动、提问、工具调用、权限审批、Stop 与压缩后等节点安全挂载工作区或用户脚本。
* **方案**：提供文件声明式命令钩子与只读审批界面。未经批准的命令一律不执行，信任凭据精确绑定钩子定义、规范化执行目录与固定内容文件。

---

## 🧪 运行测试

本仓库采用 pnpm workspace 管理，所有插件均包含基于 Node.js 原生测试运行器的单元测试与契约测试：

```bash
cd dsh-pouch
pnpm install
pnpm test
```

---

## 📄 开源协议与致谢

* [MIT License](./LICENSE) © 2026 moon16u
* Logo 图标来源于 [Icons8](https://icons8.com) 的 [Toolbox 图标](https://icons8.com/icon/41P574Kp7REI/toolbox)。
