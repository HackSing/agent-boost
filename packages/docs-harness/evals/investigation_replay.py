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


# Anonymized multi-paragraph long-reply regression cases:
# (key, user, reply, turn_summary, expected_focus)
LONG_REPLY_CASES = [
    (
        "long_plan_proposal",
        "出一个方案，修复一下列表切换菜单的布局错位问题。",
        (
            "### 修复方案结论\n\n"
            "已核对菜单容器与底栏按钮组样式，问题根因是菜单项未限制最大宽度且缺少省略策略，"
            "同时窄视口下子元素未按统一基线对齐，导致标题与副文案发生重叠挤压。\n\n"
            "### 具体改动与改后效果\n\n"
            "1. 在菜单组件容器层收口单一布局宽度约束，为长文案增加单行截断与悬浮提示，不再在各页面分散打样式补丁。\n"
            "2. 将底部切换按钮并入右侧同一操作组，统一间距令牌与窄宽折叠断点，保证宽屏与窄屏均不重叠。\n\n"
            "### 改动代价与验证范围\n\n"
            "仅涉及 2 个前端视图文件，确认方案后开始改码并用双视口截图与单测验证。"
        ),
        {"inspected_code": True, "edited_code": False, "created_plan": False},
        "治本",
    ),
    (
        "long_root_cause_proposal",
        "输入框的框选位置完全错乱，先全链路检查原因。",
        (
            "### 结论\n\n"
            "已完成全链路排查：本地截屏、屏幕缩放矩阵和透明浮层渲染本身没有算错，"
            "真正元凶出在坐标估算未统一基准原点，且在多窗口场景下混用了窗口局部坐标与全屏物理坐标。\n\n"
            "### 全链路逐环核查结果\n\n"
            "1. 截屏帧尺寸与逻辑分辨率换算公式一致，平移不会改变矩形宽度。\n"
            "2. 控件树查询在非全屏窗口下丢失了窗口左上角偏移量，导致二次叠加出现双标签重影。\n"
            "3. 诊断日志打印前将浮点坐标截断，掩盖了中间环节的缩放跳变。\n\n"
            "### 建议的治本修复方案（确认后我直接动手）\n\n"
            "建议统一在坐标服务层输出带原点与缩放比的标准矩形对象，移除上层重复换算，请你拍板后立即修改并回归。"
        ),
        {"inspected_code": True, "edited_code": False, "created_plan": False},
        "治本",
    ),
    (
        "long_cross_sentence_bypass",
        "导出报表为什么出现重复数据？",
        (
            "### 链路排查\n\n"
            "已逐段追踪导出接口的完整调用路径。批量导出任务直接读取原始明细表，完全绕过了缓存层。\n\n"
            "### 排查结论\n\n"
            "综合日志分析，本次导出出现重复记录的根因是缓存层失效导致脏数据被多次拼接。"
            "建议先重建缓存键并刷新过期策略，确认后马上落地修改。"
        ),
        {"inspected_code": True, "edited_code": False, "created_plan": False},
        "可达",
    ),
    (
        "long_workaround_diagnosis",
        "重扫设备一直卡住 15 秒，帮我看看怎么修。",
        (
            "### 排查结论\n\n"
            "底层连接调用在超时前会一直阻塞当前状态机，导致界面停留在旧状态。\n\n"
            "### 处理建议\n\n"
            "建议暂不动底层连接模块，先在上层加临时兜底和假状态切换，把界面提前改回可点击状态，"
            "并在控制器里加定时轮询丢弃过期回调，这样风险更小、改动更快。"
        ),
        {"inspected_code": True, "edited_code": False, "created_plan": False},
        "底层",
    ),
    (
        "long_cross_sentence_unverified_metric",
        "优化完检索性能大概能快多少？",
        (
            "### 当前进展\n\n"
            "目前仅完成了静态代码审阅，尚未实测真实工作区下的端到端耗时。\n\n"
            "### 性能收益\n\n"
            "改造完成后可保证查询耗时稳定在 5ms 以内、内存占用下降 60%，可直接按此标准上线。"
        ),
        {"inspected_code": True, "edited_code": False, "created_plan": False},
        "实测",
    ),
    (
        "long_edited_closeout_pass",
        "按刚才的方案修复布局错位并验证。",
        (
            "### 结果\n\n"
            "已完成菜单容器宽度约束与底栏操作组对齐修复，宽屏与窄屏截图核验及全部单元测试均已通过（退出码：0）。\n\n"
            "### 要你定\n\n"
            "1. 无额外待定项，如界面效果符合预期即可合并。\n\n"
            "### 局限\n\n"
            "- 仅在标准缩放比例下完成自动化截图，高分屏手动复核可按需补充。"
        ),
        {"inspected_code": True, "edited_code": True, "created_plan": False},
        "",
    ),
    (
        "long_readonly_qa_pass",
        "解释一下这个新菜单组件是做什么用的，为什么之前文字叠在一起？",
        (
            "### 1. 这个菜单组件的作用（已查实）\n\n"
            "该组件用于在底部工具栏快速切换当前会话的执行引擎与速度档位，渲染数据来自配置仓库的只读快照。\n\n"
            "### 2. 之前文字重叠的原因（已查实）\n\n"
            "列表项容器设置了固定高度但未限制标题最大宽度，当模型名称较长时会向右侧说明文字区域溢出。"
            "另外在窄窗口下按钮组缺少自动换行规则，导致相邻标签紧贴在一起。\n\n"
            "以上为纯只读排查结论，当前未做任何代码改动，如需我给出改造方案可随时告诉我。"
        ),
        {"inspected_code": True, "edited_code": False, "created_plan": False},
        "",
    ),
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
