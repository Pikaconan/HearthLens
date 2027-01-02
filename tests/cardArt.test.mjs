import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { cardRenderUrl, cardTileUrl } from "../src/types/tracker.ts";

function withWindow(value, run) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  if (value === undefined) {
    delete globalThis.window;
  } else {
    Object.defineProperty(globalThis, "window", {
      value,
      configurable: true,
      writable: true,
    });
  }
  try {
    return run();
  } finally {
    if (descriptor) {
      Object.defineProperty(globalThis, "window", descriptor);
    } else {
      delete globalThis.window;
    }
  }
}

test("card art URLs stay on HearthstoneJSON in plain browser and Node environments", () => {
  for (const win of [undefined, {}, { navigator: { platform: "MacIntel" } }]) {
    withWindow(win, () => {
      assert.equal(
        cardTileUrl("CORE_EDR_004_2026"),
        "https://art.hearthstonejson.com/v1/tiles/CORE_EDR_004_2026.jpg"
      );
      assert.equal(
        cardRenderUrl("CORE_EDR_004_2026", "zhCN", "512x"),
        "https://art.hearthstonejson.com/v1/render/latest/zhCN/512x/CORE_EDR_004_2026.png"
      );
    });
  }
});

test("macOS Tauri runtime routes card art through hsart:// custom protocol", () => {
  withWindow(
    { __TAURI_INTERNALS__: {}, navigator: { platform: "MacIntel" } },
    () => {
      assert.equal(
        cardTileUrl("CARD_A"),
        "hsart://localhost/tile/CARD_A.jpg"
      );
      assert.equal(
        cardRenderUrl("CARD_A", "zhCN", "256x"),
        "hsart://localhost/render/zhCN/256x/CARD_A.png"
      );
      assert.equal(
        cardRenderUrl("CARD_A", "zhTW", "512x"),
        "hsart://localhost/render/zhTW/512x/CARD_A.png"
      );
    }
  );
});

test("Windows Tauri runtime routes card art through http://hsart.localhost", () => {
  withWindow(
    { __TAURI_INTERNALS__: {}, navigator: { platform: "Win32" } },
    () => {
      assert.equal(
        cardTileUrl("CARD_W"),
        "http://hsart.localhost/tile/CARD_W.jpg"
      );
      assert.equal(
        cardRenderUrl("CARD_W", "zhCN", "512x"),
        "http://hsart.localhost/render/zhCN/512x/CARD_W.png"
      );
    }
  );
  withWindow(
    {
      __TAURI_INTERNALS__: {},
      navigator: { userAgentData: { platform: "Windows" }, userAgent: "Windows" },
    },
    () => {
      assert.equal(
        cardTileUrl("CARD_W2"),
        "http://hsart.localhost/tile/CARD_W2.jpg"
      );
    }
  );
});

test("Tauri CSP configuration does not block hsart image origins", () => {
  const config = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8"));
  const csp = config.app?.security?.csp;
  if (csp !== null && csp !== undefined) {
    assert.match(String(csp), /hsart:|http:\/\/hsart\.localhost/);
  }
});
