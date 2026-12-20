import { lstatSync } from "node:fs";

// Inspect the old entry itself, never follow a user-owned link or touch its files.
if (lstatSync(new URL("../dist", import.meta.url), { throwIfNoEntry: false })) {
  console.warn(
    "[agent-fast] 警告：检测到根目录 dist，本次构建不会更新它。旧二进制、npm link 和宿主配置仍可能指向旧版。\n" +
    "请先运行 npm ci --prefix packages/agent-fast，构建成功后在 packages/agent-fast 内重新 npm link（如曾使用），" +
    "核对路径和版本，按根 README 的迁移步骤预览并重装原宿主。请先保留旧 dist。"
  );
}
