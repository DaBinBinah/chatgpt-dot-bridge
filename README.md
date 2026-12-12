<p align="center"><img src="page/icon.png" width="96" alt="ChatGPT Dot"></p>

# ChatGPT Dot (`chatgpt-dot-bridge`)

用你自己的 ChatGPT（Codex）账号，在 [Magpie](https://github.com/yetone/magpie) 里直接使用 ChatGPT Dot 模型，自带本地转发网关和测试页。

> 非官方插件，与 OpenAI 无关，账号风险自负。请求消耗你 ChatGPT 套餐里的 Codex 额度（与 Codex 共用 5 小时 / 7 天窗口）。

<p align="center"><img src="docs/preview.png" width="520" alt="ChatGPT Dot 使用效果"></p>

## 安装与使用

```bash
magpie plugin add chatgpt-dot-bridge
magpie plugin login codex-aeon
```

1. **登录**：运行上面的登录命令，或在 Magpie 侧边栏打开 **ChatGPT Dot** 页面，点「同步本机登录」（导入 `~/.codex/auth.json`）或手动填 Token。
2. **在 Magpie 里用**：登录完成后直接选 `ChatGPT Dot` 下的模型即可。
3. **给其他软件用（可选）**：
   - OpenAI 接口：`http://127.0.0.1:14326/v1`
   - Anthropic 接口：`http://127.0.0.1:14326`
   - API Key：填 ChatGPT Dot 页面「访问密钥」里的 `cae_...` 密钥

## 功能

- 支持 OpenAI（Responses / Chat）和 Anthropic 接口、工具调用、Fast / Ultra Fast 速度档位
- `gpt-6.3-astra` 支持传递 `ultra`（最高推理与自动委派）和 `persistent`（持续处理长任务），与 Ultra Fast 加速无关。更新后请刷新模型列表；实际可用性取决于 Dot 上游。其他模型仍将这两档映射为 `max`。
- 设置思考档位：Responses 用 `reasoning.effort`，Chat 用 `reasoning_effort`，Anthropic 用 `output_config.effort`。Persistent 不会让本地网关自动续跑或取消超时。
- 自带测试台：看 5h / 7d 已用百分比（保留上游精度）、测模型连通性和输出速度
- 「请求诊断」显示本地网关记录的最近 10 次请求，包括请求模型与档位、上游改派、耗时、客户端工具请求数和 Token 来源。网关未运行时不记录 Magpie 直连请求。旧记录来源未知；未返回状态或用量不表示没有消耗。客户端工具请求不是 Dot 原生子代理的执行凭证。

## 安全

- 只在本机 `127.0.0.1:14326` 运行，拦截外部网页调用；关闭 `local_proxy` 选项可停掉本地服务
- 调用 `/v1` 接口默认需要页面里的 `cae_...` 密钥
- 只有你手动点击导入时才读一次 `~/.codex/auth.json`，不读 Magpie 的登录库，也不消耗 Codex 的 refresh token

---

## English

Unofficial [Magpie](https://github.com/yetone/magpie) plugin for ChatGPT Dot using your own ChatGPT (Codex) login, with a local gateway and test console (`http://127.0.0.1:14326`).

- **Install:** `magpie plugin add chatgpt-dot-bridge && magpie plugin login codex-aeon`
- **Local gateway:** OpenAI (`/v1`) & Anthropic (`/v1/messages`) compatible; requires a `cae_...` key from the console.
- **Note:** Not affiliated with OpenAI; use at your own account risk. Requests share your ChatGPT Codex plan limits (same 5h / 7d windows).

## License

MIT
