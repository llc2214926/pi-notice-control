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

type NotificationRequest = { outcome: AgentActivityOutcome; title: string; message: string };

function isNotificationRequest(value: unknown): value is NotificationRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const request = value as Record<string, unknown>;
  return (request.outcome === "completed" || request.outcome === "aborted" || request.outcome === "error")
    && typeof request.title === "string"
    && typeof request.message === "string";
}

export function registerNotifications(
  pi: ExtensionAPI,
  getConfig: () => NotifyConfig | undefined,
  getWarning: () => ExtensionUIContext["notify"] | undefined,
): void {
  let outcome: AgentActivityOutcome | undefined;
  let sessionContext: ExtensionContext | undefined;
  let generation = 0;
  const warned = new Set<string>();
  const enabled = (ctx: ExtensionContext): boolean => process.platform === "darwin" && ctx.mode === "tui" && getConfig()?.enabled === true;
  const sendOutcome = (finalOutcome: AgentActivityOutcome, ctx: ExtensionContext, request?: Pick<NotificationRequest, "title" | "message">): void => {
    if (!enabled(ctx)) return;
    const config = getConfig()!;
    if (finalOutcome === "completed" ? !config.onCompleted : !config.onInterrupted) return;
    const defaultTitle = finalOutcome === "completed" ? "任务已完成" : finalOutcome === "error" ? "任务失败" : "任务已中断";
    const title = displayText(request?.title ?? defaultTitle);
    const label = displayText(ctx.sessionManager.getSessionName() ?? ctx.sessionManager.getSessionId());
    const message = displayText(request?.message ?? (label ? `${label}：${title}` : title));
    if (title && message) void notify(["send", title, message]);
  };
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

  pi.events.on("pi-notice-control:notification", (data) => {
    if (sessionContext && isNotificationRequest(data)) sendOutcome(data.outcome, sessionContext, data);
  });
  pi.on("session_start", (_event, ctx) => {
    generation++;
    outcome = undefined;
    sessionContext = ctx;
    if (enabled(ctx)) void notify(["prepare"]);
  });
  pi.on("session_shutdown", () => { generation++; outcome = undefined; sessionContext = undefined; });
  pi.on("before_agent_start", () => { outcome = undefined; });
  pi.on("turn_end", (event) => { outcome = event.outcome; });
  pi.on("agent_before_settle", (event) => { outcome = event.outcome; });
  pi.on("agent_settled", (event, ctx) => {
    if (event.aborted) {
      outcome = undefined;
      return;
    }
    const finalOutcome = outcome;
    outcome = undefined;
    if (finalOutcome) sendOutcome(finalOutcome, ctx);
  });
}
