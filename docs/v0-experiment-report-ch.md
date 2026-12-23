# V0 打包实验与全链路验收记录

日期：2026-12-23 · 平台：`win32 x64` · Node `v22.19.0` · VS Code `1.151.0` · Chromium `156.0.8078.4`（Playwright `1.64.1`）

## 基线与版本决策

| 项目 | 确定值 |
| --- | --- |
| 引擎基线 | `reactive-md@0.12.1`（`ReactiveMD` 提交 `29866c7`） |
| 候选包 | `vendor/reactive-md-0.12.1-b1b1ed7b791c.tgz`（SHA-256 前缀 `b1b1ed7b791c`） |
| 最低 VS Code 版本 | `^1.96.0`（本机实测 `1.151.0`） |
| 打包方式 | 四入口 `esbuild` 压缩构建，仅携带跨平台纯 JS 依赖 `playwright-core@1.64.1` 用于 PDF 驱动，V-Project 在受信任工作区解析项目 `vite` |
| 预览传输方案 | 分析线程编译产出纯对象 `LocalDocument`，经 `worker_threads` 与 Webview `postMessage` 传递，Webview 侧直接以 `createLocalRuntime` / `updateLocalRuntime` + `LocalDocumentView` 渲染，零二次编译 |
| VSIX 体积与文件数 | `10.13 MiB`（10,625,551 字节），158 个文件（含 `node_modules/playwright-core`），18/18 必需项齐全，0 多余文件，0 `.map` |

## 性能与后端对照（`dist/worker/analysis-worker.mjs`）

| 场景 | 指标 | 实测结果 | 后端与路由 |
| --- | --- | --- | --- |
| 冷启动 | 线程启动 / 首编 / 端到端 | `2.89 ms` / `33.08 ms` / `136.13 ms` | `wasm` / `rust-blocks` |
| `slider-formula.reactive.md`（1.5 KB） | 编译 / 传输 / 往返 | `5.82 ms` / `1.16 ms` / `6.98 ms` | `wasm` / `rust-blocks` |
| `budget-macro.reactive.md`（3.2 KB） | 编译 / 传输 / 往返 | `55.00 ms` / `1.29 ms` / `56.28 ms` | `wasm` / `rust-blocks` |
| `structured-samples.reactive.md`（0.8 KB） | 编译 / 传输 / 往返 | `8.85 ms` / `0.52 ms` / `9.37 ms` | `wasm` / `rust-blocks` |
| `long-lecture.reactive.md`（307 行，75 块） | 编译 / 传输 / 往返 | `102.16 ms` / `6.00 ms` / `108.16 ms` | `wasm` / `rust-hybrid` |
| 损坏后修复 | 损坏诊断 / 修复恢复 | 检出 5 条错误，修复后 0 错误恢复（`3.68 ms`） | `wasm` |
| 连续 20 次增量编辑（长讲义） | p50 / p95 往返 | `33.71 ms` / `48.86 ms`（复用 74/75 块） | `wasm` / `shared-edit` |
| 连续 20 次增量编辑（样品报告） | p50 / p95 往返 | `2.71 ms` / `3.10 ms`（复用 12/13 块） | `wasm` / `shared-edit` |
| 内存与回收 | 峰值 RSS / 关闭后会话 | `169.91 MiB` / `activeSessions = 0` | 线程可正常终止 |

### Wasm V3 与 JS 回退一致性（`structured-samples.reactive.md`）

| 后端 | `route` | `fallbackReason` | 编译耗时 | 中文字段 `数值` | 行序 | `kept` 行 | 均值 | 诊断 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `wasm` | `rust-blocks` | `null` | `2.98 ms` | `[10, 20, 30]` | `A, B, C` | `B, C` | `25` | `[]` |
| `js` | `js` | `wasm-unavailable-simulated` | `3.48 ms` | `[10, 20, 30]` | `A, B, C` | `B, C` | `25` | `[]` |

## 真实 Chromium Webview、离线 HTML 与 V-Project 验收

1. **Webview 预览（`dist/webview/preview.js` + `preview.css`，断网隔离上下文）**
   - `structured-samples`：阈值 `20 -> 30 -> 31 -> 20` 依次输出 `B,C`（均值 25）→ `C`（均值 30）→ 空状态（`No valid samples`）→ 恢复 `B,C`；仅设初值的数字输入显示 `Step 1`（无前导分隔点）；图表空闲时隐藏读数且无操作提示，悬停显示 `B: Value 20`，键盘聚焦加 `ArrowRight` 显示 `C: Value 30`；点击正文回传 `sourceNavigate`（`344..421`）；`requestStateSnapshot` 准确回传 `threshold = 30`。
   - `slider-formula`：键盘调整滑块 `12 -> 42`（`$840.00`）后编辑正文并推送新修订快照，滑块值保持 `42`。
   - V-Project（`discount-selector` + `sci-fi`）：动态加载独立项目扩展脚本，呈现 `data-rmd-theme="sci-fi"` 与交互组件，点击 `15% -> 20% -> 15%` 状态正常恢复。
2. **离线交互 HTML 导出（5 份产出在 `offline: true` 上下文下 0 报错、0 外联请求）**
   - `structured-samples`（初值 20 与快照值 30）、`slider-formula`、`budget-macro`、`discount-selector + sci-fi` 全部在断网状态下完成控件交互、图表悬停与键盘读数、`Step 1` 格式及状态恢复验收。
3. **测试套件、独立 VSIX 解包端到端验收与干净配置安装**
   - Vitest 5 个测试文件共 55 项测试全部通过（含真实语言服务双键快照导出、PDF 探测与 `%PDF-` 导出、项目构建代次并发竞态保护、统一三态预览与宿主集成）。
   - 独立 VSIX 解包端到端验收（`node scripts/verify-vsix-e2e.mjs reactive-md-vscode-0.1.0.vsix`，解压至无 `vite`/`playwright`/`reactive-md` 祖先依赖的临时目录直接激活 `extension/dist/extension.cjs`）：5/5 通过（真实双键 + 弹窗中途编辑锁定导出 `6,079,911` 字节交互 HTML；受信任工作区加载 `discount-selector + sci-fi` 后 0 延迟清除未知标签并刷新预览；随包 `playwright-core` + 本机 Chromium 导出 `63,248` 字节 `%PDF-`；三态预览 `recovered → normal → stale-previous → recovered` 一致；正常停用清理）。
   - 独立隔离配置（临时 `--extensions-dir` 与 `--user-data-dir`）通过 `code --install-extension reactive-md-vscode-0.1.0.vsix` 成功安装，列出 `reactivemd.reactive-md-vscode@0.1.0`。
