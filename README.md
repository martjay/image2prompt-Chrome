# Image2Prompt（本地维护版）

本目录是对 Chrome 网上应用店扩展 **Image2Prompt - Image to Prompt** 的本地修改与维护版本，用于配合本仓库的本地 API 中转（允许 `http://`、多配置档、悬停快捷分析等），避免商店更新覆盖本地改动。

## 上游来源

- 原扩展：[Image2Prompt - Image to Prompt（Chrome Web Store）](https://chromewebstore.google.com/detail/image2prompt-image-to-pro/ofklkppgafbmcchgcfmebkmboficke)
- 扩展 ID：`ofklkppgafbmcchgcfmebkmboficke`
- 原作者 / 发布者：Juang（商店页标注）
- 本仓库内容在原扩展基础上修改，**并非**官方发布版；问题请优先在本仓库排查，勿直接向原作者反馈本地改动相关的问题。

## GitHub

- 仓库：[martjay/image2prompt-Chrome](https://github.com/martjay/image2prompt-Chrome)

## 加载方式（遨游 / Chromium）

1. 打开扩展管理页
2. 开启「开发者模式」
3. 「加载已解压的扩展程序」
4. 选择本目录：`extensions/image2prompt`

若仍启用商店版，先禁用或删除商店版，再加载本目录，以免冲突。每次在本目录改代码后，需在扩展管理页点「重新加载」，并对已打开的网页硬刷新。

## 推荐本地中转配置

- Base / API URL：`http://127.0.0.1:28583/v1/chat/completions`（以本机 API Relay 实际端口为准）
- 模型：在设置里用「拉取模型」选择视觉模型
- 本地中转建议关闭流式输出，超时可按需调高

## 相对原版的主要改动

- 允许 `http://` 与 `https://`（便于对接本地中转）
- 图片悬停左上角快捷图标，点击即可分析
- 多配置档 + OpenAI / 本地预设
- 压缩质量、超时、流式可配
- `/v1/models` 拉取模型列表
- 配置导出 / 导入
- 导出目标增加 Claude、Midjourney
- 本地中转默认优先 `/v1/chat/completions`
- 页面切换 / 消息通道 / 响应体超时等稳定性修复
