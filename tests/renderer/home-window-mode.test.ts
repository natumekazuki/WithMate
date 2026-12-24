import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  resolveHomeWindowModeFromSearch,
  resolveHomeWindowTitle,
} from "../../src/home/home-window-mode.js";

/** 共通 Home エントリーの検索文字列から、安全に表示モードを選ぶ。 */
describe("home-window-mode", () => {
  /** 設定の入口に通常の Home が表示されないことを確かめる。 */
  it("known mode を解決する", () => {
    assert.equal(resolveHomeWindowModeFromSearch("?mode=settings"), "settings");
  });

  /** モードを省略した場合と、過去や未知の値を渡した場合は Home へ戻す。 */
  it("unknown mode は home に戻す", () => {
    assert.equal(resolveHomeWindowModeFromSearch(""), "home");
    assert.equal(resolveHomeWindowModeFromSearch("?mode=memory"), "home");
    assert.equal(resolveHomeWindowModeFromSearch("?mode=mate-talk"), "home");
  });
});

/** 共通エントリーを共有しても Home と Settings の Window タイトルを区別する。 */
it("共通Home entryのWindow titleはmodeの役割に一致する", () => {
  assert.equal(resolveHomeWindowTitle("home"), "Home");
  assert.equal(resolveHomeWindowTitle("settings"), "Settings");
});
