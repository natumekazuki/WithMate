import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import { createDefaultAppSettings } from "../../src-shared/settings/provider-settings-state.js";
import { AppSettingsStorage } from "../../src-electron/app/app-settings-storage.js";
import type { KeyboardShortcutSettings } from "../../src-shared/settings/keyboard-shortcut-state.js";

/** 設定の正規化だけでなく、SQLite の起動処理・保存・再読込・リセットで利用者の選択をどう扱うかを確かめる。 */
describe("AppSettingsStorage", () => {
  /** 無効化した Model と未知の ID を再起動後も維持し、壊れた保存値を空の無効化設定に見せず、リセットで初めて空に戻す。 */
  it("model無効化設定を独立保存し読込失敗を空設定へ変えない", async () => {
    const tempDirectory = await mkdtemp(
      path.join(os.tmpdir(), "withmate-model-availability-"),
    );
    const dbPath = path.join(tempDirectory, "withmate.db");
    let storage: AppSettingsStorage | undefined;
    try {
      storage = new AppSettingsStorage(dbPath);
      assert.deepEqual(storage.getSettings().modelAvailability, {});
      const modelAvailability = {
        opencode: {
          disabledServiceIds: ["openai"],
          disabledModelIds: ["openai/model"],
        },
        future: { disabledServiceIds: [], disabledModelIds: ["unlisted"] },
      };
      const initial = storage.getSettings();
      storage.updateSettings({ ...initial, modelAvailability });
      storage.close();
      storage = new AppSettingsStorage(dbPath);
      assert.deepEqual(
        storage.getSettings().modelAvailability,
        modelAvailability,
      );
      assert.deepEqual(
        storage.getSettings().codingProviderSettings,
        initial.codingProviderSettings,
      );
      const database = new DatabaseSync(dbPath);
      try {
        for (const invalid of [
          "{",
          "null",
          '{"opencode":{"disabledServiceIds":[],"disabledModelIds":false}}',
          "",
        ]) {
          database
            .prepare(
              "UPDATE app_settings SET setting_value = ? WHERE setting_key = ?",
            )
            .run(invalid, "model_availability_json");
          assert.throws(() => storage!.getSettings());
        }
      } finally {
        database.close();
      }
      assert.deepEqual(storage.resetSettings().modelAvailability, {});
    } finally {
      storage?.close();
      await rm(tempDirectory, { recursive: true, force: true });
    }
  });

  /** 旧 OpenCode の鍵を起動時に実 DB から除去し、古い設定を再保存しても復活せず、他 Provider・ファイル設定・ログイン時起動は残る。 */
  it("起動と保存でOpenCode credentialだけを除去し他の設定を保持する", async () => {
    const tempDirectory = await mkdtemp(
      path.join(os.tmpdir(), "withmate-opencode-settings-"),
    );
    const dbPath = path.join(tempDirectory, "withmate.db");
    let storage: AppSettingsStorage | undefined;
    try {
      storage = new AppSettingsStorage(dbPath);
      const snapshot = storage.getSettings();
      snapshot.launchAtLoginEnabled = true;
      snapshot.codingProviderSettings.codex.apiKey = "codex-fixture";
      snapshot.codingProviderSettings.copilot = {
        enabled: true,
        orchestrationAllowed: true,
        apiKey: "copilot-fixture",
        skillRootPath: "C:/copilot",
        skillRelativePath: "skills",
        instructionRelativePath: "instructions.md",
      };
      snapshot.codingProviderSettings.opencode = {
        enabled: true,
        orchestrationAllowed: false,
        apiKey: "retired-fixture",
        skillRootPath: "C:/opencode",
        skillRelativePath: "skills",
        instructionRelativePath: "AGENTS.md",
      };
      storage.updateSettings({
        ...snapshot,
        codingProviderSettings: {
          ...snapshot.codingProviderSettings,
          opencode: { ...snapshot.codingProviderSettings.opencode, apiKey: "" },
        },
      });
      storage.close();
      storage = undefined;
      const database = new DatabaseSync(dbPath);
      try {
        database
          .prepare(
            "UPDATE app_settings SET setting_value = ? WHERE setting_key = ?",
          )
          .run(
            JSON.stringify(snapshot.codingProviderSettings),
            "coding_provider_settings_json",
          );
      } finally {
        database.close();
      }

      for (let attempt = 0; attempt < 2; attempt += 1) {
        storage = new AppSettingsStorage(dbPath);
        const rawDatabase = new DatabaseSync(dbPath);
        try {
          const row = rawDatabase
            .prepare(
              "SELECT setting_value FROM app_settings WHERE setting_key = ?",
            )
            .get("coding_provider_settings_json") as { setting_value: string };
          const raw = JSON.parse(row.setting_value);
          assert.equal(Object.hasOwn(raw.opencode, "apiKey"), false);
          assert.deepEqual(raw, {
            ...snapshot.codingProviderSettings,
            opencode: {
              enabled: true,
              orchestrationAllowed: false,
              skillRootPath: "C:/opencode",
              skillRelativePath: "skills",
              instructionRelativePath: "AGENTS.md",
            },
          });
        } finally {
          rawDatabase.close();
        }
        const current = storage.getSettings();
        assert.equal(current.launchAtLoginEnabled, true);
        assert.equal(current.codingProviderSettings.opencode.apiKey, "");
        const saved = storage.updateSettings(snapshot);
        assert.deepEqual(saved.codingProviderSettings, {
          ...current.codingProviderSettings,
          opencode: { ...current.codingProviderSettings.opencode, apiKey: "" },
        });
        const rawDatabaseAfterSave = new DatabaseSync(dbPath);
        try {
          const row = rawDatabaseAfterSave
            .prepare(
              "SELECT setting_value FROM app_settings WHERE setting_key = ?",
            )
            .get("coding_provider_settings_json") as { setting_value: string };
          assert.equal(JSON.parse(row.setting_value).opencode.apiKey, "");
        } finally {
          rawDatabaseAfterSave.close();
        }
        storage.close();
        storage = undefined;
      }
    } finally {
      storage?.close();
      await rm(tempDirectory, { recursive: true, force: true });
    }
  });

  /** 承認通知の明示的な無効化を turn 通知と独立して保存し、リセットして再度開いた後は既定の有効に戻る。 */
  it("承認通知設定を独立して永続化し既定有効へ戻せる", async () => {
    const tempDirectory = await mkdtemp(
      path.join(os.tmpdir(), "withmate-app-settings-"),
    );
    const dbPath = path.join(tempDirectory, "withmate.db");
    let storage: AppSettingsStorage | undefined;
    try {
      storage = new AppSettingsStorage(dbPath);
      assert.equal(
        storage.getSettings().sessionApprovalNotificationEnabled,
        true,
      );
      const saved = storage.updateSettings({
        ...storage.getSettings(),
        sessionApprovalNotificationEnabled: false,
        sessionTurnNotificationEnabled: true,
      });
      assert.equal(saved.sessionApprovalNotificationEnabled, false);
      storage.close();
      storage = new AppSettingsStorage(dbPath);
      assert.equal(
        storage.getSettings().sessionApprovalNotificationEnabled,
        false,
      );
      assert.equal(storage.getSettings().sessionTurnNotificationEnabled, true);
      assert.equal(
        storage.resetSettings().sessionApprovalNotificationEnabled,
        true,
      );
      storage.close();
      storage = undefined;

      for (const invalid of ["invalid", null]) {
        const database = new DatabaseSync(dbPath);
        try {
          if (invalid === null) {
            database
              .prepare("DELETE FROM app_settings WHERE setting_key = ?")
              .run("session_approval_notification_enabled");
          } else {
            database
              .prepare(
                "UPDATE app_settings SET setting_value = ? WHERE setting_key = ?",
              )
              .run(invalid, "session_approval_notification_enabled");
          }
        } finally {
          database.close();
        }
        storage = new AppSettingsStorage(dbPath);
        assert.equal(
          storage.getSettings().sessionApprovalNotificationEnabled,
          true,
        );
        storage.close();
        storage = undefined;
      }
    } finally {
      storage?.close();
      await rm(tempDirectory, { recursive: true, force: true });
    }
  });

  /** ズーム刻みがなければ 5 として読み、両端の有効値はショートカットなど別の設定を変えずに再度開いても保持する。 */
  it("preview wheel zoom stepは欠落時5を補い、境界値を再open後も保持する", async () => {
    const tempDirectory = await mkdtemp(
      path.join(os.tmpdir(), "withmate-app-settings-"),
    );
    const dbPath = path.join(tempDirectory, "withmate.db");
    let storage: AppSettingsStorage | undefined;
    try {
      storage = new AppSettingsStorage(dbPath);
      assert.equal(storage.getSettings().previewWheelZoomStep, 5);
      const keyboardShortcuts = storage.getSettings().keyboardShortcuts;
      storage.updateSettings({
        ...storage.getSettings(),
        launchAtLoginEnabled: true,
      });
      storage.close();
      storage = undefined;

      const database = new DatabaseSync(dbPath);
      try {
        database
          .prepare("DELETE FROM app_settings WHERE setting_key = ?")
          .run("preview_wheel_zoom_step");
      } finally {
        database.close();
      }
      storage = new AppSettingsStorage(dbPath);
      assert.equal(storage.getSettings().previewWheelZoomStep, 5);
      for (const value of [1, 100]) {
        assert.equal(
          storage.updateSettings({
            ...storage.getSettings(),
            previewWheelZoomStep: value,
          }).previewWheelZoomStep,
          value,
        );
        storage.close();
        storage = undefined;
        storage = new AppSettingsStorage(dbPath);
        assert.equal(storage.getSettings().previewWheelZoomStep, value);
        assert.equal(storage.getSettings().launchAtLoginEnabled, true);
        assert.deepEqual(
          storage.getSettings().keyboardShortcuts,
          keyboardShortcuts,
        );
      }
    } finally {
      storage?.close();
      await rm(tempDirectory, { recursive: true, force: true });
    }
  });

  /** 範囲外などの値を保存時に拒み、既存行に直接入れた不正値も正常な読み込み結果に見せない。 */
  it("preview wheel zoom stepの不正な保存値とDB値を拒否する", async () => {
    const tempDirectory = await mkdtemp(
      path.join(os.tmpdir(), "withmate-app-settings-"),
    );
    const dbPath = path.join(tempDirectory, "withmate.db");
    let storage: AppSettingsStorage | undefined;
    try {
      storage = new AppSettingsStorage(dbPath);
      for (const value of [0, 101, 1.5, NaN, Infinity]) {
        assert.throws(
          () =>
            storage!.updateSettings({
              ...storage!.getSettings(),
              launchAtLoginEnabled: true,
              previewWheelZoomStep: value,
            }),
          /Preview wheel zoom step must be an integer between 1 and 100/,
        );
        assert.equal(storage.getSettings().previewWheelZoomStep, 5);
        assert.equal(storage.getSettings().launchAtLoginEnabled, false);
      }
      storage.close();
      storage = undefined;
      for (const value of [
        "",
        "invalid",
        "0",
        "101",
        "1.5",
        "NaN",
        "Infinity",
      ]) {
        const database = new DatabaseSync(dbPath);
        try {
          database
            .prepare(
              "UPDATE app_settings SET setting_value = ? WHERE setting_key = ?",
            )
            .run(value, "preview_wheel_zoom_step");
        } finally {
          database.close();
        }
        storage = new AppSettingsStorage(dbPath);
        assert.throws(
          () => storage!.getSettings(),
          /Preview wheel zoom step must be an integer between 1 and 100/,
        );
        storage.close();
        storage = undefined;
      }
    } finally {
      storage?.close();
      await rm(tempDirectory, { recursive: true, force: true });
    }
  });

  /** 新規 DB では提案上限が 5 になり、明示した 0 は維持される一方、欠落または破損した保存値は null になる。 */
  it("glossary proactive create limitは初期値5を保存し、0を維持し、欠落・不正値をfallbackしない", async () => {
    const tempDirectory = await mkdtemp(
      path.join(os.tmpdir(), "withmate-app-settings-"),
    );
    const dbPath = path.join(tempDirectory, "withmate.db");

    try {
      const initialStorage = new AppSettingsStorage(dbPath);
      assert.equal(
        initialStorage.getSettings().glossaryProactiveCreateLimit,
        5,
      );
      initialStorage.updateSettings({
        ...initialStorage.getSettings(),
        glossaryProactiveCreateLimit: 0,
      });
      assert.equal(
        initialStorage.getSettings().glossaryProactiveCreateLimit,
        0,
      );
      initialStorage.close();

      const invalidDatabase = new DatabaseSync(dbPath);
      invalidDatabase
        .prepare(
          "UPDATE app_settings SET setting_value = ? WHERE setting_key = ?",
        )
        .run("invalid", "glossary_proactive_create_limit");
      invalidDatabase.close();
      const invalidStorage = new AppSettingsStorage(dbPath);
      assert.equal(
        invalidStorage.getSettings().glossaryProactiveCreateLimit,
        null,
      );
      invalidStorage.close();

      const missingDatabase = new DatabaseSync(dbPath);
      missingDatabase
        .prepare("DELETE FROM app_settings WHERE setting_key = ?")
        .run("glossary_proactive_create_limit");
      missingDatabase.close();
      const missingStorage = new AppSettingsStorage(dbPath);
      assert.equal(
        missingStorage.getSettings().glossaryProactiveCreateLimit,
        null,
      );
      missingStorage.close();
    } finally {
      await rm(tempDirectory, { recursive: true, force: true });
    }
  });

  /** 廃止された microcopy の行を次回起動時に消し、既存のログイン時起動設定は保存されたままにする。 */
  it("起動時に廃止microcopy設定だけを削除する", async () => {
    const tempDirectory = await mkdtemp(
      path.join(os.tmpdir(), "withmate-app-settings-"),
    );
    const dbPath = path.join(tempDirectory, "withmate.db");

    try {
      const initialStorage = new AppSettingsStorage(dbPath);
      initialStorage.close();

      const legacyDatabase = new DatabaseSync(dbPath);
      const insert = legacyDatabase.prepare(`
        INSERT INTO app_settings (setting_key, setting_value, updated_at)
        VALUES (?, ?, ?)
      `);
      insert.run(
        "user_microcopy_catalog_json",
        JSON.stringify({ legacy: true }),
        new Date().toISOString(),
      );
      insert.run(
        "user_microcopy_catalog_english_migrated",
        "true",
        new Date().toISOString(),
      );
      legacyDatabase
        .prepare(
          "UPDATE app_settings SET setting_value = ? WHERE setting_key = ?",
        )
        .run("true", "launch_at_login_enabled");
      legacyDatabase.close();

      const reopenedStorage = new AppSettingsStorage(dbPath);
      assert.equal(reopenedStorage.getSettings().launchAtLoginEnabled, true);
      reopenedStorage.close();

      const inspectedDatabase = new DatabaseSync(dbPath);
      const obsoleteRows = inspectedDatabase
        .prepare(
          "SELECT setting_key FROM app_settings WHERE setting_key LIKE 'user_microcopy_catalog_%'",
        )
        .all() as Array<{ setting_key: string }>;
      inspectedDatabase.close();
      assert.deepEqual(obsoleteRows, []);
    } finally {
      await rm(tempDirectory, { recursive: true, force: true });
    }
  });

  /** 旧右ペインの可視状態から初回だけ context を復元し、後から保存した files を旧値で上書きしない。 */
  it("legacy right pane visibility を canonical side pane へ一度だけ移行する", async () => {
    const tempDirectory = await mkdtemp(
      path.join(os.tmpdir(), "withmate-app-settings-"),
    );
    const dbPath = path.join(tempDirectory, "withmate.db");

    try {
      const initialStorage = new AppSettingsStorage(dbPath);
      initialStorage.close();

      const legacyDatabase = new DatabaseSync(dbPath);
      legacyDatabase
        .prepare("DELETE FROM app_settings WHERE setting_key = ?")
        .run("session_side_pane");
      legacyDatabase
        .prepare(
          `
          INSERT INTO app_settings (setting_key, setting_value, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value
        `,
        )
        .run("session_right_pane_visible", "true", new Date().toISOString());
      legacyDatabase.close();

      const migratedStorage = new AppSettingsStorage(dbPath);
      assert.equal(
        migratedStorage.getSettings().chatLayoutPreference.sidePane,
        "context",
      );
      migratedStorage.updateChatLayoutPreference({
        target: "sidePane",
        value: "files",
      });
      migratedStorage.close();

      const staleLegacyDatabase = new DatabaseSync(dbPath);
      staleLegacyDatabase
        .prepare(
          "UPDATE app_settings SET setting_value = ? WHERE setting_key = ?",
        )
        .run("false", "session_right_pane_visible");
      staleLegacyDatabase.close();

      const reopenedStorage = new AppSettingsStorage(dbPath);
      assert.equal(
        reopenedStorage.getSettings().chatLayoutPreference.sidePane,
        "files",
      );
      reopenedStorage.close();
    } finally {
      await rm(tempDirectory, { recursive: true, force: true });
    }
  });

  /** 既存 DB の turn 通知行が欠落または不正でも、読み直した設定では通知を有効にする。 */
  it("Session turn notification setting の欠損値と不正値は既定の有効へ戻す", async () => {
    const tempDirectory = await mkdtemp(
      path.join(os.tmpdir(), "withmate-app-settings-"),
    );
    const dbPath = path.join(tempDirectory, "withmate.db");

    try {
      const storage = new AppSettingsStorage(dbPath);
      storage.close();

      const invalidDatabase = new DatabaseSync(dbPath);
      invalidDatabase
        .prepare(
          `
          UPDATE app_settings
          SET setting_value = ?
          WHERE setting_key = ?
        `,
        )
        .run("invalid", "session_turn_notification_enabled");
      invalidDatabase.close();

      const invalidValueStorage = new AppSettingsStorage(dbPath);
      assert.equal(
        invalidValueStorage.getSettings().sessionTurnNotificationEnabled,
        true,
      );
      invalidValueStorage.close();

      const missingDatabase = new DatabaseSync(dbPath);
      missingDatabase
        .prepare("DELETE FROM app_settings WHERE setting_key = ?")
        .run("session_turn_notification_enabled");
      missingDatabase.close();

      const missingValueStorage = new AppSettingsStorage(dbPath);
      assert.equal(
        missingValueStorage.getSettings().sessionTurnNotificationEnabled,
        true,
      );
      missingValueStorage.close();
    } finally {
      await rm(tempDirectory, { recursive: true, force: true });
    }
  });

  /** 既存 DB の応答プレビュー行がないか不正なとき、通知本文を表示する設定には復元しない。 */
  it("Session turn notification response preview setting の欠損値と不正値は既定の無効へ戻す", async () => {
    const tempDirectory = await mkdtemp(
      path.join(os.tmpdir(), "withmate-app-settings-"),
    );
    const dbPath = path.join(tempDirectory, "withmate.db");

    try {
      const storage = new AppSettingsStorage(dbPath);
      storage.close();

      const invalidDatabase = new DatabaseSync(dbPath);
      invalidDatabase
        .prepare(
          `
          UPDATE app_settings
          SET setting_value = ?
          WHERE setting_key = ?
        `,
        )
        .run("invalid", "session_turn_notification_response_preview_enabled");
      invalidDatabase.close();

      const invalidValueStorage = new AppSettingsStorage(dbPath);
      assert.equal(
        invalidValueStorage.getSettings()
          .sessionTurnNotificationResponsePreviewEnabled,
        false,
      );
      invalidValueStorage.close();

      const missingDatabase = new DatabaseSync(dbPath);
      missingDatabase
        .prepare("DELETE FROM app_settings WHERE setting_key = ?")
        .run("session_turn_notification_response_preview_enabled");
      missingDatabase.close();

      const missingValueStorage = new AppSettingsStorage(dbPath);
      assert.equal(
        missingValueStorage.getSettings()
          .sessionTurnNotificationResponsePreviewEnabled,
        false,
      );
      missingValueStorage.close();
    } finally {
      await rm(tempDirectory, { recursive: true, force: true });
    }
  });

  /** Character 定義と現在日付を別々に切り替えられ、閉じて開き直しても明示値を保ち、欠落や不正な DB 値は有効に戻る。 */
  it("foreground prompt context の個別設定を保存・再読込し、欠損と不正値を既定へ戻す", async () => {
    const tempDirectory = await mkdtemp(
      path.join(os.tmpdir(), "withmate-app-settings-"),
    );
    const dbPath = path.join(tempDirectory, "withmate.db");

    try {
      const storage = new AppSettingsStorage(dbPath);
      assert.equal(storage.getSettings().characterDefinitionEnabled, true);
      assert.equal(storage.getSettings().currentDateEnabled, true);
      storage.updateSettings({
        ...storage.getSettings(),
        characterDefinitionEnabled: false,
        currentDateEnabled: false,
      });
      assert.equal(storage.getSettings().characterDefinitionEnabled, false);
      assert.equal(storage.getSettings().currentDateEnabled, false);
      storage.close();

      const reopenedStorage = new AppSettingsStorage(dbPath);
      assert.equal(
        reopenedStorage.getSettings().characterDefinitionEnabled,
        false,
      );
      assert.equal(reopenedStorage.getSettings().currentDateEnabled, false);
      reopenedStorage.updateSettings({
        ...reopenedStorage.getSettings(),
        characterDefinitionEnabled: true,
        currentDateEnabled: false,
      });
      assert.equal(
        reopenedStorage.getSettings().characterDefinitionEnabled,
        true,
      );
      assert.equal(reopenedStorage.getSettings().currentDateEnabled, false);
      reopenedStorage.close();

      const promptContextFields = [
        "characterDefinitionEnabled",
        "currentDateEnabled",
      ] as const;
      for (const disabledField of promptContextFields) {
        const isolatedStorage = new AppSettingsStorage(dbPath);
        isolatedStorage.updateSettings({
          ...isolatedStorage.getSettings(),
          characterDefinitionEnabled:
            disabledField === "characterDefinitionEnabled" ? false : true,
          currentDateEnabled:
            disabledField === "currentDateEnabled" ? false : true,
        });
        isolatedStorage.close();

        const isolatedReloadedStorage = new AppSettingsStorage(dbPath);
        const isolatedSettings = isolatedReloadedStorage.getSettings();
        assert.equal(
          isolatedSettings.characterDefinitionEnabled,
          disabledField !== "characterDefinitionEnabled",
        );
        assert.equal(
          isolatedSettings.currentDateEnabled,
          disabledField !== "currentDateEnabled",
        );
        isolatedReloadedStorage.close();
      }

      const invalidDatabase = new DatabaseSync(dbPath);
      invalidDatabase
        .prepare(
          "UPDATE app_settings SET setting_value = ? WHERE setting_key IN (?, ?, ?)",
        )
        .run(
          "invalid",
          "character_definition_enabled",
          "conversation_timing_enabled",
          "tool_call_presence_enabled",
        );
      invalidDatabase.close();

      const invalidValueStorage = new AppSettingsStorage(dbPath);
      assert.equal(
        invalidValueStorage.getSettings().characterDefinitionEnabled,
        true,
      );
      assert.equal(invalidValueStorage.getSettings().currentDateEnabled, true);
      invalidValueStorage.close();

      const missingDatabase = new DatabaseSync(dbPath);
      missingDatabase
        .prepare("DELETE FROM app_settings WHERE setting_key IN (?, ?, ?)")
        .run(
          "character_definition_enabled",
          "conversation_timing_enabled",
          "tool_call_presence_enabled",
        );
      missingDatabase.close();

      const missingValueStorage = new AppSettingsStorage(dbPath);
      assert.equal(
        missingValueStorage.getSettings().characterDefinitionEnabled,
        true,
      );
      assert.equal(missingValueStorage.getSettings().currentDateEnabled, true);
      missingValueStorage.close();
    } finally {
      await rm(tempDirectory, { recursive: true, force: true });
    }
  });

  /** 送信時の末尾移動は、保存行がない場合と不正値がある場合のどちらも既定有効で読み出せる。 */
  it("send scroll setting の欠損値と不正値は既定の有効へ戻す", async () => {
    const tempDirectory = await mkdtemp(
      path.join(os.tmpdir(), "withmate-app-settings-"),
    );
    const dbPath = path.join(tempDirectory, "withmate.db");

    try {
      const storage = new AppSettingsStorage(dbPath);
      storage.close();

      const invalidDatabase = new DatabaseSync(dbPath);
      invalidDatabase
        .prepare(
          "UPDATE app_settings SET setting_value = ? WHERE setting_key = ?",
        )
        .run("invalid", "scroll_to_latest_on_send");
      invalidDatabase.close();

      const invalidValueStorage = new AppSettingsStorage(dbPath);
      assert.equal(
        invalidValueStorage.getSettings().scrollToLatestOnSend,
        true,
      );
      invalidValueStorage.close();

      const missingDatabase = new DatabaseSync(dbPath);
      missingDatabase
        .prepare("DELETE FROM app_settings WHERE setting_key = ?")
        .run("scroll_to_latest_on_send");
      missingDatabase.close();

      const missingValueStorage = new AppSettingsStorage(dbPath);
      assert.equal(
        missingValueStorage.getSettings().scrollToLatestOnSend,
        true,
      );
      missingValueStorage.close();
    } finally {
      await rm(tempDirectory, { recursive: true, force: true });
    }
  });

  /** Codex と Copilot の接続・ファイル設定をほかのアプリ設定と一緒に更新し、DB を開き直した結果全体が保存時と一致する。 */
  it("coding provider settings を canonical key で保存して再読込できる", async () => {
    const tempDirectory = await mkdtemp(
      path.join(os.tmpdir(), "withmate-app-settings-"),
    );
    const dbPath = path.join(tempDirectory, "withmate.db");

    try {
      const storage = new AppSettingsStorage(dbPath);
      storage.updateChatLayoutPreference({
        target: "sidePane",
        value: "context",
      });
      storage.close();

      const layoutReopened = new AppSettingsStorage(dbPath);
      assert.equal(
        layoutReopened.getSettings().chatLayoutPreference.sidePane,
        "context",
      );
      const updated = layoutReopened.updateSettings({
        ...createDefaultAppSettings(),
        launchAtLoginEnabled: true,
        sessionTurnNotificationEnabled: false,
        sessionTurnNotificationResponsePreviewEnabled: true,
        autoCollapseActionDockOnSend: false,
        scrollToLatestOnSend: false,
        chatLayoutPreference: {
          header: "visible",
          actionDock: "expanded",
          sidePane: "context",
        },
        keyboardShortcuts: {
          overrides: {
            "session.message.toggle-collapse": {
              windows: { key: "x", ctrlKey: true, shiftKey: true },
            },
          },
        },
        codingProviderSettings: {
          codex: {
            enabled: false,
            apiKey: "codex-key",
            skillRootPath: "C:/skills/codex",
            skillRelativePath: ".codex/skills",
            instructionRelativePath: "AGENTS.md",
          },
          copilot: {
            enabled: true,
            orchestrationAllowed: false,
            apiKey: "copilot-key",
            skillRootPath: "C:/skills/copilot",
            skillRelativePath: "skills",
            instructionRelativePath: "copilot-instructions.md",
          },
        },
      });
      layoutReopened.close();

      const reopened = new AppSettingsStorage(dbPath);
      const loaded = reopened.getSettings();
      reopened.close();

      assert.deepEqual(loaded, updated);
      assert.equal(
        loaded.codingProviderSettings.codex.orchestrationAllowed,
        true,
      );
      assert.equal(
        loaded.codingProviderSettings.copilot.orchestrationAllowed,
        false,
      );
    } finally {
      await rm(tempDirectory, { recursive: true, force: true });
    }
  });

  /** 既存の B/N 割当を読み込みと無関係な設定変更で保ち、末尾移動の割当を追加して再度開いても両者が残る。 */
  it("既存のB/N割当と末尾移動の個別割当を保存・再openで維持する", async () => {
    const tempDirectory = await mkdtemp(
      path.join(os.tmpdir(), "withmate-shortcut-continuity-"),
    );
    const dbPath = path.join(tempDirectory, "withmate.db");
    const oldSettings: KeyboardShortcutSettings = {
      overrides: {
        "session.message.toggle-collapse": {
          windows: { key: "b", ctrlKey: true, shiftKey: true },
          linux: { key: "b", ctrlKey: true, shiftKey: true },
          macos: { key: "b", metaKey: true, shiftKey: true },
        },
        "session.conversation.toggle-target": {
          windows: { key: "n", ctrlKey: true, shiftKey: true },
          linux: { key: "n", ctrlKey: true, shiftKey: true },
          macos: { key: "n", metaKey: true, shiftKey: true },
        },
      },
    };
    let storage: AppSettingsStorage | undefined;
    try {
      storage = new AppSettingsStorage(dbPath);
      storage.close();
      const database = new DatabaseSync(dbPath);
      try {
        database
          .prepare(
            "UPDATE app_settings SET setting_value = ? WHERE setting_key = ?",
          )
          .run(JSON.stringify(oldSettings), "keyboard_shortcuts_json");
      } finally {
        database.close();
      }
      storage = new AppSettingsStorage(dbPath);
      assert.deepEqual(storage.getSettings().keyboardShortcuts, oldSettings);
      storage.updateSettings({
        ...storage.getSettings(),
        launchAtLoginEnabled: true,
      });
      storage.close();
      storage = new AppSettingsStorage(dbPath);
      assert.deepEqual(storage.getSettings().keyboardShortcuts, oldSettings);
      const assigned: KeyboardShortcutSettings = {
        overrides: {
          ...oldSettings.overrides,
          "session.main.scroll-to-bottom": {
            windows: { key: "u", ctrlKey: true, shiftKey: true },
            linux: { key: "u", ctrlKey: true, shiftKey: true },
            macos: { key: "u", metaKey: true, shiftKey: true },
          },
          "session.auxiliary.scroll-to-bottom": {
            windows: { key: "i", ctrlKey: true, shiftKey: true },
            linux: { key: "i", ctrlKey: true, shiftKey: true },
            macos: { key: "i", metaKey: true, shiftKey: true },
          },
        },
      };
      storage.updateSettings({
        ...storage.getSettings(),
        keyboardShortcuts: assigned,
      });
      storage.close();
      storage = new AppSettingsStorage(dbPath);
      assert.deepEqual(storage.getSettings().keyboardShortcuts, assigned);
    } finally {
      storage?.close();
      await rm(tempDirectory, { recursive: true, force: true });
    }
  });

  /** 保存済みの platform 別ショートカットを読み込む際、無効な override だけを取り除いて同じ DB の有効な割当を残す。 */
  it("keyboard shortcutの無効なplatform overrideだけを除外して有効値を再loadできる", async () => {
    const tempDirectory = await mkdtemp(
      path.join(os.tmpdir(), "withmate-app-settings-"),
    );
    const dbPath = path.join(tempDirectory, "withmate.db");

    try {
      const storage = new AppSettingsStorage(dbPath);
      storage.close();

      const persistedDatabase = new DatabaseSync(dbPath);
      persistedDatabase
        .prepare(
          "UPDATE app_settings SET setting_value = ? WHERE setting_key = ?",
        )
        .run(
          JSON.stringify({
            overrides: {
              "session.message.toggle-collapse": {
                windows: { key: "x" },
                linux: { key: "x", altKey: true, shiftKey: true },
                macos: { key: "x", metaKey: true, shiftKey: true },
              },
              "session.composer.submit": {
                windows: { key: "Enter", altKey: true },
                linux: { key: "Enter", ctrlKey: true, altKey: true },
                macos: { key: "Enter", altKey: true },
              },
              "session.message.find": {
                windows: { key: "g", ctrlKey: true },
              },
              "unknown.command": {
                windows: { key: "x", ctrlKey: true, shiftKey: true },
              },
            },
          }),
          "keyboard_shortcuts_json",
        );
      persistedDatabase.close();

      const reopened = new AppSettingsStorage(dbPath);
      const loaded = reopened.getSettings();
      reopened.close();

      assert.deepEqual(loaded.keyboardShortcuts.overrides, {
        "session.message.toggle-collapse": {
          linux: { key: "x", altKey: true, shiftKey: true },
          macos: { key: "x", metaKey: true, shiftKey: true },
        },
        "session.composer.submit": {
          windows: { key: "Enter", altKey: true },
          macos: { key: "Enter", altKey: true },
        },
      });
    } finally {
      await rm(tempDirectory, { recursive: true, force: true });
    }
  });

  /** 専用 API でチャット配置の一項目だけを書き換え、残りの配置とログイン時起動を直後と再読込後の両方で保持する。 */
  it("chat layout の対象1項目だけを更新し、他の app settings と再読込結果を維持する", async () => {
    const tempDirectory = await mkdtemp(
      path.join(os.tmpdir(), "withmate-app-settings-"),
    );
    const dbPath = path.join(tempDirectory, "withmate.db");

    try {
      const storage = new AppSettingsStorage(dbPath);
      assert.deepEqual(storage.getSettings().chatLayoutPreference, {
        header: "hidden",
        actionDock: "compact",
        sidePane: "none",
      });

      storage.updateSettings({
        ...createDefaultAppSettings(),
        launchAtLoginEnabled: true,
      });
      storage.updateChatLayoutPreference({
        target: "header",
        value: "visible",
      });
      storage.updateChatLayoutPreference({
        target: "actionDock",
        value: "expanded",
      });
      storage.updateChatLayoutPreference({
        target: "sidePane",
        value: "files",
      });
      assert.equal(storage.getSettings().launchAtLoginEnabled, true);
      storage.close();

      const reopened = new AppSettingsStorage(dbPath);
      const loaded = reopened.getSettings();
      reopened.close();

      assert.deepEqual(loaded.chatLayoutPreference, {
        header: "visible",
        actionDock: "expanded",
        sidePane: "files",
      });
      assert.equal(loaded.launchAtLoginEnabled, true);
    } finally {
      await rm(tempDirectory, { recursive: true, force: true });
    }
  });

  /** チャット配置の専用更新を実行した DB の行を直接読み、対象ストレージキーだけに変更が加わることを確かめる。 */
  it("chat layout 専用更新は指定された storage key だけを UPSERT する", async () => {
    const tempDirectory = await mkdtemp(
      path.join(os.tmpdir(), "withmate-app-settings-"),
    );
    const dbPath = path.join(tempDirectory, "withmate.db");
    const storage = new AppSettingsStorage(dbPath);
    const directDatabase = new DatabaseSync(dbPath);

    try {
      directDatabase
        .prepare(
          "UPDATE app_settings SET setting_value = ? WHERE setting_key = ?",
        )
        .run("sentinel-action-dock", "session_action_dock_presentation");
      directDatabase
        .prepare(
          "UPDATE app_settings SET setting_value = ? WHERE setting_key = ?",
        )
        .run("sentinel-side-pane", "session_side_pane");

      storage.updateChatLayoutPreference({
        target: "header",
        value: "visible",
      });
      const rows = directDatabase
        .prepare(
          `
          SELECT setting_key, setting_value
          FROM app_settings
          WHERE setting_key IN (?, ?, ?)
          ORDER BY setting_key
        `,
        )
        .all(
          "session_header_visibility",
          "session_action_dock_presentation",
          "session_side_pane",
        ) as Array<{
        setting_key: string;
        setting_value: string;
      }>;

      assert.deepEqual(
        rows.map((row) => ({ ...row })),
        [
          {
            setting_key: "session_action_dock_presentation",
            setting_value: "sentinel-action-dock",
          },
          {
            setting_key: "session_header_visibility",
            setting_value: "visible",
          },
          {
            setting_key: "session_side_pane",
            setting_value: "sentinel-side-pane",
          },
        ],
      );
    } finally {
      directDatabase.close();
      storage.close();
      await rm(tempDirectory, { recursive: true, force: true });
    }
  });

  /** 配置変更前に取得した全体設定でログイン時起動を更新しても、既に保存したチャット配置は直後も再読込後も戻らない。 */
  it("通常の settings 更新は先に保存された chat layout を stale snapshot で巻き戻さない", async () => {
    const tempDirectory = await mkdtemp(
      path.join(os.tmpdir(), "withmate-app-settings-"),
    );
    const dbPath = path.join(tempDirectory, "withmate.db");

    try {
      const storage = new AppSettingsStorage(dbPath);
      const staleSettings = storage.getSettings();

      storage.updateChatLayoutPreference({
        target: "header",
        value: "visible",
      });
      storage.updateChatLayoutPreference({
        target: "actionDock",
        value: "expanded",
      });
      storage.updateChatLayoutPreference({
        target: "sidePane",
        value: "context",
      });
      const updated = storage.updateSettings({
        ...staleSettings,
        launchAtLoginEnabled: true,
      });
      storage.close();

      const reopened = new AppSettingsStorage(dbPath);
      const loaded = reopened.getSettings();
      reopened.close();

      assert.equal(updated.launchAtLoginEnabled, true);
      assert.deepEqual(updated.chatLayoutPreference, {
        header: "visible",
        actionDock: "expanded",
        sidePane: "context",
      });
      assert.deepEqual(
        loaded.chatLayoutPreference,
        updated.chatLayoutPreference,
      );
    } finally {
      await rm(tempDirectory, { recursive: true, force: true });
    }
  });

  /** 変更した設定一式をリセットすると現行既定値と一致し、再度開いても以前の値は復活しない。 */
  it("resetSettings で app settings を canonical default へ戻し、再読込後も維持される", async () => {
    const tempDirectory = await mkdtemp(
      path.join(os.tmpdir(), "withmate-app-settings-"),
    );
    const dbPath = path.join(tempDirectory, "withmate.db");

    try {
      const storage = new AppSettingsStorage(dbPath);
      storage.updateSettings({
        ...createDefaultAppSettings(),
        launchAtLoginEnabled: true,
        sessionTurnNotificationEnabled: false,
        sessionTurnNotificationResponsePreviewEnabled: true,
        autoCollapseActionDockOnSend: false,
        chatLayoutPreference: {
          header: "visible",
          actionDock: "expanded",
          sidePane: "context",
        },
        codingProviderSettings: {
          codex: {
            enabled: false,
            apiKey: "custom-key",
            skillRootPath: "C:/skills/codex",
            skillRelativePath: ".codex/skills",
            instructionRelativePath: "AGENTS.md",
          },
          copilot: {
            enabled: true,
            apiKey: "copilot-key",
            skillRootPath: "C:/skills/copilot",
            skillRelativePath: "skills",
            instructionRelativePath: "copilot-instructions.md",
          },
        },
      });
      storage.updateChatLayoutPreference({
        target: "sidePane",
        value: "files",
      });

      const reset = storage.resetSettings();
      storage.close();

      const reopened = new AppSettingsStorage(dbPath);
      const loaded = reopened.getSettings();
      reopened.close();

      assert.deepEqual(reset, createDefaultAppSettings());
      assert.deepEqual(loaded, createDefaultAppSettings());
    } finally {
      await rm(tempDirectory, { recursive: true, force: true });
    }
  });
});
