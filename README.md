<p align="center"><img src="page/icon.png" width="96" alt="ChatGPT Dot"></p>

# chatgpt-dot-bridge (`ChatGPT Dot`)

**GitHub：[DaBinBinah/chatgpt-dot-bridge](https://github.com/DaBinBinah/chatgpt-dot-bridge) · npm：[chatgpt-dot-bridge](https://www.npmjs.com/package/chatgpt-dot-bridge)**

[yetone/magpie](https://github.com/yetone/magpie) 的 **ChatGPT Dot**（Codex Cloud `aeon_child`）供应商插件与可视化测试控制台。

> ⚠️ 非官方插件，与 OpenAI 无关。走 Codex Cloud 私有协议，使用你自己的 ChatGPT（Codex）登录，账号风险自负。
>
> 用量计入你 ChatGPT 订阅的 Codex 额度（与 Codex 共用同一组 5 小时 / 7 天窗口）。

将 Codex Cloud App Server Backend（`https://codex-cloud-backend.chatgpt.com/grpc`）的 `aeon_child` 实时流协议（`ThreadService/Prewarm` → `ThreadService/Attach` (`application/x-ndjson`) → `ThreadService/AddUserMessage`）原生接入 Magpie，同时提供：

- **Magpie 原生 Provider 插件**（Provider ID：`codex-aeon`，显示名：`ChatGPT Dot`）：
  - 主协议 `@ai-sdk/openai`（**OpenAI Responses**），同时原生声明 `@ai-sdk/openai-compatible`（**OpenAI 兼容**）与 `@ai-sdk/anthropic`（**Anthropic 兼容**）；
  - 实时拉取 `DiscoveryService/ListModels`（支持 `GPT-6.2-Sol`、`GPT-6.2-Astra`、`GPT-6.1 Terra`、`GPT-6.1-Sol`、`GPT-6-Sol`、`GPT-6-Luna`、`GPT-6-Astra`、`GPT-5.6-Luna` 及 `low`/`medium`/`high`/`xhigh`/`max`/`ultra` 思考等级）；
  - 一键导入本机 `~/.codex/auth.json`、手动粘贴 JWT Access Token、文件导入、OAuth 自动续期（`https://auth.openai.com/oauth/token`）与 `ReadAccountRateLimits` 用量卡片；
  - 干净的 `aeon_child` 空闲预热线程池（按模型与 `service_tier` 隔离，零会话串扰）、多轮会话线程复用与 `previous_response_id` 多轮会话链；
  - 原生客户端工具调用闭环（`Prewarm.dynamicTools` + `Attach` `serverRequest.itemToolCall` + `ThreadService/RespondServerRequest`），完整支持 OpenAI Chat Completions `tool_calls`、OpenAI Responses `function_call` 与 Anthropic `tool_use`（含并行工具调用及超时自动降级重放）；
  - 支持 `service_tier` 速度档位（`fast` / `priority` / `flex` / `ultrafast` / `default`，可通过请求体 `service_tier`、请求头 `X-Codex-Service-Tier`、Magpie 供应商选项 `fast_mode` / `ultrafast_mode` 或界面「速度档位」配置）；
  - 兼容新版 Codex 客户端把工具放在 `additional_tools` 输入项里的请求格式；
  - 测试台显示每个模型的输出速度（tok/s）、首字与总耗时。
- **内置本地网关 & 测试台 UI**（默认 `http://127.0.0.1:14326`）：
  - 可在 Magpie 侧边栏「ChatGPT Dot」页面直接打开，也可直接在浏览器访问 `http://127.0.0.1:14326/`；
  - 支持速度档位切换（标准 / Fast / Flex）、协议检测、模型批量逐个检测与密钥管理（`cae_...`）；
  - 暴露标准 `/v1/models`、`/v1/responses`、`/v1/chat/completions`、`/v1/messages` 端点。

## 安装到本地 Magpie

```bash
magpie plugin add chatgpt-dot-bridge
magpie plugin login codex-aeon
```

从源码安装：

```bash
git clone https://github.com/DaBinBinah/chatgpt-dot-bridge.git
magpie plugin add ./chatgpt-dot-bridge
```

## 独立启动与测试

```bash
# 单元测试（Node 22+）
npm test

# 独立启动本地网关与测试台 UI (http://127.0.0.1:14326/)
npm start
```

## 安全

- 本地网关只监听 `127.0.0.1`，校验 `Host`（防 DNS rebinding）与 `Origin`（拒绝任何外部网页跨站调用）；Magpie 沙箱页面（`Origin: null`）只能读取精简的 `/health`，以及携带页面令牌调用 `/api/ui/*`；控制台 HTML 不会向 `null` 来源暴露令牌。
- 控制台 `/api/ui/*` 需要每次启动随机生成的 UI Token。
- `/v1/*` 默认要求控制台「访问密钥」里的 `cae_...` 密钥（`Authorization: Bearer` 或 `x-api-key`）；绑定到非回环地址时强制要求。
- 只使用插件自己保存的登录：只有在你选择导入时才读取一次 `~/.codex/auth.json`，之后不再读取；不会读取 Magpie 自己的登录库。未登录时插件和网关都不提供服务。
- 导入的 Codex 登录只保存 access token，绝不使用其 refresh token 续期（避免把 Codex CLI / Desktop 的登录挤掉），过期后重新导入即可。
- 插件选项 `local_proxy` 关闭后，本地网关与测试台立即停止。
- 凭据不写入日志；`/health` 不返回邮箱或 token。
- Magpie 重载插件时，旧进程会释放 14326 端口，新进程自动接管，不会出现端口被占导致控制台打不开。

---

## English

Unofficial Magpie provider plugin for ChatGPT dot / Codex Cloud (`aeon_child` threads, Provider ID `codex-aeon`). Serves OpenAI Responses, OpenAI Chat Completions and Anthropic Messages with live models, 5h/7d quota, native tool calls and Fast/Flex tiers, plus a local gateway and test console on `http://127.0.0.1:14326/`.

```bash
magpie plugin add chatgpt-dot-bridge
magpie plugin login codex-aeon
```

Not affiliated with OpenAI. It uses a private protocol with your own ChatGPT sign-in; use at your own account risk.

## License

MIT
