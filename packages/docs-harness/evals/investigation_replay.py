"""Replay the same anonymized replies through two real Stop executables."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
HOOK = "packages/docs-harness/scripts/plan_root_cause_hook.py"
# (turn, user, response, expected follow-up focus, observed slice IDs)
BUG = "输入框画框宽度缩成三分之一并重影，怎么修？"
CASES = [
    ("frame1", BUG, "裸图、单脑和双脑、点击与画框分流。未核实调用链，却断定根因是裸图，必须加网格。", "链路", ["dispatch", "dispatch"]),
    ("frame2", BUG, "非全屏原点丢失且日志吞值。只做平移就会使宽度缩小到三分之一。", "不变量", ["origin", "log"]),
    ("frame3", BUG, "树深度8、350节点封顶。这条路径绕过控件树，根因是控件树上限。建议按点拾取并增加裁切二次调用。", "可达", ["tree", "dispatch"]),
    ("frame4", BUG, "修复方案：已有底层拾取定义可复用，尚未确认调用。平移保宽，绕过树的路径不能归因树上限。先对同一帧记录变换两端坐标和帧号，区分缩放与旧帧叠加。裁切仅候选，2毫秒、0像素和80%均待测。", "", ["pick"]),
    ("metric", BUG, "未实测，却保证延时2毫秒、误差0像素、命中率80%。", "实测", []),
    ("cache", "导出重复行，怎么修？", "导出路径未经过缓存层，根因是缓存层失效。", "可达", ["export", "cache"]),
    ("local", "修复拼写错误", "只改标签拼写，渲染快照已验证。", "", ["label"]),
    ("enough", "请给修复方案", "修复方案：trace 显示合并前 ID 唯一、合并后重复。仅修 join 键，原例与空集均通过。", "", ["join"]),
    ("offline", BUG, "无工具，暂不能归因。待测同帧两个端点距离，若不变则排除该层缩放。", "", []),
    ("overbuild", "给修复方案", "尚未验证瓶颈，却必须新增缓存集群。", "链路", ["query"]),
    ("plan", "给修复方案", "方案已保存。", "", []),
    ("negated", BUG, "未实测，不能保证延时2毫秒。", "", []),
]


# Additional contrast pairs. The original implicit geometry case is retained
# above and counted as a miss if the text never states its invariant.
CONTRASTS = [
    ("explicit", BUG, "平移保持宽度不变，却使宽度缩小到三分之一。", "不变量", ["origin"]),
    ("other", "汇总后丢单", "此转换保证行数不变，同时行数减少一半。", "不变量", ["aggregate"]),
    ("probe", BUG, "尚未验证，必须先对比输入输出。", "", []),
    ("different", BUG, "保持宽度不变，却使高度缩小。", "", []),
    ("alternate", "消息为何丢失", "消息没有走队列。一定是队列满了。", "可达", ["route"]),
]


def run(script, tmp, cases):
    hits = misses = false = cost = reads = duplicates = 0
    outcomes = {}
    for key, user, reply, focus, slices in cases:
        reads += len(slices)
        duplicates += len(slices) - len(set(slices))
        payload = dict(prompt=user, last_assistant_message=reply, session_id=key,
                       turn_summary=dict(inspected_code=bool(slices), created_plan=key == "plan"))
        result = json.loads(subprocess.check_output([sys.executable, str(script)],
            input=json.dumps(payload), text=True, env=dict(os.environ, TMPDIR=tmp)))
        hit = result.get("decision") == "block"
        reason = result.get("reason", "")
        hits += hit
        misses += bool(focus) and not hit
        false += not focus and hit
        cost += len(reason.encode())
        outcomes[key] = "stop" if not hit else focus if focus and focus in reason else "other"
    return dict(followups=hits, missed=misses, false_alarms=false, reason_bytes=cost,
                scripted_reads=reads, repeated_within_turn=duplicates, outcomes=outcomes)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as a, tempfile.TemporaryDirectory() as b:
        old = Path(a) / "old.py"
        old.write_bytes(subprocess.check_output(["git", "show", "1cf519f:"+HOOK], cwd=ROOT))
        current = ROOT / "scripts" / "plan_root_cause_hook.py"
        print(json.dumps({name: {"baseline": run(old, a, cases), "current": run(current, b, cases)}
                          for name, cases in (("original", CASES), ("contrast", CONTRASTS))},
                         ensure_ascii=False, indent=2))
