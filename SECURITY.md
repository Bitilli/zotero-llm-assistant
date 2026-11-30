# Security Policy

## 不应提交的数据

- 任意模型服务的 API Key；
- Zotero 数据库、PDF、笔记或个人文献目录；
- 本机绝对路径；
- 可用于本机代码执行接口的固定令牌；
- 对话历史、诊断日志和个人截图。

## 插件数据处理

- API Key 仅保存在本机 Zotero 首选项。
- 文献上下文只发送到用户配置的 API 地址。
- 图片只在用户主动粘贴到提问框后发送。
- 公共构建不注册 localhost 写桥，也不启用本地自动更新通道。

## 报告漏洞

请不要在公开 Issue 中披露可复现的敏感漏洞。优先通过 GitHub 仓库的“Security → Report a vulnerability”私密报告功能联系维护者，并附上最小复现步骤。
