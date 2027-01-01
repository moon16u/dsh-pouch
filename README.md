<p align="center">
  <img src="./assets/logo.png" width="96" height="96" alt="dsh-pouch logo" />
</p>

# dsh-pouch

**English** | [中文](./README.zh-CN.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![DeepSeek Harness](https://img.shields.io/badge/DSH-0.2.2--rc.1-purple.svg)](https://github.com/deepseek-ai/deepseek-harness)
[![pnpm workspace](https://img.shields.io/badge/pnpm-workspace-orange.svg)](https://pnpm.io/workspaces)

> **dsh-pouch** is a monorepo of independent, standalone [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) plugins.
> The repository root is only a pnpm workspace — it is **not** a DSH bundle, not installable, and never published to npm. Install only the plugins you need.

---

## 📦 Plugins Included

| Plugin | Type | Description |
| :--- | :--- | :--- |
| **[`@moon16u/dsh-restart`](./packages/dsh-restart)** | Host / Web UI | Safe, detached DSH process restart commands (`/restart`, `/dsh-restart`) and agent tool (`dsh_restart`) with native Web UI candidate styling. |
| **[`@moon16u/dsh-hooks`](./packages/dsh-hooks)** | Host / Web UI | File-defined DSH command hooks across the SessionStart, prompt, tool, permission, Stop and PostCompact seams, with an approval-only GUI. No unapproved command runs; trust binds the exact definition, canonical cwd and pinned files. |

---

## 🚀 Installation

Each plugin is its own DSH bundle with its own npm package and version. Install exactly the ones you want:

```bash
dsh plugin --profile web add @moon16u/dsh-restart
dsh plugin --profile web add @moon16u/dsh-hooks
```

**Restart `dsh web` once** after installing (bundle layers compose at startup). No manual `cordis.patch.yml` edits are needed — every package carries its own patch.

For restart package updates or migration from `@moon16u/dsh-plugin-restart`, follow the [restart installation instructions](./packages/dsh-restart/README.md#installation). Activate updates through an external host restart; migration also requires removing the old package.

### From a local checkout

```bash
git clone https://github.com/moon16u/dsh-pouch.git ~/dsh-pouch
dsh plugin --profile web add file:~/dsh-pouch/packages/dsh-restart
```

### Migrating from the old all-in-one bundle

`@moon16u/dsh-pouch` used to be a single bundle that loaded all the plugins. The last bundle release is **0.7.3**, now deprecated and no longer updated. If your profile still depends on it, remove it **before** installing the individual packages:

```bash
dsh plugin --profile web remove @moon16u/dsh-pouch
```

Do not keep the old bundle and the standalone packages installed together — both load the same plugins, which duplicates the restart commands and the settings cards.

---

## 🛠️ Plugin Highlights

### 1. `@moon16u/dsh-restart`
* **Problem**: After editing plugins or configs, restarting DSH manually in an external terminal is tedious; killing the process directly inside an agent tool causes the session to freeze; stock commands in web chat lack native icons or localized names.
* **Solution**: Exposes `/restart` (and backwards-compatible `/dsh-restart`) slash commands with native `🔄 Restart restart` slash candidate styling, plus `dsh_restart` agent tool. Spawns an asynchronous detached worker process that returns immediately and restarts cleanly after 3 seconds.

### 2. `@moon16u/dsh-hooks`
* **Problem**: DSH has no built-in way to run workspace- or user-defined command hooks across session lifecycle and tool/permission boundaries with an auditable approval gate.
* **Solution**: File-defined command hooks across the SessionStart, prompt, tool, permission, Stop, and PostCompact seams, paired with an approval-only Web UI. Unapproved commands never run; approval binds the exact hook definition, canonical cwd, and pinned files.

---

## 🧪 Testing

This monorepo uses pnpm workspaces and Node.js native test runner for contract and smoke tests:

```bash
cd dsh-pouch
pnpm install
pnpm test
```

---

## 📄 License & Credits

* [MIT License](./LICENSE) © 2026 moon16u
* Logo icon: [Toolbox icon](https://icons8.com/icon/41P574Kp7REI/toolbox) by [Icons8](https://icons8.com).
