import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { getAgentDir, VERSION, type ExtensionAPI, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { findRule, parseConfig, type Config, type NoticeType } from "./rules.ts";
import { registerToolDisplay } from "./tool-display.ts";
import { registerToolGroups } from "./tool-groups.ts";
import { registerNotifications } from "./notify.ts";
import { copyCodeBlock, fencedCodeBlockContents } from "./code-blocks.ts";

type Notice = { id: number; time: string; message: string; type: NoticeType; action: "hide" | "show"; rule?: string };
const HISTORY_LIMIT = 100;
const MESSAGE_LIMIT = 4096;

function displayText(text: string): string {
  return stripVTControlCharacters(text).replace(/\p{Cc}/gu, (char) => char === "\t" || char === "\n" ? char : "");
}

export default function noticeControl(pi: ExtensionAPI): void {
  const version = /^([1-9]\d*)\.(0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(VERSION);
  if (!version || version[0] !== VERSION || (version[1] === "1" && Number(version[2]) < 8)) {
    throw new Error("pi-notice-control requires Pi >=1.8.0 (stable)");
  }

  const configPath = join(getAgentDir(), "notice-control.json");
  let config: Config | undefined;
  let enabled = false;
  let history: Notice[] = [];
  let nextId = 0;
  let restore: (() => void) | undefined;
  let notify: ExtensionUIContext["notify"] | undefined;

  const markdownCodeBlocks = () => config?.markdownCodeBlocks === true;
  registerToolDisplay(pi, () => config?.toolDisplay, markdownCodeBlocks, () => notify);
  const toolGroups = registerToolGroups(pi, () => config?.toolDisplay, markdownCodeBlocks);

  function reloadConfig(): Config | undefined {
    try {
      let raw: unknown;
      try {
        raw = JSON.parse(readFileSync(configPath, "utf8"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        raw = { rules: [] };
      }
      config = parseConfig(raw);
      enabled = config.enabled && restore !== undefined;
    } catch (error) {
      config = undefined;
      enabled = false;
      notify?.(`[notice-control] 配置加载失败，已停止过滤并恢复工具原始显示。${String(error)}`, "warning");
    }
    toolGroups.refresh();
    return config;
  }

  pi.on("session_start", (_event, ctx) => {
    toolGroups.stop();
    restore?.();
    restore = undefined;
    notify = undefined;
    config = undefined;
    enabled = false;
    history = [];
    nextId = 0;
    if (!ctx.hasUI) return;
    const ui = ctx.ui;
    const original = ui.notify;
    notify = (message, type) => original.call(ui, message, type);
    const loaded = reloadConfig();
    let active = true;
    const wrapper: ExtensionUIContext["notify"] = (message, type) => {
      if (!active) return original.call(ui, message, type);
      let hide = false;
      try {
        const level = type ?? "info";
        const rule = enabled && config ? findRule(config.rules, message, level) : undefined;
        history.push({
          id: ++nextId,
          time: new Date().toISOString(),
          // 复制 UTF-16 前缀，避免 V8 的字符串切片继续持有完整原文。
          message: message.length > MESSAGE_LIMIT
            ? `${Buffer.from(message.slice(0, MESSAGE_LIMIT), "utf16le").toString("utf16le")}…（已截断）`
            : message,
          type: level,
          action: rule?.action ?? "show",
          rule: rule?.id,
        });
        if (history.length > HISTORY_LIMIT) history.shift();
        hide = rule?.action === "hide";
      } catch (error) {
        enabled = false;
        notify?.(`[notice-control] 过滤异常，已停止过滤。${String(error)}`, "warning");
      }
      if (!hide) original.call(ui, message, type);
    };
    // shortcut: 依赖宿主共用可写 ui；官方提供通知中间件后替换此包装。
    try {
      ui.notify = wrapper;
      if (ui.notify !== wrapper) throw new Error("ctx.ui.notify 不可替换");
    } catch (error) {
      active = false;
      enabled = false;
      notify(`[notice-control] 无法安装通知过滤，原通知不受影响。${String(error)}`, "warning");
      return;
    }
    restore = () => {
      active = false;
      // 后装的包装可能仍引用 wrapper；停用它，但不覆盖别人的包装。
      if (ui.notify === wrapper) ui.notify = original;
    };
    enabled = loaded?.enabled === true;
    toolGroups.start(ctx);
  });

  registerNotifications(pi, () => config?.notify, () => notify);

  pi.registerCommand("copy-code", {
    description: "选择并复制当前会话模型回复中的代码块",
    handler: async (_args, ctx) => {
      if (ctx.mode !== "tui" || !notify) return;
      if (!markdownCodeBlocks()) {
        notify("[notice-control] 代码块增强未启用，请设置 markdownCodeBlocks: true。", "info");
        return;
      }
      const blocks = [...ctx.sessionManager.getBranch()].reverse().flatMap((entry) => entry.type === "message" && entry.message.role === "assistant"
        ? entry.message.content.flatMap((content) => content.type === "text" ? fencedCodeBlockContents(content.text) : [])
        : []);
      if (!blocks.length) { notify("[notice-control] 暂无完整代码块。", "info"); return; }
      const choices = blocks.map((code, index) => `#${index + 1} ${displayText(code).replace(/\s+/g, " ").slice(0, 100) || "（空代码块）"}`);
      const send = notify;
      const selected = await ctx.ui.select("复制代码块（最新回复在前）", choices);
      if (!selected || notify !== send) return;
      const index = choices.indexOf(selected);
      if (index !== -1) await copyCodeBlock(blocks[index], () => notify);
    },
  });

  pi.registerCommand("notifications", {
    description: "临时开启或关闭桌面通知",
    getArgumentCompletions: (prefix) => ["on", "off"]
      .filter((value) => value.startsWith(prefix)).map((value) => ({ value, label: value })),
    handler: async (args, ctx) => {
      if (!ctx.hasUI || !notify) return;
      const command = args.trim();
      if (command === "on" || command === "off") {
        if (!config) {
          notify("[notice-control] 配置无效，无法修改桌面通知开关。", "warning");
          return;
        }
        config.notify.enabled = command === "on";
        notify(`[notice-control] 桌面通知${config.notify.enabled ? "开启" : "关闭"}（仅当前会话，不修改 JSON）。`, "info");
        return;
      }
      notify("用法：/notifications [on|off]", "info");
    },
  });

  pi.on("session_shutdown", () => {
    toolGroups.stop();
    restore?.();
    restore = undefined;
    notify = undefined;
    history = [];
    config = undefined;
    enabled = false;
  });

  pi.registerCommand("notices", {
    description: "查看扩展通知记录；on/off 临时开关通知过滤；reload 重载配置",
    getArgumentCompletions: (prefix) => ["on", "off", "reload"]
      .filter((value) => value.startsWith(prefix)).map((value) => ({ value, label: value })),
    handler: async (args, ctx) => {
      if (!ctx.hasUI || !notify) return;
      const command = args.trim();
      if (command === "reload") {
        reloadConfig();
        if (config) notify(`[notice-control] 已载入 ${config.rules.length} 条规则，过滤${enabled ? "开启" : "关闭"}；工具精简${config.toolDisplay?.enabled ? "开启" : "关闭"}；桌面通知${config.notify.enabled ? "开启" : "关闭"}。`, "info");
        return;
      }
      if (command === "on" || command === "off") {
        enabled = command === "on" && config !== undefined && restore !== undefined;
        notify(`[notice-control] 过滤${enabled ? "开启" : "关闭"}。${config ? "" : "请修复配置后运行 /notices reload。"}`, "info");
        return;
      }
      if (command) {
        notify("用法：/notices [on|off|reload]", "info");
        return;
      }
      const records = [...history].reverse();
      if (!records.length) {
        notify(`[notice-control] 暂无通知记录。配置：${configPath}`, "info");
        return;
      }
      const choices = records.map((record) => `#${record.id} ${record.action === "hide" ? "隐藏" : "显示"} [${record.type}] ${displayText(record.message).replace(/\s+/g, " ").slice(0, 100)}`);
      const send = notify;
      const selected = await ctx.ui.select(`通知记录（最近 ${records.length}/${HISTORY_LIMIT} 条；过滤${enabled ? "开启" : "关闭"}）`, choices);
      if (!selected || notify !== send) return;
      const record = records[choices.indexOf(selected)];
      if (!record) return;
      send([
        `通知 #${record.id} · ${record.time}`,
        `等级：${record.type}；处理：${record.action}；规则：${record.rule ?? "无（未命中或过滤关闭）"}`,
        displayText(record.message),
      ].join("\n"), "info");
    },
  });
}
