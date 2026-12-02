# Zotero LLM Assistant

一个面向文献阅读的 Zotero 大模型文献助手插件。插件在 Zotero 中提供可拖动悬浮窗，自动读取当前文献的摘要和 PDF 全文，并通过 OpenAI Chat Completions 兼容的大模型 API 进行问答、解释、总结和笔记整理，默认配置为 DeepSeek。

> 本项目与 Zotero 及各模型服务商均无隶属关系。

## 功能

- 自动读取当前文献的题录、摘要和 PDF 全文。
- 悬浮窗实时跟随当前活动的 PDF 标签、独立阅读窗口或条目选择，并显示作者、年份和具体 PDF 附件；也可以手动绑定单篇或多篇文献。
- PDF 划词后可直接选择“大模型解释”或把文本放入提问框。
- 输出支持安全 Markdown 渲染：标题、加粗、斜体、列表、引用、行内代码和代码块。
- 支持 `$...$`、`$$...$$`、`\(...\)`、`\[...\]` 以及 LaTeX 代码块公式，使用内置 KaTeX 转为 MathML 显示。
- 图片只会在用户主动粘贴到提问框时发送，不会自动读取系统剪贴板；粘贴后会在提问框内显示缩略图、文件名和大小。
- 支持多对话、历史记录、字体缩放和笔记保存。
- 打开以前保存的对话后，所有操作会作用于当前对话；“清空”前会弹出不可撤销确认。
- 悬浮窗支持像素级拖动、边缘缩放、最大化／还原和紧凑最小化。
- 助手始终显示在 Zotero 主窗口内，不创建独立的操作系统窗口。
- API Key 保存在本机 Zotero 首选项中，不写入对话历史或本仓库。

## 环境要求

- Zotero 7 或更高版本
- 任意 OpenAI Chat Completions 兼容服务的 API Key（默认配置为 DeepSeek）

## 安装

### 从 Release 安装

1. 从 [Releases](https://github.com/Bitilli/zotero-llm-assistant/releases) 下载最新 `.xpi` 文件。
2. 打开 Zotero。
3. 进入“工具 → 插件”。
4. 点击右上角齿轮，选择“Install Plugin From File…”。
5. 选择下载的 `zotero-llm-assistant-*.xpi` 并重启 Zotero。

### 从本地构建安装

```powershell
cd path\to\zotero-llm-assistant
pwsh .\scripts\build-release.ps1
```

构建产物位于 `release/`。

## 配置

1. 在所使用的模型服务控制台创建 API Key（默认示例为 DeepSeek）。
2. 打开 Zotero 中的大模型助手悬浮窗。
3. 点击齿轮按钮。
4. 填写 API Key、API 地址和模型名称。
5. 使用“测试连接”确认配置可用。

默认配置：

```text
API URL: https://api.deepseek.com/chat/completions
Chat model: deepseek-chat
Vision model: deepseek-flash
Full-text limit: 200000 characters
```

## 隐私与数据

- 摘要和 PDF 文本读取自本机 Zotero 全文索引。
- 只有在点击发送或解释时，插件才会把所需上下文发送到配置的 API 地址。
- 剪贴板图片不会自动读取。只有用户把图片粘贴到提问框后，图片才会随该次问题发送。
- API Key 存储在 Zotero 本机首选项 `extensions.zotero.llm-assistant.apiKey` 中。
- 本仓库不包含任何真实 API Key、访问令牌或个人 Zotero 数据库。

## 项目结构

```text
.
├─ src/                      插件源码
├─ release/                  可安装的 XPI
├─ scripts/build-release.ps1 构建脚本
├─ tests/test_markdown.js    Markdown 渲染测试
├─ .github/workflows/         GitHub Actions
├─ docs/architecture.md      架构与安全说明
├─ docs/github-setup.md      GitHub 创建与首次发布说明
├─ updates.json              Zotero 更新清单
├─ CHANGELOG.md
├─ CONTRIBUTING.md
├─ SECURITY.md
└─ LICENSE
```

## 本地验证

```powershell
node --check .\src\bootstrap.js
pwsh .\scripts\build-release.ps1
```

插件未使用 npm 依赖，构建过程只需要 PowerShell 和 `Compress-Archive`。

公式渲染使用仓库内置的 KaTeX 0.16.22；第三方许可见 `src/chrome/content/vendor/katex/LICENSE`。

## 已知限制

- PDF 全文依赖 Zotero 已建立全文索引；未建索引时需要先在 Zotero 中打开或重建索引。
- 全文仍受“最大发送字符数”设置限制。
- 不同 API 服务对视觉模型名称和响应格式的支持可能不同。
- 插件目前以 Windows / Zotero 7+ 为主要测试环境。

## 开发说明

项目由 Bitilli 维护，开发过程中使用了 AI 编程工具协助。提交 Issue 或 Pull Request 前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 和 [SECURITY.md](SECURITY.md)。

## 许可证

[MIT](LICENSE)
