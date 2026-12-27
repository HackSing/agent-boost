"""受管入口「输出规范」（表达口径、呈现形式阶梯、图表与可视化、收尾结构）的确定性守卫。

阶梯是提示词规则，确定性测试守住规则文本：四节统一结构、每个形式分支、交叉优先级、
四块顺序、附件位置与逐字快照同步。模型实际选型由 evals/evals.json 的 behavior 用例人工运行。
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from harness_test_base import ROOT

PROMPT_PATH = ROOT / "scripts" / "agent_prompt.md"
DOC_PATH = ROOT / "docs" / "output-format-ladder.md"
SNAPSHOT_START = "<!-- docs-harness:output-format-snapshot:start -->"
SNAPSHOT_END = "<!-- docs-harness:output-format-snapshot:end -->"

EXPECTED_LADDER = (
    ("问答、只读检查，一句话能答完", "纯文字 1–3 行，不上工具"),
    ("有改动的任务收尾、进度播报", "收尾按「收尾结构」四块；进度只写一行：现在做什么，下一步做什么"),
    ("要用户拍板", "编号选项，每项附推荐；宿主支持点选时用点选"),
    ("线性步骤", "编号列表，不画图"),
    ("对比几项", "表格"),
    ("逐条审一批、需要筛选", "交互网页，用户的选择存下来由 agent 读取"),
    ("新增页面、核心弹窗或布局/交互大改", "按「图表与交互原型」先出可点击单文件 HTML 原型确认（小样式/文案跳过）"),
    ("用户要看命令输出或改动细节", "代码块、diff 视图、改前改后截图"),
    ("教会别人", "先出脚本给用户确认，报出预计花费，再生成视频"),
    ("问答或只读检查完成、不属于上面任一种", "短结论 + 必要的图、表格或编号列表，不套四块"),
)

OUTPUT_SUBSECTIONS = (
    "### 1. 表达口径",
    "### 2. 呈现形式阶梯",
    "### 3. 图表与交互原型",
    "### 4. 收尾结构",
)

CLOSING_HEADINGS = (
    "1. **结果**",
    "2. **要你定**",
    "3. **你没要求的改动**",
    "4. **局限**",
)


def prompt_text() -> str:
    return PROMPT_PATH.read_text(encoding="utf-8")


def section_text(text: str, heading: str) -> str:
    start = text.index(heading)
    level = heading.split(" ", 1)[0]
    next_marker = f"\n{level} "
    end = text.find(next_marker, start + len(heading))
    return text[start:] if end < 0 else text[start:end]


def section(heading: str) -> str:
    return section_text(prompt_text(), heading)


def ladder_rows_from(section_body: str) -> list[tuple[str, str]]:
    rows: list[tuple[str, str]] = []
    for line in section_body.splitlines():
        if not line.startswith("|"):
            continue
        cells = [cell.strip() for cell in line.strip().strip("|").split("|")]
        if len(cells) == 3 and cells[0].isdigit():
            cells = cells[1:]
        if len(cells) != 2 or cells[0] in {"内容", "---"}:
            continue
        rows.append((cells[0], cells[1]))
    return rows


def ladder_rows() -> list[tuple[str, str]]:
    return ladder_rows_from(section("### 2. 呈现形式阶梯"))


class FormatLadderTest(unittest.TestCase):
    def test_unified_output_section_contains_all_four_subsections_in_order(self) -> None:
        text = section("## 输出规范")
        positions = [text.index(heading) for heading in OUTPUT_SUBSECTIONS]
        self.assertEqual(positions, sorted(positions))
        self.assertNotIn("\n## 呈现形式", prompt_text())
        self.assertNotIn("\n## 收尾", prompt_text())

    def test_every_branch_keeps_its_priority_and_output_form(self) -> None:
        rows = ladder_rows()
        self.assertEqual(len(rows), len(EXPECTED_LADDER))
        for priority, expected in enumerate(EXPECTED_LADDER, start=1):
            with self.subTest(priority=priority, branch=expected[0]):
                self.assertEqual(rows[priority - 1], expected)

    def test_crossing_rows_resolve_by_specificity(self) -> None:
        text = section("### 2. 呈现形式阶梯")
        self.assertIn("同一回复命中多行时，取更具体的一行。", text)
        self.assertIn("有改动的任务即使一句话能说清，收尾仍按「收尾结构」四块。", text)

    def test_read_only_completion_skips_closing_template(self) -> None:
        text = section("### 4. 收尾结构")
        self.assertIn("没有改动的回复（问答、只读检查）不套四块、不写记录", text)

    def test_diagram_and_prototype_routing_rules_present(self) -> None:
        text = section("### 3. 图表与交互原型")
        self.assertIn("出图不受上表顺序限制。", text)
        self.assertIn("用户表示没看懂、想看整体或要通俗解释", text)
        self.assertIn("三方以上来回交互、分支或状态变化、或分阶段且各有进入条件", text)
        self.assertIn("线性步骤、少量对比、填写说明不出图。", text)
        self.assertIn("解释类请求以图为主答案：先给一句结论，再给图", text)
        self.assertIn("图后最多补 3 条图里放不下的前提、边界或证据，不写步骤清单，不逐节点复述。", text)
        self.assertIn("有全幅/侧栏预览面板", text)
        self.assertIn("禁挤入窄聊天流", text)
        self.assertIn("改造先对齐真 UI", text)
        self.assertIn("精修走局部补丁禁整写", text)
        self.assertIn("大原型宜子智能体落盘防爆上下文", text)
        self.assertIn("呈交前先无头截图过视觉审查", text)
        self.assertIn(".docs-harness/views/<任务>-prototype.html", text)
        self.assertIn("无全幅面板", text)

    def test_command_and_diff_output_requires_an_explicit_request(self) -> None:
        rows = dict(ladder_rows())
        self.assertEqual(rows["用户要看命令输出或改动细节"], "代码块、diff 视图、改前改后截图")
        self.assertNotIn("命令、代码改动、界面改动", rows)

    def test_closing_blocks_keep_order_and_attachment_slot(self) -> None:
        text = section("### 4. 收尾结构")
        positions = [text.index(heading) for heading in CLOSING_HEADINGS]
        self.assertEqual(positions, sorted(positions))
        self.assertIn("四块是摘要结构，不是回复的全部。", text)
        self.assertIn(
            "用户要看图、表格、命令输出、diff 或截图时，放在「结果」句之后；记录路径始终是最后一行。",
            text,
        )
        self.assertIn("回复最后一行给收尾记录的路径", text)

    def test_archive_snapshot_matches_prompt_sections(self) -> None:
        doc = DOC_PATH.read_text(encoding="utf-8")
        self.assertIn("scripts/agent_prompt.md", doc)
        self.assertEqual(doc.count(SNAPSHOT_START), 1)
        self.assertEqual(doc.count(SNAPSHOT_END), 1)
        start = doc.index(SNAPSHOT_START) + len(SNAPSHOT_START)
        end = doc.index(SNAPSHOT_END)
        archived = doc[start:end].strip()
        expected = section_text(prompt_text(), "## 输出规范").strip()
        self.assertEqual(archived, expected)

    def test_plain_language_defaults_unified_in_expression_subsection(self) -> None:
        collab = section("## 协作准则")
        self.assertIn("面向用户的表达口径统一遵循「输出规范」", collab)
        voice = section("### 1. 表达口径")
        self.assertIn("通俗的产品/用户语言", voice)
        self.assertIn("少量关键文件名", voice)
        self.assertIn("默认隐藏函数名、变量名、行号、端口/CLI 参数、原始日志与终端命令", voice)
        self.assertIn("标证据等级（已查实/推测）", voice)


if __name__ == "__main__":
    unittest.main()
