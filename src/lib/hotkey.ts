export interface ParsedHotkey {
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  key: string;
}

export const DEFAULT_OVERLAY_TOGGLE_HOTKEY = "Ctrl+Shift+H";

function parseKeyToken(token: string): string | null {
  const upper = token.trim().toUpperCase();
  if (upper.length === 1) {
    return /^[A-Z0-9]$/.test(upper) ? upper : null;
  }
  const match = /^F(\d{1,2})$/.exec(upper);
  if (match) {
    const n = Number(match[1]);
    if (n >= 1 && n <= 12) return `F${n}`;
  }
  return null;
}

/** Parse and validate Ctrl/Alt/Shift + A-Z / 0-9 / F1-F12. */
export function parseHotkey(input: string): { value: ParsedHotkey | null; error: string | null } {
  const trimmed = input.trim();
  if (!trimmed) {
    return { value: null, error: "快捷键不能为空，请使用 Ctrl / Alt / Shift + 字母 / 数字 / F1-F12" };
  }
  const tokens = trimmed.split("+");
  if (tokens.some((token) => !token.trim())) {
    return { value: null, error: "快捷键格式无效，请使用如 Ctrl+Shift+H 的格式" };
  }
  let ctrl = false;
  let alt = false;
  let shift = false;
  let key: string | null = null;
  for (const raw of tokens) {
    const token = raw.trim();
    const lower = token.toLowerCase();
    if (lower === "ctrl" || lower === "control") {
      if (ctrl) return { value: null, error: "快捷键修饰键重复：Ctrl" };
      ctrl = true;
    } else if (lower === "alt" || lower === "option" || lower === "opt") {
      // macOS "Option" is an accepted alias for Alt and normalizes to Alt.
      if (alt) return { value: null, error: "快捷键修饰键重复：Alt" };
      alt = true;
    } else if (lower === "shift") {
      if (shift) return { value: null, error: "快捷键修饰键重复：Shift" };
      shift = true;
    } else {
      if (key !== null) {
        return { value: null, error: "快捷键只能包含一个普通按键" };
      }
      const parsedKey = parseKeyToken(token);
      if (!parsedKey) {
        return {
          value: null,
          error: `不支持的按键：${token}（仅支持 A-Z、0-9、F1-F12）`,
        };
      }
      key = parsedKey;
    }
  }
  if (!key) {
    return { value: null, error: "快捷键缺少普通按键（仅支持 A-Z、0-9、F1-F12）" };
  }
  if (!ctrl && !alt && !shift) {
    return { value: null, error: "快捷键至少需要包含一个修饰键（Ctrl / Alt / Shift）" };
  }
  return { value: { ctrl, alt, shift, key }, error: null };
}

export function normalizeHotkey(input: string): { value: string | null; error: string | null } {
  const parsed = parseHotkey(input);
  if (!parsed.value) return { value: null, error: parsed.error };
  const parts: string[] = [];
  if (parsed.value.ctrl) parts.push("Ctrl");
  if (parsed.value.alt) parts.push("Alt");
  if (parsed.value.shift) parts.push("Shift");
  parts.push(parsed.value.key);
  return { value: parts.join("+"), error: null };
}

export interface HotkeyKeyEventLike {
  key: string;
  code?: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey?: boolean;
}

function isModifierOnlyKey(key: string): boolean {
  return ["Control", "Shift", "Alt", "Meta", "OS"].includes(key);
}

export function describeModifierPreview(event: HotkeyKeyEventLike): string | null {
  const parts: string[] = [];
  if (event.ctrlKey) parts.push("Ctrl");
  if (event.altKey) parts.push("Alt");
  if (event.shiftKey) parts.push("Shift");
  if (event.metaKey) parts.push("Win");
  return parts.length ? `${parts.join("+")}+…` : null;
}

/** Convert a browser KeyboardEvent into a canonical hotkey, or return a Chinese error. */
export function hotkeyFromKeyboardEvent(
  event: HotkeyKeyEventLike
): { value: string | null; error: string | null; preview: string | null } {
  if (isModifierOnlyKey(event.key)) {
    return { value: null, error: null, preview: describeModifierPreview(event) };
  }
  if (event.metaKey) {
    return {
      value: null,
      error: "不支持 Win/Command 键，请仅使用 Ctrl / Alt / Shift",
      preview: describeModifierPreview(event),
    };
  }
  let key: string | null = null;
  // Prefer physical code for letters/digits so Shift/Option layouts still map to A-Z/0-9.
  if (event.code) {
    const code = event.code;
    if (/^Key[A-Z]$/.test(code)) key = code.slice(3);
    else if (/^Digit[0-9]$/.test(code)) key = code.slice(5);
    else if (/^F([1-9]|1[0-2])$/.test(code)) key = code;
  }
  if (!key) {
    key = parseKeyToken(event.key);
  }
  if (!key) {
    return {
      value: null,
      error: "不支持的按键（仅支持 Ctrl / Alt / Shift + A-Z、0-9、F1-F12）",
      preview: describeModifierPreview(event),
    };
  }
  const parts: string[] = [];
  if (event.ctrlKey) parts.push("Ctrl");
  if (event.altKey) parts.push("Alt");
  if (event.shiftKey) parts.push("Shift");
  if (parts.length === 0) {
    return {
      value: null,
      error: "快捷键至少需要包含一个修饰键（Ctrl / Alt / Shift）",
      preview: `…+${key}`,
    };
  }
  parts.push(key);
  return { value: parts.join("+"), error: null, preview: null };
}
