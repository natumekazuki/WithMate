import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";

import { useHomeSearchInput } from "../../src/home/use-home-search-input.js";

/** 検索入力のフックを描画し、入力表示と適用時刻を模擬時計で個別に観測する。 */
async function mount(t: TestContext) {
  const dom = new JSDOM("<div id='root'></div>");
  const properties = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const originals = Object.keys(properties).map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  );
  for (const [key, value] of Object.entries(properties))
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const root = createRoot(dom.window.document.getElementById("root")!);
  let state!: ReturnType<typeof useHomeSearchInput>;
  let mounted = true;
  /** フックの現在の値をテストに公開し、入力欄にも表示する。 */
  function Harness() {
    state = useHomeSearchInput();
    return <input readOnly value={state.inputText} />;
  }
  /** 後処理からも安全に呼べるよう、一度だけ React ルートを破棄する。 */
  const unmount = async () => {
    if (!mounted) return;
    await act(async () => root.unmount());
    mounted = false;
  };
  /** ルート、時計、JSDOM および元のグローバル定義を復元する。 */
  t.after(async () => {
    await unmount();
    t.mock.timers.reset();
    dom.window.close();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  await act(async () => root.render(<Harness />));
  return {
    /** 直近のレンダーでフックが返した状態と操作を読む。 */
    get state() {
      return state;
    },
    /** DOM の入力欄に投影された値を読む。 */
    get inputValue() {
      return dom.window.document.querySelector("input")!.value;
    },
    /** 入力変更をフックに届け、React の描画が終わるまで待つ。 */
    change: async (value: string) => {
      await act(async () => state.onChangeInputText(value));
    },
    /** 模擬時計を進め、その間に発生した React の更新を反映する。 */
    tick: async (ms: number) => {
      await act(async () => t.mock.timers.tick(ms));
    },
    unmount,
  };
}

/** 表示は即時に変え、適用する共通検索語は最後の変更から 300 ms 後に置き換える。 */
test("Home検索は最後の入力から300ms待って共通検索語を置換する", async (t) => {
  const fixture = await mount(t);
  await fixture.change("old");
  assert.equal(fixture.inputValue, "old");
  assert.equal(fixture.state.searchText, "");
  await fixture.tick(300);
  assert.equal(fixture.state.searchText, "old");
  await fixture.change("n");
  await fixture.tick(200);
  await fixture.change("new");
  assert.equal(fixture.inputValue, "new");
  await fixture.tick(299);
  assert.equal(fixture.state.searchText, "old");
  await fixture.tick(1);
  assert.equal(fixture.state.searchText, "new");
});

/** 変換中は未確定の値を適用せず、確定後に同じ入力イベントが来ても待機期間を延ばさない。 */
test("IME変換の確定値だけを適用し、後続の同値changeで待ち直さない", async (t) => {
  const fixture = await mount(t);
  await fixture.change("old");
  await fixture.tick(300);
  await fixture.change("pending");
  await fixture.tick(200);
  await act(async () => fixture.state.onCompositionStart());
  await fixture.change("に");
  await fixture.tick(500);
  assert.equal(fixture.state.inputText, "に");
  assert.equal(fixture.state.searchText, "old");
  await fixture.change("");
  await fixture.tick(500);
  assert.equal(fixture.state.searchText, "old");
  await act(async () => fixture.state.onCompositionEnd("日本"));
  assert.equal(fixture.inputValue, "日本");
  await fixture.tick(100);
  await fixture.change("日本");
  await fixture.tick(199);
  assert.equal(fixture.state.searchText, "old");
  await fixture.tick(1);
  assert.equal(fixture.state.searchText, "日本");
});

/** 検索を空にしたら即座に解除し、直前の保留語が後で復活しないようにする。 */
test("空入力は即座に適用し、保留中の検索を取消す", async (t) => {
  const fixture = await mount(t);
  await fixture.change("old");
  await fixture.tick(300);
  await fixture.change("pending");
  await fixture.tick(200);
  await fixture.change("");
  assert.equal(fixture.inputValue, "");
  assert.equal(fixture.state.searchText, "");
  await fixture.tick(500);
  assert.equal(fixture.state.searchText, "");
});

/** 破棄時に保留タイマーを取り除き、React に無視されるだけでなくコールバック自体を実行しない。 */
test("unmountで保留中の検索timerを取消す", async (t) => {
  const fixture = await mount(t);
  let callbacks = 0;
  const setTimeoutBeforeSpy = globalThis.setTimeout;
  t.mock.method(
    globalThis,
    "setTimeout",
    (callback: () => void, delay: number) =>
      setTimeoutBeforeSpy(() => {
        callbacks += 1;
        callback();
      }, delay),
  );
  await fixture.change("pending");
  await fixture.unmount();
  await fixture.tick(500);
  assert.equal(callbacks, 0);
});
