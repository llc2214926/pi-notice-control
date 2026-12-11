import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify, stripVTControlCharacters } from "node:util";
import { getAgentDir, type AgentActivityOutcome, type ExtensionAPI, type ExtensionContext, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { NotifyConfig } from "./rules.ts";

const execute = promisify(execFile);
const BUNDLE_ID = "dev.pi.notice-control";
const APP_NAME = "Pi Notice Control";
const INFO = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${BUNDLE_ID}</string>
<key>CFBundleName</key><string>${APP_NAME}</string>
<key>CFBundleDisplayName</key><string>${APP_NAME}</string>
<key>CFBundleExecutable</key><string>pi-notice</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundleShortVersionString</key><string>1.0</string>
<key>LSUIElement</key><true/>
<key>LSBackgroundOnly</key><true/>
</dict></plist>`;

async function buildHelper(): Promise<string> {
  const source = await readFile(new URL("./macos-notify.swift", import.meta.url));
  const version = createHash("sha256").update(source).update(INFO).update(process.arch).digest("hex").slice(0, 16);
  const root = join(getAgentDir(), "cache", "notice-control");
  const target = join(root, version);
  const executable = join(target, `${APP_NAME}.app`, "Contents", "MacOS", "pi-notice");
  if (existsSync(executable)) return executable;
  await mkdir(root, { recursive: true, mode: 0o700 });
  const temporary = await mkdtemp(join(root, "build-"));
  try {
    const app = join(temporary, `${APP_NAME}.app`);
    await mkdir(join(app, "Contents", "MacOS"), { recursive: true });
    await writeFile(join(app, "Contents", "Info.plist"), INFO);
    const options = { timeout: 120_000, maxBuffer: 64 * 1024 };
    await execute("/usr/bin/xcrun", ["swiftc", fileURLToPath(new URL("./macos-notify.swift", import.meta.url)), "-O", "-o", join(app, "Contents", "MacOS", "pi-notice")], options);
    // 固定指定要求，让重编译后的助手继续使用相同通知身份。
    await execute("/usr/bin/codesign", ["--force", "--sign", "-", "-r", `=designated => identifier "${BUNDLE_ID}"`, app], options);
    try {
      await rename(temporary, target);
    } catch (error) {
      // 多个会话首次加载时，可复用先完成编译的完整应用。
      if (!existsSync(executable) || !["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
    return executable;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

function displayText(text: string): string {
  return stripVTControlCharacters(text).replace(/\p{Cc}/gu, "").slice(0, 256);
}

export function registerNotifications(
  pi: ExtensionAPI,
  getConfig: () => NotifyConfig | undefined,
  getWarning: () => ExtensionUIContext["notify"] | undefined,
): void {
  let helper: Promise<string> | undefined;
  let outcome: AgentActivityOutcome | undefined;
  let generation = 0;
  const warned = new Set<string>();
  const enabled = (ctx: ExtensionContext): boolean => process.platform === "darwin" && ctx.mode === "tui" && getConfig()?.enabled === true;
  const warn = (status: string, message: string): void => {
    if (warned.has(status)) return;
    warned.add(status);
    getWarning()?.(`[notice-control] ${message}`, "warning");
  };
  const notify = async (args: string[]): Promise<void> => {
    const current = generation;
    try {
      helper ??= buildHelper().catch((error: unknown) => { helper = undefined; throw error; });
      const executable = await helper;
      if (current !== generation || !getConfig()?.enabled) return;
      const { stdout } = await execute(executable, args, { timeout: 120_000, maxBuffer: 16 * 1024 });
      if (current !== generation) return;
      const result = JSON.parse(stdout) as { status?: string; message?: string };
      if (result.status === "denied" || result.status === "alerts-disabled") {
        warn(result.status, `请在系统设置 → 通知 → ${APP_NAME} 中允许通知并选择横幅或提醒；macOS 的“允许”需要你本人确认。`);
      } else if (result.status !== "ready" && result.status !== "sent") {
        throw new Error(result.message ?? "通知助手未返回有效状态");
      }
    } catch (error) {
      if (current === generation) warn("error", `桌面通知不可用。首次使用需要 Xcode Command Line Tools（xcode-select --install）。${String(error)}`);
    }
  };

  pi.on("session_start", (_event, ctx) => {
    generation++;
    outcome = undefined;
    if (enabled(ctx)) void notify(["prepare"]);
  });
  pi.on("session_shutdown", () => { generation++; outcome = undefined; });
  pi.on("before_agent_start", () => { outcome = undefined; });
  pi.on("turn_end", (event) => { outcome = event.outcome; });
  pi.on("agent_before_settle", (event) => { outcome = event.outcome; });
  pi.on("agent_settled", (event, ctx) => {
    const finalOutcome = event.aborted ? "aborted" : outcome;
    outcome = undefined;
    if (!enabled(ctx) || !finalOutcome) return;
    const config = getConfig()!;
    if (finalOutcome === "completed" ? !config.onCompleted : !config.onInterrupted) return;
    const title = finalOutcome === "completed" ? "任务已完成" : finalOutcome === "error" ? "任务失败" : "任务已中断";
    const label = displayText(ctx.sessionManager.getSessionName() ?? ctx.sessionManager.getSessionId());
    void notify(["send", title, label ? `${label}：${title}` : title]);
  });
}
