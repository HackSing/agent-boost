> 状态：已验收-仅追溯
<!-- docs-harness:acceptance-document/v1 -->

# 首轮调查与按缺口补查验收

- 修订：2
- 关键符号：`evaluate_stop`、`_extract_turn_summary`
- 资产指纹：`sha256:60f2adde71b3d3aa02c8b142020d38865012a70b85d501a151f9dc4afaf157a8`
- 关联方案：`docs/plans/investigation-first.json`

## 验收目标

核对双包回归、脱敏回放和隔离安装入口

## 验收标准

### `tests` 双包构建与回归

- 状态：passed
- 类型：behavior_acceptance
- 层级：L2
- 证据：`docs/runtime-verification/investigation-first/evidence/build.txt`、`docs/runtime-verification/investigation-first/README.md`

### `cases` 同输入回放与成本

- 状态：passed
- 类型：behavior_acceptance
- 层级：L3
- 证据：`docs/runtime-verification/investigation-first/evidence/replay.json`、`docs/runtime-verification/investigation-first/README.md`

### `entry` 隔离宿主入口与去重

- 状态：passed
- 类型：behavior_acceptance
- 层级：L4
- 证据：`docs/runtime-verification/investigation-first/evidence/entry.txt`、`docs/runtime-verification/investigation-first/README.md`
