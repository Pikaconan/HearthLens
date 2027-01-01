import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  DEFAULT_OVERLAY_TOGGLE_HOTKEY,
  hotkeyFromKeyboardEvent,
  normalizeHotkey,
  parseHotkey,
} from "../src/lib/hotkey.ts";

test("hotkey parser normalizes modifier order and supported keys", () => {
  assert.equal(DEFAULT_OVERLAY_TOGGLE_HOTKEY, "Ctrl+Shift+H");
  assert.equal(normalizeHotkey("Ctrl+Shift+H").value, "Ctrl+Shift+H");
  assert.equal(normalizeHotkey(" shift + ctrl + h ").value, "Ctrl+Shift+H");
  assert.equal(normalizeHotkey("ALT+CTRL+F12").value, "Ctrl+Alt+F12");
  assert.equal(normalizeHotkey("Shift+Alt+9").value, "Alt+Shift+9");
  assert.equal(normalizeHotkey("Control+A").value, "Ctrl+A");
  for (const key of ["A", "Z", "0", "9", "F1", "F12"]) {
    const res = normalizeHotkey(`Ctrl+${key}`);
    assert.equal(res.error, null);
    assert.equal(res.value, `Ctrl+${key}`);
  }
});

test("hotkey parser rejects invalid, incomplete, or unsupported combinations with Chinese errors", () => {
  for (const bad of [
    "",
    "   ",
    "H",
    "Ctrl",
    "Ctrl+Shift",
    "Ctrl+Shift+",
    "+H",
    "Ctrl+Shift+AB",
    "Ctrl+Shift+H+K",
    "Ctrl+Ctrl+H",
    "Ctrl+Shift+F13",
    "Ctrl+Shift+Space",
    "Win+Shift+H",
  ]) {
    const res = parseHotkey(bad);
    assert.equal(res.value, null, `expected invalid: ${bad}`);
    assert.ok(res.error && /快捷键|不支持|格式/.test(res.error), `unexpected error: ${res.error}`);
  }
});

test("keyboard recorder maps physical keys and modifiers into canonical combos", () => {
  assert.equal(
    hotkeyFromKeyboardEvent({
      key: "H",
      code: "KeyH",
      ctrlKey: true,
      altKey: false,
      shiftKey: true,
      metaKey: false,
    }).value,
    "Ctrl+Shift+H"
  );
  assert.equal(
    hotkeyFromKeyboardEvent({
      key: "!",
      code: "Digit1",
      ctrlKey: false,
      altKey: true,
      shiftKey: true,
      metaKey: false,
    }).value,
    "Alt+Shift+1"
  );
  assert.equal(
    hotkeyFromKeyboardEvent({
      key: "F7",
      code: "F7",
      ctrlKey: true,
      altKey: false,
      shiftKey: false,
      metaKey: false,
    }).value,
    "Ctrl+F7"
  );
  const modifierOnly = hotkeyFromKeyboardEvent({
    key: "Control",
    code: "ControlLeft",
    ctrlKey: true,
    altKey: false,
    shiftKey: true,
    metaKey: false,
  });
  assert.equal(modifierOnly.value, null);
  assert.equal(modifierOnly.preview, "Ctrl+Shift+…");
  assert.match(
    hotkeyFromKeyboardEvent({
      key: "h",
      code: "KeyH",
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: false,
    }).error,
    /修饰键/
  );
  assert.match(
    hotkeyFromKeyboardEvent({
      key: "h",
      code: "KeyH",
      ctrlKey: true,
      altKey: false,
      shiftKey: false,
      metaKey: true,
    }).error,
    /Win|Command/
  );
});

test("hotkey settings UI, commands, state machine and event wiring are present", () => {
  const settings = readFileSync("src/components/SettingsPage.tsx", "utf8");
  assert.match(settings, /overlayToggleHotkeyEnabled/);
  assert.match(settings, /快捷键录制器/);
  assert.match(settings, /恢复默认/);
  assert.match(settings, /清空/);
  assert.match(settings, /role="alert"/);
  assert.match(settings, /getOverlayHotkeyStatus/);
  assert.match(settings, /getOverlayTempHidden/);
  assert.match(settings, /onOverlayTempHiddenChanged/);
  assert.match(settings, /disabled=\{overlayTempHidden\}/);
  assert.match(settings, /浮窗已临时隐藏，请先恢复显示后再解锁布局/);

  const app = readFileSync("src/App.tsx", "utf8");
  assert.match(app, /浮窗已由快捷键临时隐藏/);
  assert.match(app, /立即恢复/);
  assert.match(app, /onOverlayTempHiddenChanged/);

  const tauri = readFileSync("src/lib/tauri.ts", "utf8");
  assert.match(tauri, /get_overlay_temp_hidden/);
  assert.match(tauri, /set_overlay_temp_hidden/);
  assert.match(tauri, /get_overlay_hotkey_status/);
  assert.match(tauri, /overlay-temp-hidden-changed/);

  const rustHotkey = readFileSync("src-tauri/src/hotkey.rs", "utf8");
  assert.match(rustHotkey, /RegisterHotKey/);
  assert.match(rustHotkey, /UnregisterHotKey/);
  assert.match(rustHotkey, /GetMessageW/);
  assert.match(rustHotkey, /WM_HOTKEY/);

  const overlayBg = readFileSync("src-tauri/src/background/overlay.rs", "utf8");
  assert.match(overlayBg, /overlay_temp_hidden/);
  const gameBg = readFileSync("src-tauri/src/background/game.rs", "utf8");
  assert.match(gameBg, /is_create_game[\s\S]{0,160}set_overlay_temp_hidden/);
  const lib = readFileSync("src-tauri/src/lib.rs", "utf8");
  assert.match(lib, /overlay_locked = true/);
  assert.match(lib, /set_overlay_passthrough\(&overlay, true\)/);
  assert.match(lib, /overlay-temp-hidden-changed/);
  assert.match(lib, /ensure_overlay_unlock_allowed/);
  const overlayCommands = readFileSync("src-tauri/src/commands/overlay.rs", "utf8");
  assert.match(overlayCommands, /ensure_overlay_unlock_allowed\(true\)/);
  assert.match(overlayCommands, /set_overlay_locked/);
});
