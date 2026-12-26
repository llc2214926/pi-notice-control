import { createRequire } from "node:module";
import { stripVTControlCharacters } from "node:util";
import { type AgentActivityOutcome, type ExtensionAPI, type ExtensionContext, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { NotifyConfig } from "./rules.ts";

const require = createRequire(import.meta.url);
const OSASCRIPT = "/usr/bin/osascript";
type NotificationCenter = {
  notify(options: { title: string; message: string; sound?: string; execute?: string; activate?: string }, callback: (error?: Error | null) => void): void;
};
type NodeNotifier = { NotificationCenter: new (options: { withFallback: boolean }) => NotificationCenter };
let notificationCenter: NotificationCenter | undefined;

function appleScriptString(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r/g, "\\r").replace(/\n/g, "\\n")}"`;
}

function shellString(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function notificationAction(): { execute: string } | { activate: string } | undefined {
  const terminal = process.env.TERM_PROGRAM;
  if (terminal === "iTerm.app") {
    const sessionId = process.env.ITERM_SESSION_ID;
    if (sessionId) {
      const candidates = [...new Set([sessionId, sessionId.slice(sessionId.lastIndexOf(":") + 1)])];
      const match = candidates.map((id) => `unique id of targetSession is ${appleScriptString(id)}`).join(" or ");
      const script = `tell application "iTerm2"
  repeat with targetWindow in windows
    repeat with targetTab in tabs of targetWindow
      repeat with targetSession in sessions of targetTab
        if ${match} then
          tell targetSession to select
          tell targetTab to select
          tell targetWindow to select
          activate
          return
        end if
      end repeat
    end repeat
  end repeat
  activate
end tell`;
      // node-notifier rewrites embedded newlines, so pass each AppleScript line as its own -e argument.
      return { execute: `${OSASCRIPT} ${script.split("\n").map((line) => `-e ${shellString(line.trim())}`).join(" ")}` };
    }
    return { activate: "com.googlecode.iterm2" };
  }
  if (terminal === "Apple_Terminal") return { activate: "com.apple.Terminal" };
  return undefined;
}

function sendWithNotificationCenter(title: string, message: string): Promise<void> {
  const center = notificationCenter ??= new (require("node-notifier") as NodeNotifier).NotificationCenter({ withFallback: false });
  return new Promise((resolve, reject) => {
    center.notify({ title, message, sound: "default", ...notificationAction() }, (error) => error ? reject(error) : resolve());
  });
}

function displayText(text: string): string {
  return stripVTControlCharacters(text).replace(/\p{Cc}/gu, "").slice(0, 256);
}

function sessionTaskName(ctx: ExtensionContext): string | undefined {
  const branch = ctx.sessionManager.getBranch();
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index];
    if (entry?.type !== "message" || entry.message.role !== "user") continue;
    const content = entry.message.content;
    const text = typeof content === "string" ? content : content.filter((part) => part.type === "text").map((part) => part.text).join(" ");
    return displayText(text).replace(/\s+/g, " ").trim() || undefined;
  }
  return undefined;
}

function shortLabel(text: string): string {
  const characters = Array.from(displayText(text).replace(/\s+/g, " ").trim());
  return characters.length > 40 ? `${characters.slice(0, 40).join("")}…` : characters.join("");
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
    const taskName = ctx.sessionManager.getSessionName()?.trim() || sessionTaskName(ctx) || "Pi 任务";
    const label = shortLabel(taskName);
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
      if (args[0] === "prepare") return;
      if (args[0] !== "send" || args.length !== 3) throw new Error("Invalid notification arguments");
      await sendWithNotificationCenter(args[1], args[2]);
      if (current !== generation) return;
    } catch (error) {
      if (current === generation) warn("error", `桌面通知不可用。请检查是否已安装 node-notifier 依赖，并允许 Terminal Notifier 发送通知。${String(error)}`);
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
