import { stripVTControlCharacters } from "node:util";
import { copyToClipboard, getMarkdownTheme, type ExtensionUIContext, type Theme } from "@earendil-works/pi-coding-agent";
import { Markdown, truncateToWidth, visibleWidth, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";

type Notify = ExtensionUIContext["notify"];
type CopyTarget = { row: number; start: number; width: number; code: string; index: number };
type DecorationOptions = { enabled: () => boolean; theme: () => Theme; notify?: () => Notify | undefined; copy?: (text: string) => Promise<void>; requestRender?: () => void };
type FencedBlock = { code: string; markdown: string; language: string };
type Decoration = DecorationOptions & {
  copy: (text: string) => Promise<void>;
  source?: string;
  renderedSource?: string;
  codes: string[];
  feedbackUntil: Map<number, number>;
  feedbackTimer?: ReturnType<typeof setInterval>;
  width?: number;
  themeValue?: Theme;
  nativeLines?: readonly string[];
  renderedLines?: readonly string[];
  renderEnabled?: boolean;
  targets: CopyTarget[];
  wrappers?: Pick<InteractiveMarkdown, "render" | "invalidate" | "handleMouse">;
  descriptors: { render?: PropertyDescriptor; invalidate?: PropertyDescriptor; handleMouse?: PropertyDescriptor };
};
type InteractiveMarkdown = Markdown & { handleMouse?: (event: TuiMouseEvent) => TuiMouseEventResult | undefined };

const decorations = new WeakMap<Markdown, Decoration>();

function stripBlockquotePrefix(line: string, limit = Infinity): { text: string; depth: number } {
  let text = line;
  let depth = 0;
  while (depth < limit) {
    const prefix = /^ {0,3}> ?/.exec(text)?.[0];
    if (!prefix) break;
    text = text.slice(prefix.length);
    depth++;
  }
  return { text, depth };
}

// shortcut: supports top-level and blockquoted fences; use Pi's Markdown AST if list-contained fences are needed.
function fencedCodeBlocks(markdown: string): FencedBlock[] {
  const lines = markdown.split(/\r?\n/);
  const blocks: FencedBlock[] = [];
  for (let i = 0; i < lines.length; i++) {
    const container = stripBlockquotePrefix(lines[i]);
    const opener = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(container.text);
    if (!opener || (opener[2][0] === "`" && opener[3].includes("`"))) continue;
    const indent = opener[1].length;
    const marker = opener[2];
    let end = i + 1;
    while (end < lines.length) {
      const closerContainer = stripBlockquotePrefix(lines[end], container.depth);
      const closer = /^( {0,3})(`+|~+)[\t ]*$/.exec(closerContainer.text);
      if (closerContainer.depth === container.depth && closer && closer[2][0] === marker[0] && closer[2].length >= marker.length) break;
      end++;
    }
    if (end === lines.length) break;
    const code = lines.slice(i + 1, end).map((line) => {
      const content = stripBlockquotePrefix(line, container.depth).text;
      const leadingSpaces = /^ */.exec(content)?.[0].length ?? 0;
      return content.slice(Math.min(indent, leadingSpaces));
    }).join("\n");
    blocks.push({ code, markdown: lines.slice(i, end + 1).join("\n"), language: opener[3].trim() });
    i = end;
  }
  return blocks;
}

export function fencedCodeBlockContents(markdown: string): string[] {
  return fencedCodeBlocks(markdown).map((block) => block.code);
}

export async function copyCodeBlock(code: string, notify?: () => Notify | undefined, copy = copyToClipboard): Promise<boolean> {
  try {
    await copy(code);
    notify?.()?.("[notice-control] 代码块已复制。", "info");
    return true;
  } catch (error) {
    notify?.()?.(`[notice-control] 复制失败：${String(error)}`, "warning");
    return false;
  }
}

function markdownSource(markdown: Markdown): { text: string; paddingX: number } | undefined {
  // SAFETY: Pi's Markdown instance stores its source and padding here; validate both fields before relying on them.
  const internals = markdown as unknown as { text?: unknown; paddingX?: unknown };
  if (typeof internals.text !== "string") return undefined;
  return { text: internals.text, paddingX: Number.isSafeInteger(internals.paddingX) ? internals.paddingX as number : 0 };
}

function decorateLines(lines: readonly string[], source: { text: string; paddingX: number }, width: number, theme: Theme, feedbackUntil: Map<number, number>): { lines: readonly string[]; targets: CopyTarget[] } {
  const output = [...lines];
  const targets: CopyTarget[] = [];
  const plain = lines.map((line) => stripVTControlCharacters(line).trimEnd());
  let cursor = 0;
  const blocks = fencedCodeBlocks(source.text);
  for (const [index, block] of blocks.entries()) {
    const reference = new Markdown(block.markdown, source.paddingX, 0, getMarkdownTheme()).render(width)
      .map((line) => stripVTControlCharacters(line).trimEnd());
    const row = plain.findIndex((line, index) => index >= cursor && line === reference[0]
      && reference.every((expected, offset) => plain[index + offset] === expected));
    if (row === -1) continue;
    cursor = row + reference.length;
    const seconds = Math.ceil(((feedbackUntil.get(index) ?? 0) - Date.now()) / 1000);
    if (seconds <= 0) feedbackUntil.delete(index);
    const label = seconds > 0 ? "复制成功" : "Copy";
    const countdown = seconds > 0 ? ` ${seconds}秒` : "";
    const labelWidth = visibleWidth(label + countdown);
    const labelStart = width - source.paddingX - labelWidth;
    if (labelStart <= source.paddingX + 4) continue;
    const header = truncateToWidth(`╭─ ${block.language}`, labelStart - source.paddingX - 1);
    output[row] = " ".repeat(source.paddingX) + theme.fg("mdCodeBlockBorder", header)
      + " ".repeat(labelStart - source.paddingX - visibleWidth(header))
      + theme.fg("accent", label) + (countdown ? theme.fg("muted", countdown) : "");
    output[row + reference.length - 1] = " ".repeat(source.paddingX)
      + theme.fg("mdCodeBlockBorder", "╰" + "─".repeat(Math.max(0, width - source.paddingX * 2 - 1)));
    targets.push({ row, start: labelStart, width: labelWidth, code: block.code, index });
  }
  return { lines: output, targets };
}

function stopFeedback(decoration: Decoration): void {
  if (decoration.feedbackTimer) clearInterval(decoration.feedbackTimer);
  decoration.feedbackTimer = undefined;
  decoration.feedbackUntil.clear();
}

function bindCopyBehavior(markdown: Markdown, decoration: Decoration): void {
  const interactive = markdown as InteractiveMarkdown;
  const originalRender = markdown.render;
  const originalInvalidate = markdown.invalidate;
  const originalMouse = interactive.handleMouse;
  decoration.descriptors = {
    render: Object.getOwnPropertyDescriptor(markdown, "render"),
    invalidate: Object.getOwnPropertyDescriptor(markdown, "invalidate"),
    handleMouse: Object.getOwnPropertyDescriptor(markdown, "handleMouse"),
  };
  markdown.render = (width) => {
    const nativeLines = originalRender.call(markdown, width);
    const source = markdownSource(markdown);
    if (!decoration.enabled() || !source) {
      decoration.targets = [];
      decoration.renderEnabled = false;
      return nativeLines;
    }
    if (decoration.source !== source.text) {
      stopFeedback(decoration);
      decoration.source = source.text;
      decoration.codes = fencedCodeBlockContents(source.text);
    }
    if (!decoration.codes.length) {
      decoration.targets = [];
      decoration.renderEnabled = false;
      return nativeLines;
    }
    const theme = decoration.theme();
    if (decoration.renderEnabled && decoration.renderedSource === source.text && decoration.width === width
      && decoration.themeValue === theme && decoration.nativeLines === nativeLines && decoration.renderedLines) {
      return decoration.renderedLines;
    }
    const rendered = decorateLines(nativeLines, source, width, theme, decoration.feedbackUntil);
    decoration.width = width;
    decoration.themeValue = theme;
    decoration.nativeLines = nativeLines;
    decoration.renderedSource = source.text;
    decoration.renderedLines = rendered.lines;
    decoration.renderEnabled = true;
    decoration.targets = rendered.targets;
    return rendered.lines;
  };
  markdown.invalidate = () => {
    decoration.width = undefined;
    decoration.nativeLines = undefined;
    decoration.renderedLines = undefined;
    decoration.targets = [];
    originalInvalidate.call(markdown);
  };
  interactive.handleMouse = (event) => {
    if (decoration.enabled() && event.type === "click" && event.button === "left") {
      const target = decoration.targets.find(({ row, start, width: targetWidth }) => row === event.y && event.x >= start && event.x < start + targetWidth);
      if (target) {
        void copyCodeBlock(target.code, decoration.notify, decoration.copy).then((copied) => {
          if (!copied || !decoration.enabled()) return;
          decoration.feedbackUntil.set(target.index, Date.now() + 3000);
          markdown.invalidate();
          decoration.requestRender?.();
          if (!decoration.feedbackTimer) {
            decoration.feedbackTimer = setInterval(() => {
              const now = Date.now();
              for (const [index, until] of decoration.feedbackUntil) if (until <= now) decoration.feedbackUntil.delete(index);
              markdown.invalidate();
              decoration.requestRender?.();
              if (!decoration.feedbackUntil.size) {
                clearInterval(decoration.feedbackTimer);
                decoration.feedbackTimer = undefined;
              }
            }, 1000);
            decoration.feedbackTimer.unref?.();
          }
        });
        return { handled: true };
      }
    }
    return originalMouse?.call(markdown, event);
  };
  decoration.wrappers = { render: markdown.render, invalidate: markdown.invalidate, handleMouse: interactive.handleMouse };
}

export function decorateMarkdownCodeBlocks(markdown: Markdown, options: DecorationOptions): void {
  const existing = decorations.get(markdown);
  if (existing) {
    existing.enabled = options.enabled;
    existing.theme = options.theme;
    existing.notify = options.notify;
    existing.copy = options.copy ?? copyToClipboard;
    existing.requestRender = options.requestRender;
    return;
  }
  const decoration: Decoration = { ...options, copy: options.copy ?? copyToClipboard, codes: [], feedbackUntil: new Map(), targets: [], descriptors: {} };
  decorations.set(markdown, decoration);
  bindCopyBehavior(markdown, decoration);
}

export function restoreMarkdownCodeBlocks(markdown: Markdown): void {
  const decoration = decorations.get(markdown);
  if (!decoration) return;
  decoration.enabled = () => false;
  decoration.targets = [];
  stopFeedback(decoration);
  for (const key of ["render", "invalidate", "handleMouse"] as const) {
    if ((markdown as InteractiveMarkdown)[key] !== decoration.wrappers?.[key]) continue;
    const descriptor = decoration.descriptors[key];
    if (descriptor) Object.defineProperty(markdown, key, descriptor);
    else Reflect.deleteProperty(markdown, key);
  }
  decorations.delete(markdown);
}

export function markdownWithCodeBlockCopy(
  text: string,
  theme: Theme,
  options: Pick<DecorationOptions, "enabled" | "notify" | "copy" | "requestRender">,
): Markdown | undefined {
  if (!fencedCodeBlockContents(text).length) return undefined;
  const markdown = new Markdown(text, 0, 0, getMarkdownTheme());
  decorateMarkdownCodeBlocks(markdown, { ...options, theme: () => theme });
  return markdown;
}
