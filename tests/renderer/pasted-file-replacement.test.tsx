import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { JSDOM } from "jsdom";
import { usePastedFileReplacement } from "../../src/chat/use-pasted-file-replacement.js";

/**
 * 明示的な置換確認でも、所有者の切替で旧要求を取り消し、アンマウント時に未応答の Promise を cancel で解決する。
 * 衝突判定の間に添付先が変わると、元の添付先では確認に答えられなくなる。
 */
test(
  "paste replacement cancels stale owners and settles on unmount",
  { timeout: 3000 },
  async () => {
    const dom = new JSDOM("<!doctype html><div id='root'></div>");
    const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
    const previousDocument = Object.getOwnPropertyDescriptor(
      globalThis,
      "document",
    );
    const previousAct = Object.getOwnPropertyDescriptor(
      globalThis,
      "IS_REACT_ACT_ENVIRONMENT",
    );
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: dom.window,
    });
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: dom.window.document,
    });
    Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
      configurable: true,
      value: true,
    });
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.window.document.getElementById("root")!);
    let controller: ReturnType<typeof usePastedFileReplacement> | undefined;
    /** 実際のフックを指定の所有者で動かし、表示を作らず確認要求をテスト側から発行できるようにする。 */
    function Harness({ owner }: { owner: string }) {
      controller = usePastedFileReplacement(owner, true);
      return null;
    }
    const conflict = {
      status: "conflict" as const,
      fileName: "note.txt",
      existingHash: "existing",
    };
    try {
      await act(async () => root.render(<Harness owner="main" />));
      const main = controller!.confirmReplacement;
      await act(async () => root.render(<Harness owner="auxiliary" />));
      assert.equal(await main(conflict), "cancel");
      const auxiliary = controller!.confirmReplacement;
      let waiting: ReturnType<typeof auxiliary>;
      await act(async () => {
        waiting = auxiliary(conflict);
      });
      await act(async () => root.unmount());
      assert.equal(await waiting!, "cancel");
      assert.equal(await auxiliary(conflict), "cancel");
    } finally {
      await act(async () => root.unmount());
      if (previous) Object.defineProperty(globalThis, "window", previous);
      else Reflect.deleteProperty(globalThis, "window");
      if (previousDocument)
        Object.defineProperty(globalThis, "document", previousDocument);
      else Reflect.deleteProperty(globalThis, "document");
      if (previousAct)
        Object.defineProperty(
          globalThis,
          "IS_REACT_ACT_ENVIRONMENT",
          previousAct,
        );
      else Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
      dom.window.close();
    }
  },
);
