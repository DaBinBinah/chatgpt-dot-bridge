# Changelog

## 0.3.0

- 扩展 Ultra / Persistent 思考档位：`gpt-6.3-astra`、`gpt-6.2-sol`、`gpt-6.2-astra`、`gpt-6.1-sol`、`gpt-6-sol`、`gpt-6-astra`、`gpt-5.6-luna` 依据真实上游探测开放 `ultra` / `persistent`。
- 新增 `applyExtraEfforts()`：当 ListModels 未完整声明可用档位时，按模型已知能力补齐，不改变 Luna 与图像模型上限。
- 未知自定义模型仍将 `ultra` / `persistent` 回落到 `max`；`gpt-6.1-terra` 因未完整验证暂不开放扩展档位。
- 新增 `persistent_effort` 选项，优先级高于 `max_effort`，默认关闭。
- UI 按模型能力显示 Ultra / Persistent 按钮；Luna 与图像模型不会误显示。
