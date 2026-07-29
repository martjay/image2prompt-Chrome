# Image2Prompt 隐私政策

生效日期：2026 年 7 月 19 日

Image2Prompt 的功能是在用户主动操作时读取所选网页图片，并使用用户配置的第三方视觉模型生成提示词。本政策说明扩展处理哪些数据、为什么处理以及数据会发送到哪里。

## 扩展处理的数据

### 模型连接配置

扩展会在 `chrome.storage.local` 中保存用户填写的 API URL、API Key 和模型名称，以便后续调用。未提交的配置草稿只保存 API URL 和模型名称，不保存草稿中的 API Key。

这些配置不会发送到 Image2Prompt 开发者的服务器。执行连接检测、图片分析或提示词重写时，连接配置会直接用于请求用户填写的模型服务商。

### 用户主动选择的图片

只有在用户点击“分析此图”或选择图片右键菜单后，扩展才会读取对应图片。为了读取受网站访问控制保护的图片，浏览器可能会在获取图片时附带该图片站点的现有登录凭据；扩展不会读取或转发 Cookie 本身。跨域原图无法直接读取时，扩展会临时截取当前可见标签页并只裁剪用户选中的图片区域；完整截图不会发送给模型服务商，也不会保存。

读取到的图片内容会压缩后直接发送给用户配置的模型服务商，用于生成提示词。图片不会发送到 Image2Prompt 开发者的服务器，也不会由扩展长期保存。

### 提示词内容

图片分析提示词、用户输入的调整目标和当前 JSON 会直接发送给用户配置的模型服务商。用户选择“在 ChatGPT 中打开”或“在 Gemini 中打开”时，扩展会复制提示词并尝试填入对应网站；对应网站可能因此处理该提示词。

## 数据用途

上述数据仅用于提供用户主动请求的连接检测、图片分析、提示词重写、复制和目标网站填入功能。扩展不使用这些数据进行广告、画像、数据销售或与功能无关的分析。

我们对从 Google API 接收的数据（如适用）的使用和传输遵守 Chrome Web Store 用户数据政策，包括 Limited Use 要求。

## 数据保留与删除

- API 配置保存在用户本机浏览器中，直到用户在设置页点击“清除本地配置”或卸载扩展。
- 所选图片和生成结果不会由扩展开发者保存。
- 第三方模型服务商和目标网站的数据保留规则由其各自隐私政策决定。

## 权限

扩展仅在用户主动操作时通过 `activeTab` 临时访问当前页面，用于显示选图界面、读取或裁剪用户选择的图片。可选网站权限只用于调用用户配置的 API，以及在已获授权时向 ChatGPT 或 Gemini 填入提示词。

## 数据安全

扩展只接受 HTTPS 模型接口。API Key 保存在 Chrome 的本地扩展存储中，并限制为扩展的可信上下文访问。用户仍应使用权限和额度受限的专用 API Key，并定期轮换。

## 联系方式

如对本政策或数据处理方式有疑问，请通过 Chrome Web Store 商店页面列出的支持渠道联系。

---

# Image2Prompt Privacy Policy

Effective date: July 19, 2026

Image2Prompt is a Chrome extension that lets users select images on webpages, send those images to an AI service configured by the user, and generate or refine structured image prompts.

## Information We Process

Image2Prompt may process the following information only when required to provide features initiated by the user:

- AI service settings entered by the user, including an API endpoint, API key, vision model name, and text model name.
- An image selected by the user, or a cropped screenshot of the selected area when the original image cannot be read directly.
- Prompt text generated from an image and editing instructions entered by the user.
- Extension preferences and temporary task state needed to complete the current workflow.

## How Information Is Used

Information is used only to perform image analysis, prompt generation, prompt refinement, and user-requested transfer of prompt text to ChatGPT or Gemini. We do not use this information for advertising, profiling, sale, rental, or any purpose unrelated to the extension's single purpose.

Our use and transfer of information received from Google APIs, where applicable, complies with the Chrome Web Store User Data Policy, including the Limited Use requirements.

## Storage and Retention

AI service settings are stored locally in the user's Chrome extension storage. Generated prompts and temporary task state are stored locally only as needed for the workflow. Image data is not stored by the extension after the request is completed.

The AI service selected by the user may process and retain submitted data according to that service's own terms and privacy policy. Users should review the policy of the service they configure.

## Data Sharing

Image and prompt data is sent only to the AI endpoint configured by the user when the user starts an analysis or refinement request. Prompt text is sent to ChatGPT or Gemini only after the user selects the corresponding action and grants the requested site permission.

We do not sell or transfer user data to data brokers, advertisers, or unrelated third parties.

## Permissions

Image2Prompt requests only the permissions required for its features. Access to the user-configured AI endpoint and to ChatGPT or Gemini is requested in response to a user action. The extension does not request permanent access to all websites.

## Security

The extension requires HTTPS endpoints for remote AI services and avoids including API keys in the distributed package. Users are responsible for protecting their own credentials and choosing a trusted AI service.

## Changes to This Policy

We may update this policy when the extension's features or data practices change. The effective date above will be updated when material changes are made.

## Contact

For questions about this policy or our data practices, please use the support channel listed on the extension's Chrome Web Store page.
