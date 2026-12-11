import { execFile } from "node:child_process";
import { promisify, stripVTControlCharacters } from "node:util";
import { type AgentActivityOutcome, type ExtensionAPI, type ExtensionContext, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { NotifyConfig } from "./rules.ts";

const execute = promisify(execFile);
const OSASCRIPT = "/usr/bin/osascript";

function appleScriptString(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r/g, "\\r").replace(/\n/g, "\\n")}"`;
}

async function sendWithOsascript(args: string[]): Promise<void> {
  if (args[0] === "prepare") return;
  if (args[0] !== "send" || args.length !== 3) throw new Error("Invalid notification arguments");
  const script = `display notification ${appleScriptString(args[2])} with title ${appleScriptString(args[1])} sound name "default"`;
  await execute(OSASCRIPT, ["-e", script], { timeout: 120_000, maxBuffer: 16 * 1024 });
}

function displayText(text: string): string {
  return stripVTControlCharacters(text).replace(/\p{Cc}/gu, "").slice(0, 256);
}

export function registerNotifications(
  pi: ExtensionAPI,
  getConfig: () => NotifyConfig | undefined,
  getWarning: () => ExtensionUIContext["notify"] | undefined,
): void {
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
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (current !== generation || !getConfig()?.enabled) return;
      await sendWithOsascript(args);
      if (current !== generation) return;
    } catch (error) {
      if (current === generation) warn("error", `桌面通知不可用。请检查 macOS 通知设置，并允许当前终端或 osascript 发送通知。${String(error)}`);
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
