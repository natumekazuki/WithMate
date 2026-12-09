import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import type { WithMateWindowApi } from "../../src-shared/ipc/withmate-window-api.js";
import type { ModelCatalogSnapshot } from "../../src-shared/settings/model-catalog.js";
import {
  createSessionWindowDom,
  loadBenchmarkWindowApi,
  loadSessionWindowApp,
} from "../support/session-window-fixture.js";

// @test-value v2
// kind = "contract"
// claim = "SessionのModel再openは同workspaceの取得中状態を反映し、候補・現在選択・draftを保持し、先着通知やworkspace切替を遅い応答や失敗で巻き戻さない"
// oracle = { type = "contract", ref = "docs/design/desktop-ui.md: Modelはcacheを先に表示し、古い一覧はbackground更新する; src-electron/settings/provider-model-discovery-service.ts" }
// fault = "同workspaceのloading応答を捨てる、更新で開いている候補やdraftを置換する、または旧requestのloading/errorで現在の状態を上書きする"
// observable = "実AppのModel busy/status・選択label、開いている候補列、composer draft、getModelCatalogの対象workspace"
// observation_boundary = "component-behavior"
// scope = "SessionWindowAppのModel open要求とcatalog購読の結線・workspace寿命"
// lifecycle = "permanent"
// impact = "再取得中も失敗に見える表示、古いrequestによる別workspace状態の混入、編集中の入力消失を防ぐ"
// distinction = "ModelPicker単体と購読単体では両経路を結ぶ実Appの応答競合を確認できない。既存preload fixtureと少数deferredを使い実provider接続や壁時計判定を不要にする"
// @end-test-value
/** Model を開き直した際の取得中表示と候補・草稿の保持を確認し、先着した通知や別 workspace の状態を遅い応答で巻き戻さないことを確かめる。 */
test(
  "Session Modelは再取得状態を受理し通知とworkspaceの新しい状態を保持する",
  { timeout: 30_000 },
  async () => {
    const { dom, closeDom } = createSessionWindowDom("http");
    Object.defineProperty(dom.window.HTMLElement.prototype, "scrollIntoView", {
      /** JSDOM で未実装のスクロール要求を受け付ける。候補の表示位置はこのテストで扱わない。 */ value() {},
    });
    dom.window.HTMLElement.prototype.scrollTo = function (
      options?: ScrollToOptions | number,
      y?: number,
    ) {
      this.scrollTop =
        typeof options === "number"
          ? (y ?? this.scrollTop)
          : (options?.top ?? this.scrollTop);
    };
    const api = loadBenchmarkWindowApi();
    let workspacePath = "C:/workspace/a";
    const getSession = api.getSession;
    const getSummary = api.getSessionSummary;
    api.getSession = async (id) => {
      const value = await getSession(id);
      return value ? { ...value, workspacePath } : null;
    };
    api.getSessionSummary = async (id) => {
      const value = await getSummary(id);
      return value ? { ...value, workspacePath } : null;
    };
    api.listSessionFileRoots = async () => [];
    const invalidations = new Set<
      Parameters<WithMateWindowApi["subscribeSessionInvalidation"]>[0]
    >();
    api.subscribeSessionInvalidation = (listener) => {
      invalidations.add(listener);
      return () => {
        invalidations.delete(listener);
      };
    };
    const catalogs = new Set<
      Parameters<WithMateWindowApi["subscribeModelCatalog"]>[0]
    >();
    api.subscribeModelCatalog = (listener) => {
      catalogs.add(listener);
      return () => {
        catalogs.delete(listener);
      };
    };
    /** 候補の ID を維持したまま表示名と取得状態を変え、通知・遅延応答のどちらが採用されたか見分ける。 */
    const catalog = (
      workspace: string,
      status: "error" | "loading" | "ready",
      updated = false,
    ): ModelCatalogSnapshot => ({
      workspacePath: workspace,
      providers: [
        {
          id: "codex",
          label: "Codex",
          defaultModelId: "gpt-5.4-mini",
          defaultReasoningEffort: "medium",
          models: [
            {
              id: "gpt-5.4-mini",
              label: updated ? "Updated Model" : "Current Model",
              reasoningEfforts: ["medium"],
            },
            { id: "second", label: "Second Model", reasoningEfforts: [] },
          ],
        },
      ],
      discovery: {
        codex: {
          status,
          fetchedAt: "2026-10-28T00:00:00Z",
          ...(status === "error" ? { error: "model discovery failed" } : {}),
        },
      },
    });
    const requests: Array<{
      workspace: string;
      resolve: (snapshot: ModelCatalogSnapshot) => void;
      reject: (error: Error) => void;
    }> = [];
    api.getModelCatalog = async (request) => {
      if (!request?.providerId)
        return catalog(
          request?.workspacePath ?? workspacePath,
          requests.length ? "ready" : "error",
        );
      return new Promise((resolve, reject) =>
        requests.push({ workspace: request.workspacePath!, resolve, reject }),
      );
    };
    Object.defineProperty(dom.window, "withmate", { value: api });
    const { createRoot } = await import("react-dom/client");
    const App = await loadSessionWindowApp();
    const root = createRoot(dom.window.document.getElementById("root")!);
    /** アクセシブル名で操作対象を特定し、見つからないときはその操作を失敗させる。 */
    const button = (label: string) => {
      const element = dom.window.document.querySelector<HTMLButtonElement>(
        `button[aria-label='${label}']`,
      );
      assert.ok(element, `${label} should be available`);
      return element;
    };
    /** Model をクリックし、既存候補の表示と取得要求の発行が反映されるまで待つ。 */
    const open = async () => {
      await act(async () => {
        button("Model").click();
      });
    };
    /** 選択画面を閉じてから開き直せるよう、閉じる操作の反映を待つ。 */
    const close = async () => {
      await act(async () => {
        button("Close Model Picker").click();
      });
    };
    /** 取得中かどうかを Model 選択欄のアクセシビリティ属性から読み取る。 */
    const busy = () =>
      dom.window.document
        .querySelector(".composer-setting-model")
        ?.getAttribute("aria-busy");
    /** 選択画面で実際に表示されている候補名を順番どおりに取得する。 */
    const options = () =>
      [...dom.window.document.querySelectorAll(".composer-model-option")].map(
        (option) => option.textContent,
      );
    /** Model の取得や workspace の変更をまたぐ前後で比較するため、入力欄の現在値を読む。 */
    const currentDraft = () =>
      dom.window.document.querySelector<HTMLTextAreaElement>(
        'textarea[data-shortcut-scope="composer"]',
      )?.value;
    /** fixture 上の workspace を切り替え、Session の読み直しを引き起こす無効化を配信する。 */
    const switchWorkspace = async (next: string) => {
      workspacePath = next;
      await act(async () => {
        invalidations.forEach((listener) => listener({ scope: "all" }));
      });
    };
    try {
      await act(async () => {
        root.render(<App />);
      });
      assert.match(button("Model").title, /model discovery failed/);
      const textarea = dom.window.document.querySelector<HTMLTextAreaElement>(
        'textarea[data-shortcut-scope="composer"]',
      );
      assert.ok(textarea);
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          dom.window.HTMLTextAreaElement.prototype,
          "value",
        )!.set!.call(textarea, "draft to keep");
        textarea.dispatchEvent(
          new dom.window.Event("input", { bubbles: true }),
        );
      });
      await open();
      const initialOptions = options();
      assert.equal(initialOptions.length, 2);
      assert.equal(requests[0]?.workspace, workspacePath);
      await act(async () => {
        requests[0]!.resolve(catalog(workspacePath, "loading", true));
      });
      assert.equal(busy(), "true");
      assert.deepEqual(options(), initialOptions);
      assert.equal(
        button("Model").textContent?.includes("Current Model"),
        true,
      );
      assert.equal(currentDraft(), "draft to keep");
      await close();

      await open();
      await act(async () => {
        catalogs.forEach((listener) =>
          listener(catalog(workspacePath, "ready", true)),
        );
      });
      await act(async () => {
        requests[1]!.resolve(catalog(workspacePath, "loading"));
      });
      assert.equal(busy(), null);
      assert.deepEqual(options(), initialOptions);
      assert.equal(currentDraft(), "draft to keep");
      await close();
      assert.match(button("Model").title, /Updated Model/);

      await open();
      await switchWorkspace("C:/workspace/b");
      await act(async () => {
        requests[2]!.resolve(catalog("C:/workspace/a", "loading"));
      });
      assert.equal(busy(), null);
      await close();
      await open();
      assert.equal(requests[3]?.workspace, "C:/workspace/b");
      await switchWorkspace("C:/workspace/c");
      await act(async () => {
        requests[3]!.reject(new Error("stale workspace failure"));
      });
      assert.equal(busy(), null);
      assert.doesNotMatch(button("Model").title, /stale workspace failure/);
      assert.equal(currentDraft(), "draft to keep");
    } finally {
      await act(async () => {
        root.unmount();
      });
      closeDom();
    }
  },
);
