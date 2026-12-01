import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { runInNewContext } from "node:vm";
import { JSDOM } from "jsdom";
import type { WithMateWindowApi } from "../../src-shared/ipc/withmate-window-api.js";

/** Session Window 用の DOM を作り、描画に使うグローバルを閉じるときに復元する。 */
export function createSessionWindowDom(protocol: "http" | "https") {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    url: `${protocol}://withmate.test/session.html?sessionId=benchmark-main`,
    pretendToBeVisual: true,
  });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    localStorage: dom.window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
    /** 描画フレームをタイマーに予約する。 */
    requestAnimationFrame: (callback: FrameRequestCallback) =>
      setTimeout(() => callback(performance.now()), 0),
    /** 予約した描画フレームを取り消す。 */
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) =>
      clearTimeout(id),
    ResizeObserver: class {
      /** 実測値を通知せず監視登録を受け付ける。 */
      observe() {}
      /** 監視の終了を受け付ける。 */
      disconnect() {}
      /** 個別の監視解除を受け付ける。 */
      unobserve() {}
    },
    IntersectionObserver: class {
      /** 交差を通知せず監視登録を受け付ける。 */
      observe() {}
      /** 監視の終了を受け付ける。 */
      disconnect() {}
      /** 個別の監視解除を受け付ける。 */
      unobserve() {}
    },
  };
  const originals = new Map(
    Object.keys(globals).map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  );
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    });
  }
  Object.defineProperty(dom.window, "matchMedia", {
    /** メディアクエリを非一致に固定する。 */
    value: () => ({
      matches: false,
      /** 条件変更を通知せず購読を受け付ける。 */
      addEventListener() {},
      /** 条件変更の購読解除を受け付ける。 */
      removeEventListener() {},
    }),
  });
  return {
    dom,
    /** React の unmount 後に DOM を閉じ、元のグローバル定義へ戻す。 */
    closeDom() {
      dom.window.close();
      for (const [key, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}

/** ベンチマーク用 preload を毎回評価し、そのケース専用の API を取得する。 */
export function loadBenchmarkWindowApi(argv: string[] = []) {
  let api!: WithMateWindowApi;
  runInNewContext(
    readFileSync(
      new URL(
        "../../scripts/benchmarks/benchmark-composer-input-preload.cjs",
        import.meta.url,
      ),
      "utf8",
    ),
    {
      /** preload の Electron 依存に、API を取得するための bridge を渡す。 */
      require: (name: string) => {
        assert.equal(name, "electron");
        return {
          contextBridge: {
            /** preload が公開した API を取得する。 */
            exposeInMainWorld(_key: string, value: WithMateWindowApi) {
              api = value;
            },
          },
        };
      },
      process: { argv },
      Buffer,
    },
  );
  return api;
}

/** Node で画面コードをロードするときだけ、CSS を空モジュールに置き換える。 */
export function registerSessionWindowCssStub() {
  return registerHooks({
    /** CSS 以外の import は通常のローダーに渡す。 */
    load(url, context, next) {
      return url.endsWith(".css")
        ? { format: "module", shortCircuit: true, source: "" }
        : next(url, context);
    },
  });
}

/** 実際の Session Window を読み込み、読み込み後に CSS フックを外す。 */
export async function loadSessionWindowApp() {
  const css = registerSessionWindowCssStub();
  try {
    const { default: App } = await import("../../src/app/SessionWindowApp.js");
    return App;
  } finally {
    css.deregister();
  }
}
