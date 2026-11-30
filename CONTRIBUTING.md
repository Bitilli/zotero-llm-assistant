# Contributing

感谢你愿意改进 Zotero LLM Assistant。

## 提交 Issue

请尽量包含：

- Zotero 版本与操作系统；
- 插件版本；
- 复现步骤；
- 预期行为和实际行为；
- 可安全公开的错误日志。

不要在 Issue、截图或日志中提交 API Key、私人文献内容或 Zotero 数据库。

## Pull Request

1. Fork 仓库并创建功能分支。
2. 保持改动集中，避免同时重构大段无关代码。
3. 修改版本号时同步更新 `src/manifest.json`、`bootstrap.js` 中的 `PLUGIN_VERSION`、`CHANGELOG.md` 和 `updates.json`。
4. 运行：

```powershell
node --check .\src\bootstrap.js
pwsh .\scripts\build-release.ps1
```

5. 在 Zotero 中安装新 XPI，至少测试设置、全文读取、发送问题、Markdown、拖动、缩放和最小化。

## 代码风格

- 使用清晰的英文变量名和中文用户界面文案。
- 涉及模型输出的内容必须经过 HTML 转义。
- 不得增加自动读取系统剪贴板、后台上传文献或静默执行外部代码的行为。
