# 工作流助手流式接收

在酒馆助手中编辑原有「工作流助手」的加载行，保留脚本 ID 和预设。保存原地址用于回退。不要同时启动两份。发布时使用构建提交的完整 SHA 替换下方 COMMIT。

```js
import 'https://cdn.jsdelivr.net/gh/AES0529/addonmvu@COMMIT/dist/工作流助手/index.js'
```

刷新酒馆，在工作流助手的 API 预设中选择 OpenAI 兼容，打开「流式接收」并保存。默认关闭。需要单独试用时可复制预设，仅绑定到世界时局与经济简报。请勿在附加请求体或排除字段中覆盖 stream。TauriTavern 和原生 Claude、Gemini 协议仍沿用原路径。

流式请求使用酒馆的同源 chat-completions 后端和请求头。代理需要实际转发 SSE。收到 stop 或 [DONE] 后才处理正文，拒绝异常结束、空正文和不完整的结构化 JSON。对于出现上期刊报日期与世界摘要的回复，若 patch 为空且没有 Step 9 变量更新规划标题，则按未完成处理。该判断针对 v6.5 模板，不能验证每条路径或内容。任务重试和总超时沿用现有配置。若渠道不支持流式，关闭开关即可回退。

## 维护

Node 24、pnpm 10。在仓库根目录运行以下命令。更改后只提交需要的源码与工作流助手构建文件。
```sh
pnpm install --frozen-lockfile
node --import tsx --test src/工作流助手/api/stream.test.ts
pnpm build
```
