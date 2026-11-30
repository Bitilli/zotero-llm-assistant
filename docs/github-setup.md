# GitHub 首次发布

## 创建仓库

在 GitHub 的 “Create a new repository” 页面填写：

- **Owner:** `Bitilli`
- **Repository name:** `zotero-llm-assistant`
- **Description:** `A configurable LLM literature assistant for Zotero with automatic abstract and full-PDF context, safe Markdown rendering, and paste-only images.`
- **Visibility:** `Public`
- **Add README:** `Off`
- **Add .gitignore:** `No .gitignore`
- **Add license:** `No license`

本文件夹已经包含 README、`.gitignore` 和 MIT LICENSE，因此不要在 GitHub 初始化时重复生成。

## 首次推送

在 PowerShell 中运行：

```powershell
cd path\to\zotero-llm-assistant
git init -b main
git add .
git commit -m "Initial release: Zotero LLM Assistant 3.2.5"
git remote add origin https://github.com/Bitilli/zotero-llm-assistant.git
git push -u origin main
```

如果 Git 尚未配置身份：

```powershell
git config user.name "Bitilli"
git config user.email "你的 GitHub 邮箱"
```

## 创建 Release

1. 在仓库右侧打开 **Releases → Draft a new release**。
2. Tag 填 `v3.2.5`，标题填 `Zotero LLM Assistant 3.2.5`。
3. 上传 `release/zotero-llm-assistant-3.2.5.xpi`。
4. 发布 Release。

`updates.json` 和插件的 `manifest.json` 已经指向：

```text
https://github.com/Bitilli/zotero-llm-assistant/releases/download/v3.2.5/zotero-llm-assistant-3.2.5.xpi
```

如果仓库名或所有者发生变化，需要同步修改 `src/manifest.json` 和 `updates.json` 中的 URL，然后重新运行构建脚本。
