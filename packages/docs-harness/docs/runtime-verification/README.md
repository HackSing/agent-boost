# 运行态验证证据

A/B 级复杂任务、核心页面/交互改版或带 `acceptance_ref` 的 UI 证据包放在 `docs/runtime-verification/<task>/packet.json`（`risk=complex`），证据文件放在同目录 `evidence/`，随仓库提交。非 UI 小改动与 C 级局部 UI 微调（单弹窗/单组件样式、对齐、文案或状态行微调，未新增页面且无 `acceptance_ref`）放在 `.docs-harness/runtime/<task>/`（`risk=simple`），不入库。

验证默认在后台或隐藏窗口执行，不弹窗、不抢焦点，不自动打开资源管理器、图片查看器或文件夹；截图与日志直接写入 `evidence/`。只有真实硬件、系统权限、原生弹窗等无法后台的层才上前台，并按 [docs/contracts.md](../contracts.md) 第 4c 节的前台例外协议提前说明、收尾记录。

证据包字段、状态/数据覆盖矩阵、UI 视口（含 `mobile_ui` 与可选 `theme: light|dark`）与文案/可访问性要求，以及 `runtime check` 的拒绝规则见 [docs/contracts.md](../contracts.md) 第 4b 节（非 `install` 场景的 `realistic` 输入优先取自生产方真实完整产物经实际边界传递，不手捏残缺字段；`runtime check` 拒绝任何未替换的 `runtime init` 原始骨架占位符）。推荐先用 `runtime init` 生成骨架再补齐证据并校验：

```bash
python3 scripts/harness.py runtime init --target . \
  --task <task> --surface <web_ui|desktop_ui|mobile_ui|api|cli|install|other> \
  --risk <simple|complex> [--style <ios_hig|android_material|mobile_adaptive|desktop_native|web_app|cover_editorial|illustration_asset>] \
  [--mock] [--acceptance-ref <path>]
python3 scripts/harness.py runtime inspect --target . \
  --image <图1> --image <图2> [--expected-size WxH ...] [--check-bleed] --json
python3 scripts/harness.py runtime check --target . \
  --packet docs/runtime-verification/<task>/packet.json --json
```

大任务全量实机闭环（`live_e2e`）：先用 `acceptance create` 冻结 `live_e2e` 契约与逐条 `pass_criteria`/`fail_criteria`（默认停下等用户确认再跑实机），再在证据包填写 `acceptance_ref`、`flows[].criterion_id`、`iterations[].deploy_ref` 与终轮 `rechecked_criteria`；`runtime check` 硬拒 `mock=true`、漏测实机标准与未重部署复测，`acceptance record` 与 `assets-check` 同步联动校验提交态 `packet.json`。

前端前置设计简报、交互原型与产品视觉总监审查：UI/封面/插图任务在动工前先运行 `runtime init [--style]`，读取自动生成的 `.docs-harness/inputs/<task>-frontend-design-brief.md` 锁定分端设计风格、项目既有设计 Token 与视觉素材 AI 生图提示词 6 条铁律（画芯与排版解耦）；较大界面改动先输出 `.docs-harness/views/<task>-prototype.html`，**呈交用户确认前须先后台无头双视口截图（`.docs-harness/views/<task>-prototype-shots/`）、跑 `runtime inspect` 并按 `.docs-harness/inputs/<task>-prototype-review-prompt.md` 过「产品视觉总监」预审修清 P0/P1 至 `approved`**，再交用户确认；复杂 UI/视觉素材成图后先跑 `runtime inspect` 0.3 秒本地确定性像素体检并将摘要贴入 `.docs-harness/inputs/<task>-visual-director-prompt.md`，委派轻量快速档只读子智能体（禁写像素脚本，二审复用原会话增量复核）实读双图并按同源六维尺子裁决记入 `ui.visual_review`（关联 `acceptance_ref` 的 UI 包必填且终态须 `approved`）。

证据包只证明结构和观察覆盖成立，不证明截图与实际页面一致，也不替代真实用户验收。
