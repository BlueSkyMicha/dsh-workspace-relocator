# dsh-workspace-relocator

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![npm](https://img.shields.io/npm/v/dsh-workspace-relocator)](https://www.npmjs.com/package/dsh-workspace-relocator)
[![GitHub](https://img.shields.io/badge/GitHub-BlueSkyMicha%2Fdsh--workspace--relocator-181717?logo=github)](https://github.com/BlueSkyMicha/dsh-workspace-relocator)

让 DSH 的工作区在**文件夹改名或移动后自动认回来**，不用手工重建工作区、也不用丢会话。

![安装：三步，重启一次](docs/install.png)

![文件夹改名后一次 scan 自动接回](docs/demo.png)

## 为什么需要它

DSH 的工作区身份是创建时的 `fs.realpath(目录)`，创建后**永不改写**：

- 工作区注册表里存的是旧的绝对路径；
- 会话按持久化 header 里的 `cwd` 的规范路径归属工作区；
- 新建会话前要求工作区目录存在。

所以文件夹一改名/移动，旧工作区就变成 `missing-dir` 幽灵：旧会话还在，但新会话建不了，旧会话继续跑时 working-directory 会报 `WORKING_DIRECTORY_UNAVAILABLE`。DSH 本身没有"修改工作区路径"的 API。

## 方案（junction + 注册表修复）

1. 插件在每个工作区根目录写一个标记文件 `.dsh-workspace.json`（记录工作区 id + 旧路径）。
2. 启动时（或调用工具时）如果发现某个工作区目录缺失，就在旧位置父目录（或指定 roots）里搜标记，找到被改名/移动后的真实目录。
3. 修复全部通过 DSH 公开 API 完成，**不直接改存储文件**：
   - 在旧路径重建 **Windows 目录 junction** 指向新路径（`fs.symlink(..., 'junction')`，不需要管理员权限）；
   - `workspaceRegistry.create(新路径)` 登记新工作区；
   - 对旧工作区的每个会话调用 `attachSession`——attach 校验的是 `realpath(header.cwd)`，旧路径经 junction 解析后正好等于新路径，校验通过；
   - 删除旧注册、恢复列表顺序、重写标记文件。
4. 会话日志、header、会话 id 全部不动，**不需要重启**，也不需要重写 zstd 日志。

**代价**：旧路径的 junction 必须一直保留。删掉它，旧会话的 cwd 就再次失效。这是"旧会话继续可用"的物理前提。

## 安装

插件包自身不带依赖（profile 的 `link:` 包不会解析 DSH 的 `@deepseek-ai/*`，所以运行时零 import）。

**安装（推荐）：npm**（对应上图三步）

发布在 npm：https://www.npmjs.com/package/dsh-workspace-relocator

1. 在 profile 的 `package.json` 里加依赖并安装（profile 目录一般是 `C:\Users\<你>\.dsh\profiles\desktop`）：

   ```bash
   cd C:\Users\<你>\.dsh\profiles\desktop
   pnpm add dsh-workspace-relocator
   ```

   或直接手写依赖 `"dsh-workspace-relocator": "^0.1.0"` 后 `pnpm install`。

**其他机器 / 从 GitHub 安装**：

```bash
pnpm add "github:BlueSkyMicha/dsh-workspace-relocator"
```

2. 在 `cordis.patch.yml` 顶层追加：

   ```yaml
   - insert:
       - id: workspace-relocator
         name: dsh-workspace-relocator
         config:
           autoRelocate: true
           maxDepth: 3
   ```

3. 重启 DSH 一次加载插件；工具里出现 `workspace_relocate_scan` / `workspace_relocate_apply` 即成功。

**本机（desktop profile）已按如下方式装好（2026-12-06，仅供排障参考）**：

- `C:\Users\Micha\.dsh\profiles\desktop\package.json` 的 dependencies 为
  `"dsh-workspace-relocator": "link:C:/Users/Micha/Documents/deepseek-harness/default-workspace/dsh-workspace-relocator"`
- `C:\Users\Micha\.dsh\profiles\desktop\node_modules\dsh-workspace-relocator` 是指向本目录的目录 junction（运行中的 profile 直接跑 `pnpm install` 会要求清空 node_modules，风险大，用 junction 等价于 `link:` 的结果）。
- `C:\Users\Micha\.dsh\profiles\desktop\cordis.patch.yml` 末尾增加了 `- insert: - id: workspace-relocator ...` 行。

## 测试

```powershell
# 行为场景（mock 注册表，纯 node 即可）
node test/smoke.mjs

# 工具契约（用 DSH 运行时里真实的 dsh-tools 校验 output/schema/render）
$env:ELECTRON_RUN_AS_NODE='1'
& 'C:\Users\Micha\AppData\Local\Programs\DeepSeek Harness\DeepSeek Harness.exe' test\tool-contract.mjs
```

`tool-contract` 必须跑在 DSH 自带运行时下，因为 `@deepseek-ai/dsh-tools` 在 `app.asar` 里，普通 node 读不到。

## 配置

```yaml
- id: workspace-relocator
  name: dsh-workspace-relocator
  config:
    markerName: .dsh-workspace.json   # 标记文件名
    writeMarkers: true                # 给存活工作区写标记（启动时 + 定时补齐）
    autoRelocate: true                # 启动时在旧父目录里找到就自动修复
    maxDepth: 3                       # 搜索深度 0-8
    scanTimeoutMs: 20000              # 单次扫描超时
    markerSyncMs: 60000               # 标记补齐间隔；>=5000 生效，0 关闭
```

`markerSyncMs` 定时器负责给**启动之后才添加**的工作区补写标记（否则添加后马上改名，扫描就找不到它）。

## 模型工具

- `workspace_relocate_scan` — 找出目录缺失的工作区；`roots` 可指定搜索目录，`repair: true` 时直接修复找到的（默认只报告）。
- `workspace_relocate_apply` — 把指定工作区迁移到新路径；`dry_run: true` 只报告计划。旧路径被别的目录占用时会拒绝，不会覆盖。

示例（改名后）：

> 把 `workspace_relocate_scan` 的 `repair` 设为 `true` 即可。

## 限制与注意

- **自动修复只覆盖"旧父目录下能找到"的改名/移动**（同盘同级改名最常见）。跨盘、移到父目录外时，用 `roots` 显式指定搜索根目录。
- 旧路径 junction 指向的目标不能再被单独删除/改名，否则旧会话再次失效。连续改名会叠加 junction 链（旧→中→新），仍可正常解析；想清理时先把链尾目录改回、删掉中间 junction 即可（或直接删掉整条链再按旧路径重建一次 junction）。
- 工作区如果是盘符根目录（`C:\`、`D:\`），无法迁移、也不会写标记。
- 旧路径必须是"空闲的"才能建 junction；如果旧路径被新目录占了，工具会拒绝并提示先移走。
- 修复后工作区 id 会变化（新 id），归档/置顶是按会话 id 记录的，不受影响；`default-workspace` 的特殊身份会丢失（DSH 本就没有迁移 API，这是最小代价）。
- 会话 header 里的 `cwd` 仍是旧路径（不可变），只是经 junction 解析到新位置。
- 插件用 `fs.realpath` 比较路径，Windows 大小写不敏感在这层是安全的。

## 卸载

移除 profile 依赖与 `cordis.patch.yml` 中的 `workspace-relocator` 行，重启。已建的 junction 和标记文件需要手动清理（`fs.rm(旧路径)` 只会删 junction，不会删目标目录）。

## 许可

[MIT](LICENSE) © 2026 BlueSkyMicha

