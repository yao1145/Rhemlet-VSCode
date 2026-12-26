# Rhemlet for VS Code

[English](README.md) · **中文**

在 VS Code 中直接编写、诊断、预览和导出可离线交互的 `.rmd` 文档。扩展内置 Rhemlet Wasm V3 编译器、JavaScript 回退后端、离线预览运行时与独立 HTML 导出器，单个 VSIX 安装后即可使用，无需在文档目录中安装项目依赖。

## 安装

- **VS Code Marketplace（正式发布后）**：在扩展视图中搜索并安装 `rhemlet.rhemlet-vscode`（发布者 `rhemlet`，显示名 **Rhemlet for VS Code**），或运行：

  ```sh
  code --install-extension rhemlet.rhemlet-vscode
  ```

- **GitHub Release `.vsix`**：从 [GitHub Releases](https://github.com/yao1145/Rhemlet-VSCode/releases) 下载 `rhemlet-vscode-0.1.0.vsix`（可同时下载 `rhemlet-vscode-0.1.0.vsix.sha256` 校验哈希），然后运行：

  ```sh
  code --install-extension rhemlet-vscode-0.1.0.vsix
  ```

  也可以在 VS Code 命令面板中执行 **Extensions: Install from VSIX...**（从 VSIX 安装扩展）并选择下载的文件。

## 从 ReactiveMD 迁移

已有的 `*.reactive.md` 文件不用改名；新文档使用 `.rmd`。如果也用 R Markdown，可在 VS Code 中选择语言模式，或仅为项目里的特定目录设置文件关联。已选 R Markdown 的文档只有在手动打开 Rhemlet 预览时才会被 Rhemlet 分析。

扩展 ID 从 `reactivemd.reactive-md-vscode` 改为 `rhemlet.rhemlet-vscode`，需要单独安装。新条目上架前可以安装本地构建的 VSIX。快捷键和设置的前缀从 `reactiveMd.*` 改为 `rhemlet.*`，语言专用设置中的 `reactive-md` 改为 `rhemlet`，编辑器关联中的 `reactiveMd.editor` 改为 `rhemlet.editor`。禁用旧扩展后，原有快捷键仍可调用旧命令 ID。编译、预览、导出、纸型和预设优先读取明确设置的新键，否则沿用原设置。项目插件、主题目录与自定义 PDF 可执行文件需要在可信工作区核对路径并重新启用。

## 快速开始

1. 在 VS Code 中打开一个空目录，新建 `demo.rmd`。
2. 粘贴以下示例：

   ```markdown
   # 费用估算

   <slider bind="units" label="数量" initial="10" min="1" max="50" step="1">
   <number bind="unitPrice" label="单价" initial="20">

   合计：**{{ units * unitPrice }}**
   ```

3. 点击编辑器标题栏的 **Open Preview to the Side** 图标（或运行 `Rhemlet: Open Preview to the Side`）。
   - 也可以点击编辑器右上角的编辑器类型下拉框（默认显示 `Text Editor`），直接选择 **`Interactive Preview`**（显示为 `Interactive Preview - Rhemlet for VS Code`，或 `Interactive Preview - Rhemlet for VS Code (Open to the Side)`）切换到原生自定义编辑器视图；右键标签选择 **`Reopen Editor With...` → `Interactive Preview`** 效果相同。需要编辑源码时用同一下拉框切回 `Text Editor` 即可。
4. 拖动滑块并修改正文，预览会实时刷新并保留兼容的输入值。
5. 将 `{{ units }}` 改为 `{{ unit }}`，在 **问题（Problems）** 面板查看诊断定位，改回 `{{ units }}` 后诊断自动清空。
6. 运行 `Rhemlet: Export Interactive HTML` 导出单文件 HTML。断开网络后在任意浏览器打开导出文件，控件和公式均可正常离线交互。

## 主要功能

- **独立的 `.rmd` 语言支持**：TextMate 语法高亮覆盖组件标签、属性、`{{ ... }}` 插值、LaTeX 公式（`$...$`、`$$...$$`）与代码围栏。普通 `.md` 文件继续保持 VS Code 原有 Markdown 关联（将语言模式切到 `rhemlet` 后即可使用 Rhemlet 命令），`*.rmd` 默认仍在文本编辑器中打开。
- **Wasm V3 增量分析与 JS 回退**：每份打开的文档在独立分析线程中维护专属会话，优先使用内置 Wasm V3 编译器；Wasm 不可用或将 `rhemlet.compiler.backend` 设为 `"js"` 时自动回退到 JavaScript。
- **实时分栏预览与自定义编辑器**：基于 `@rhemlet/engine/react` 在 VS Code 编辑器背景色上渲染文档，编辑源码时保留兼容的控件状态，支持编辑器与预览双向块定位，并支持内联 Base64 光栅图片。实时预览采用宽松解析，可恢复的未完成语法会立即渲染当前源码并显示警告横幅；遇到不可恢复的阻断性错误时保留上一份有效画面并标注已过期。除独立预览标签外，还提供 `priority: "option"` 的自定义编辑器（`rhemlet.editor`，显示名 `Interactive Preview`），可在编辑器类型下拉框中随时切换，支持 `Ctrl+S` 保存以及聚焦时直接执行预览与导出命令。
- **CSV / JSON 数据导入**：运行 `Rhemlet: Import CSV / JSON Dataset`，将本地 CSV 或 JSON 文件转换为带类型的 `<dataset>` 与 `<data-table>` 快照，并在新建的未保存缓冲区中打开。
- **诊断与源码导航**：编辑和预览采用宽松解析，可恢复的语法问题显示为警告。启用宿主函数协议的文档以及 HTML 和 PDF 导出使用严格校验。诊断按 UTF-16 半开区间映射 LF、CRLF、CR、中文和 emoji 代理对，保留宏 `definition` / `use` 关联位置，并提供补全、悬停提示、签名帮助、定义跳转、引用查找、重命名、快速修复、格式化与文档符号。
- **离线导出**：导出独立的交互式 HTML、静态 HTML 和按需 PDF，默认使用文档初值，也可在快照修订与当前缓冲区匹配时使用预览值。交互式 HTML 导出会校验并恢复预览中的组件状态（包括自定义编辑器与项目扩展组件），并在保存对话框期间锁定源码修订。
- **按需启用的项目扩展**：在受信任工作区中可显式启用 `plugin/`、`theme/` 或自定义入口模块中的本地组件与主题，按工作区根目录隔离配置并串行执行重载，重载后立即刷新诊断与预览。

## 命令列表

| 命令 ID | 显示名称 | 可用条件 |
| --- | --- | --- |
| `rhemlet.openPreviewToSide` | Rhemlet: Open Preview to the Side | 当前编辑器语言为 `rhemlet`，或 `Interactive Preview` 自定义编辑器处于活动标签（含标题栏图标） |
| `rhemlet.openPreview` | Rhemlet: Open Preview | 当前编辑器语言为 `rhemlet` 或活动 `Interactive Preview` 自定义编辑器 |
| `rhemlet.importDataset` | Rhemlet: Import CSV / JSON Dataset | 始终可用 |
| `rhemlet.exportInteractiveHtml` | Rhemlet: Export Interactive HTML | 当前编辑器语言为 `rhemlet` 或活动 `Interactive Preview` 自定义编辑器 |
| `rhemlet.exportStaticHtml` | Rhemlet: Export Static HTML | 当前编辑器语言为 `rhemlet` 或活动 `Interactive Preview` 自定义编辑器 |
| `rhemlet.exportPdf` | Rhemlet: Export PDF | 当前编辑器语言为 `rhemlet` 或活动 `Interactive Preview` 自定义编辑器 |
| `rhemlet.enableProjectExtensions` | Rhemlet: Enable Project Extensions | 受信任工作区 |
| `rhemlet.disableProjectExtensions` | Rhemlet: Disable Project Extensions | 始终可用 |
| `rhemlet.reloadProjectExtensions` | Rhemlet: Reload Project Extensions | 受信任工作区 |
| `rhemlet.showRuntimeInfo` | Rhemlet: Show Compiler & Session Info | 始终可用 |

## 设置项

| 设置键 | 类型 / 可选值 | 默认值 | 作用域 | 说明 |
| --- | --- | --- | --- | --- |
| `rhemlet.compiler.backend` | `"auto"` \| `"wasm"` \| `"js"` | `"auto"` | 用户 / 工作区 | 编译器后端偏好。`"auto"` 优先使用 Wasm V3，不可用时回退到 JavaScript。 |
| `rhemlet.preview.colorScheme` | `"auto"` \| `"light"` \| `"dark"` | `"auto"` | 用户 / 工作区 | 预览 Webview 的配色方案。 |
| `rhemlet.preview.locale` | `"auto"` \| `"en"` \| `"zh"` | `"auto"` | 用户 / 工作区 | 内置控件与诊断信息的界面语言。 |
| `rhemlet.preview.syncScroll` | `boolean` | `true` | 用户 / 工作区 | 同步编辑器光标/滚动位置与预览块。 |
| `rhemlet.export.defaultStateSource` | `"initial"` \| `"preview"` | `"initial"` | 用户 / 工作区 | 导出 HTML 或 PDF 时默认使用的状态来源。 |
| `rhemlet.export.assets` | `"inline"` \| `"omit"` | `"inline"` | 用户 / 工作区 | HTML 导出时对本地光栅图片资源的处理方式。 |
| `rhemlet.pdf.format` | `"A4"` \| `"Letter"` | `"A4"` | 用户 / 工作区 | PDF 导出的纸张规格。 |
| `rhemlet.pdf.executablePath` | `string` | `""` | 资源（受限） | 可选的 Chromium/Chrome 可执行文件路径。受限模式下忽略。 |
| `rhemlet.projectExtensions.enabled` | `boolean` | `false` | 资源（受限） | 启用工作区本地插件与主题。需在受信任工作区中使用。 |
| `rhemlet.projectExtensions.pluginDir` | `string` | `"plugin"` | 资源（受限） | 本地插件相对目录。受限模式下忽略。 |
| `rhemlet.projectExtensions.themeDir` | `string` | `"theme"` | 资源（受限） | 本地主题相对目录。受限模式下忽略。 |
| `rhemlet.projectExtensions.extensionsEntry` | `string` | `""` | 资源（受限） | 可选的项目扩展入口模块相对路径。受限模式下忽略。 |
| `rhemlet.projectExtensions.defaultPreset` | `"default"` \| `"minimal"` \| `"none"` | `"default"` | 资源 | 编译项目文档时使用的内置 Rhemlet 预设。 |

## 安全与工作区信任

预览 Webview 启用严格的 CSP（`default-src 'none'`、`connect-src 'none'`、基于 nonce 的脚本放行），并对所有来自 Webview 的消息核验文档 URI、打开实例 ID、配置键和修订号。

本地文件图片解析仅接受允许根目录内经过魔数校验的相对 PNG、JPEG、GIF、WebP 文件。路径穿越（`..`）、反斜杠、绝对路径、盘符、远程 URL（不作为本地文件解析）、控制字符、SVG（含伪装扩展名的 SVG 内容）以及指向根目录外的符号链接均会被拒绝作为本地文件引用。单个本地文件上限 8 MiB，本地嵌入资源总预算上限 24 MiB，数量上限 64。内联 `data:image/...;base64` 光栅图片由引擎的专用内联图片预算单独管理，并在预览中通过 Webview Blob URL 渲染。

以下 5 个设置在 `restrictedConfigurations` 中声明，在受限模式下被忽略：`rhemlet.projectExtensions.enabled`、`rhemlet.projectExtensions.pluginDir`、`rhemlet.projectExtensions.themeDir`、`rhemlet.projectExtensions.extensionsEntry` 和 `rhemlet.pdf.executablePath`。

| 能力 | 受限模式（Restricted Mode） | 受信任工作区（Trusted Mode） |
| --- | --- | --- |
| 编辑、语法高亮、诊断与补全 | 可用 | 可用 |
| 使用内置组件的分栏预览与自定义编辑器 | 可用 | 可用 |
| CSV / JSON 数据集导入 | 可用 | 可用 |
| 交互式 HTML 与静态 HTML 导出 | 可用 | 可用 |
| 使用自动检测浏览器或 Playwright Chromium 导出 PDF | 可用 | 可用 |
| 工作区项目扩展（`plugin/`、`theme/`、入口模块） | 禁用 | 可用（需显式开启） |
| 自定义 PDF 浏览器路径（`rhemlet.pdf.executablePath`） | 禁用 | 可用 |

## PDF 导出环境

扩展内置 `playwright-core`，通过 `@rhemlet/engine/pdf` 渲染静态文档视图：

1. **自动检测浏览器**：先检查 Playwright 已安装的 Chromium，再检查系统标准路径下的 Google Chrome、Microsoft Edge 和 Chromium。受限模式与受信任工作区均使用扩展自带的 `playwright-core` 完成检测和渲染。
2. **Playwright Chromium**：若本机没有 Chromium 系浏览器，可运行 `npx playwright@1.64.1 install chromium`（与内置 `playwright-core` 版本一致）。
3. **自定义浏览器路径（受信任工作区）**：通过 `rhemlet.pdf.executablePath` 指定特定的 Chrome 或 Chromium 可执行文件。
4. **浏览器打印**：运行 `Rhemlet: Export Static HTML`，在任意浏览器中打开导出文件并打印为 PDF（`Ctrl+P` / `Cmd+P`）。

## 项目扩展

项目扩展会构建预览与离线包，纯主题项目也需要这些依赖。在受信任的工作区执行以下命令，然后启用 `plugin/`、`theme/` 目录或自定义入口（`rhemlet.projectExtensions.extensionsEntry`）。

```sh
npm install -D vite@^8 @rhemlet/engine@0.12.2 react@^19 react-dom@^19
```

验证发布候选时，可用同一版本的本地引擎 tarball 代替 `@rhemlet/engine@0.12.2`。将插件源码中的 `reactive-md/…` 导入改为 `@rhemlet/engine/…`，再重新构建项目扩展。

## 从源码构建

需要 Node.js `>=22.12.0`（CI 使用 Node 24）和 npm。

```sh
npm ci
npm run check
npm run package:vsix
```

- `npm run check` 依次执行 vendor 包校验（`check:vendor`）、TypeScript 类型检查（`typecheck`）、构建 `dist/`（`build` 生成 `extension.cjs`、分析线程与 Wasm 文件、Webview 资源和离线导出资源）以及 Vitest 测试（`test`）。
- `npm run package:vsix` 执行 `check:vendor`、`build` 和 `vsce package`，生成 `rhemlet-vscode-<version>.vsix`。

GitHub Actions CI 中使用的发布前检查命令：

```sh
npx vsce package --githubBranch main
node scripts/check-vsix.mjs rhemlet-vscode-0.1.0.vsix
npx --yes playwright@1.64.1 install chromium
node scripts/verify-vsix-e2e.mjs rhemlet-vscode-0.1.0.vsix
```

发布 Rhemlet 扩展使用 `v-rhemlet-<版本号>` 标签（如 `v-rhemlet-0.1.0`），手动运行发布工作流时应选择该标签。原 `v0.1.0` 指向 ReactiveMD 扩展及其旧工作流，请勿移动或复用。新标签仍符合 production 环境的 `v*` 规则。

`verify-vsix-e2e.mjs` 使用无头 Chromium 和纯 Node 测试宿主直接加载解包后的 `dist/extension.cjs`（无需 VS Code 图形界面或显示服务器）。脚本直接从已安装的 `@rhemlet/engine` 包读取引擎示例（若缺失则回退到同级 `Rhemlet` 或旧名 `ReactiveMD` 目录），使用同一引擎包附带的三份完整 SCI-FI 样式验证主题目录发现，测试报告写入 `../artifacts/vsix-e2e-report.json`。如需验证真实 Market 主题，可将 `RHEMLET_TEST_THEME_DIR` 设为该仓库 `theme/sci-fi` 目录的绝对路径。

## 已知限制

- 面向桌面版 VS Code（`^1.96.0`，Node `>=22.12.0`），支持本地文件和手动设为 `rhemlet` 语言的未保存缓冲区。
- PDF 导出需要本地 Chrome、Edge 或 Chromium（或执行 `npx playwright@1.64.1 install chromium`）；交互式与静态 HTML 导出无外部浏览器依赖。
- CSV 与 JSON 导入生成的是文档内快照，原数据文件后续修改需要重新导入。
- 项目扩展需要工作区信任、显式启用和上方列出的项目依赖。

## 问题反馈

使用问题、语法异常或功能建议请提交至 [github.com/yao1145/Rhemlet-VSCode/issues](https://github.com/yao1145/Rhemlet-VSCode/issues) 或 [github.com/yao1145/Rhemlet/issues](https://github.com/yao1145/Rhemlet/issues)。
