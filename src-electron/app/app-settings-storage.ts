import type { DatabaseSync } from "node:sqlite";

import {
  isChatActionDockMode,
  isChatHeaderVisibility,
  type ChatLayoutPreferenceUpdate,
} from "../../src-shared/settings/chat-layout-preference.js";
import {
  createDefaultAppSettings,
  normalizeAppSettings,
  type AppSettings,
} from "../../src-shared/settings/provider-settings-state.js";
import {
  normalizeSessionSidePane,
  type SessionSidePane,
} from "../../src-shared/settings/session-side-pane.js";
import { normalizeModelAvailability } from "../../src-shared/settings/model-availability.js";
import { CREATE_V6_APP_SETTINGS_TABLE_SQL } from "../storage/database-schema-v6.js";
import { openAppDatabase } from "../storage/sqlite-connection.js";
import {
  selectionPolicySchema,
  worktreePolicySchema,
  worktreeRepositoryRuleSchema,
  type SelectionPolicy,
  type WorktreePolicy,
  type WorktreeRepositoryRule,
} from "../../src-shared/session/session-operating-policy.js";
import { assertRuntimeTurnAdmission } from "../platform/agent-runtime/runtime-turn-admission.js";
import {
  findRepository,
  readRepository,
  registerRepository,
  type RepositorySelection,
} from "../repository/repository-storage.js";

const DEFAULT_APP_SETTINGS: AppSettings = createDefaultAppSettings();
const LAUNCH_AT_LOGIN_ENABLED_KEY = "launch_at_login_enabled";
const SESSION_TURN_NOTIFICATION_ENABLED_KEY =
  "session_turn_notification_enabled";
const SESSION_APPROVAL_NOTIFICATION_ENABLED_KEY =
  "session_approval_notification_enabled";
const SESSION_TURN_NOTIFICATION_RESPONSE_PREVIEW_ENABLED_KEY =
  "session_turn_notification_response_preview_enabled";
const CHARACTER_DEFINITION_ENABLED_KEY = "character_definition_enabled";
const CURRENT_DATE_ENABLED_KEY = "conversation_timing_enabled";
const AUTO_COLLAPSE_ACTION_DOCK_ON_SEND_KEY =
  "auto_collapse_action_dock_on_send";
const SCROLL_TO_LATEST_ON_SEND_KEY = "scroll_to_latest_on_send";
const PREVIEW_WHEEL_ZOOM_STEP_KEY = "preview_wheel_zoom_step";
const SESSION_HEADER_VISIBILITY_KEY = "session_header_visibility";
const SESSION_ACTION_DOCK_PRESENTATION_KEY = "session_action_dock_presentation";
const SESSION_SIDE_PANE_KEY = "session_side_pane";
const LEGACY_SESSION_RIGHT_PANE_VISIBLE_KEY = "session_right_pane_visible";
const KEYBOARD_SHORTCUTS_KEY = "keyboard_shortcuts_json";
const GLOSSARY_PROACTIVE_CREATE_LIMIT_KEY = "glossary_proactive_create_limit";
const GLOSSARY_PROACTIVE_CREATE_LIMIT_INITIALIZED_KEY =
  "glossary_proactive_create_limit_initialized";
const CODING_PROVIDER_SETTINGS_KEY = "coding_provider_settings_json";
const MODEL_AVAILABILITY_KEY = "model_availability_json";
const FORCE_TURN_AUTO_RUN_AND_FULL_ACCESS_KEY =
  "force_turn_auto_run_and_full_access";
const SELECTION_POLICY_KEY = "session_selection_policy_json";
/** V6 に格納する Worktree 方針行のキー。 */
export const WORKTREE_POLICY_KEY = "worktree_policy_json";
const OBSOLETE_MICROCOPY_SETTING_KEYS = [
  "user_microcopy_catalog_json",
  "user_microcopy_catalog_english_migrated",
] as const;

/** app_settings から投影する設定キーと文字列表現の値。 */
type AppSettingRow = {
  setting_key: string;
  setting_value: string;
};

/** 新しいキュー Turn を開始するトランザクション内で現在の固定設定を読む。 */
export function readForceTurnAutoRunAndFullAccess(db: DatabaseSync): boolean {
  const row = db
    .prepare("SELECT setting_value FROM app_settings WHERE setting_key = ?")
    .get(FORCE_TURN_AUTO_RUN_AND_FULL_ACCESS_KEY);
  return row?.setting_value === "true";
}

/** アプリ設定と端末共通の運用方針を SQLite に保存し、それぞれの更新境界を分ける。 */
export class AppSettingsStorage {
  private readonly db: DatabaseSync;

  /** 設定テーブルを準備し、廃止項目の整理と不足する既定値の補完を行う。 */
  constructor(dbPath: string) {
    this.db = openAppDatabase(dbPath);
    this.db.exec(CREATE_V6_APP_SETTINGS_TABLE_SQL);
    this.removeObsoleteMicrocopySettings();
    this.removeOpenCodeApiKey();
    this.ensureSessionSidePaneDefault();
    this.ensureDefaults();
  }

  /** 廃止したユーザー文言カタログと、その移行マーカーだけを削除する。 */
  private removeObsoleteMicrocopySettings(): void {
    this.db
      .prepare(
        `DELETE FROM app_settings WHERE setting_key IN (${OBSOLETE_MICROCOPY_SETTING_KEYS.map(() => "?").join(", ")})`,
      )
      .run(...OBSOLETE_MICROCOPY_SETTING_KEYS);
  }

  /** 有効なプロバイダー設定 JSON に残る OpenCode の旧 API キーだけを除去する。 */
  private removeOpenCodeApiKey(): void {
    this.db
      .prepare(
        `
      UPDATE app_settings
      SET setting_value = json_remove(setting_value, '$.opencode.apiKey'), updated_at = ?
      WHERE setting_key = ?
        AND CASE WHEN json_valid(setting_value) THEN json_type(setting_value, '$.opencode.apiKey') END IS NOT NULL
    `,
      )
      .run(new Date().toISOString(), CODING_PROVIDER_SETTINGS_KEY);
  }

  /** 新しいサイドペイン設定がなければ、旧右ペインが表示状態なら context、それ以外なら none を保存する。 */
  private ensureSessionSidePaneDefault(): void {
    const canonicalRow = this.db
      .prepare("SELECT setting_value FROM app_settings WHERE setting_key = ?")
      .get(SESSION_SIDE_PANE_KEY) as { setting_value: string } | undefined;
    if (canonicalRow) {
      return;
    }

    const legacyRow = this.db
      .prepare("SELECT setting_value FROM app_settings WHERE setting_key = ?")
      .get(LEGACY_SESSION_RIGHT_PANE_VISIBLE_KEY) as
      { setting_value: string } | undefined;
    const initialSidePane: SessionSidePane =
      legacyRow?.setting_value === "true" ? "context" : "none";
    this.db
      .prepare(
        `
        INSERT INTO app_settings (setting_key, setting_value, updated_at)
        VALUES (?, ?, ?)
      `,
      )
      .run(SESSION_SIDE_PANE_KEY, initialSidePane, new Date().toISOString());
  }

  /** 既存の値を残して不足する初期値を挿入する。用語集の上限の初期化はマーカーがないときに限る。 */
  private ensureDefaults(): void {
    const updatedAt = new Date().toISOString();
    this.db
      .prepare(
        `
        INSERT INTO app_settings (setting_key, setting_value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(setting_key) DO NOTHING
      `,
      )
      .run(
        LAUNCH_AT_LOGIN_ENABLED_KEY,
        String(DEFAULT_APP_SETTINGS.launchAtLoginEnabled),
        updatedAt,
      );
    this.db
      .prepare(
        `
        INSERT INTO app_settings (setting_key, setting_value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(setting_key) DO NOTHING
      `,
      )
      .run(
        SESSION_TURN_NOTIFICATION_ENABLED_KEY,
        String(DEFAULT_APP_SETTINGS.sessionTurnNotificationEnabled),
        updatedAt,
      );
    this.db
      .prepare(
        `
        INSERT INTO app_settings (setting_key, setting_value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(setting_key) DO NOTHING
      `,
      )
      .run(
        SESSION_APPROVAL_NOTIFICATION_ENABLED_KEY,
        String(DEFAULT_APP_SETTINGS.sessionApprovalNotificationEnabled),
        updatedAt,
      );
    this.db
      .prepare(
        `
        INSERT INTO app_settings (setting_key, setting_value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(setting_key) DO NOTHING
      `,
      )
      .run(
        SESSION_TURN_NOTIFICATION_RESPONSE_PREVIEW_ENABLED_KEY,
        String(
          DEFAULT_APP_SETTINGS.sessionTurnNotificationResponsePreviewEnabled,
        ),
        updatedAt,
      );
    this.db
      .prepare(
        `
        INSERT INTO app_settings (setting_key, setting_value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(setting_key) DO NOTHING
      `,
      )
      .run(
        CHARACTER_DEFINITION_ENABLED_KEY,
        String(DEFAULT_APP_SETTINGS.characterDefinitionEnabled),
        updatedAt,
      );
    this.db
      .prepare(
        `
        INSERT INTO app_settings (setting_key, setting_value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(setting_key) DO NOTHING
      `,
      )
      .run(
        CURRENT_DATE_ENABLED_KEY,
        String(DEFAULT_APP_SETTINGS.currentDateEnabled),
        updatedAt,
      );
    this.db
      .prepare(
        `
        INSERT INTO app_settings (setting_key, setting_value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(setting_key) DO NOTHING
      `,
      )
      .run(
        AUTO_COLLAPSE_ACTION_DOCK_ON_SEND_KEY,
        String(DEFAULT_APP_SETTINGS.autoCollapseActionDockOnSend),
        updatedAt,
      );
    this.db
      .prepare(
        `
        INSERT INTO app_settings (setting_key, setting_value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(setting_key) DO NOTHING
      `,
      )
      .run(
        SCROLL_TO_LATEST_ON_SEND_KEY,
        String(DEFAULT_APP_SETTINGS.scrollToLatestOnSend),
        updatedAt,
      );
    this.db
      .prepare(
        `
        INSERT INTO app_settings (setting_key, setting_value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(setting_key) DO NOTHING
      `,
      )
      .run(
        PREVIEW_WHEEL_ZOOM_STEP_KEY,
        String(DEFAULT_APP_SETTINGS.previewWheelZoomStep),
        updatedAt,
      );
    this.db
      .prepare(
        `
        INSERT INTO app_settings (setting_key, setting_value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(setting_key) DO NOTHING
      `,
      )
      .run(
        SESSION_HEADER_VISIBILITY_KEY,
        DEFAULT_APP_SETTINGS.chatLayoutPreference.header,
        updatedAt,
      );
    this.db
      .prepare(
        `
        INSERT INTO app_settings (setting_key, setting_value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(setting_key) DO NOTHING
      `,
      )
      .run(
        SESSION_ACTION_DOCK_PRESENTATION_KEY,
        DEFAULT_APP_SETTINGS.chatLayoutPreference.actionDock,
        updatedAt,
      );
    this.db
      .prepare(
        `
        INSERT INTO app_settings (setting_key, setting_value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(setting_key) DO NOTHING
      `,
      )
      .run(
        KEYBOARD_SHORTCUTS_KEY,
        JSON.stringify(DEFAULT_APP_SETTINGS.keyboardShortcuts),
        updatedAt,
      );
    const glossaryLimitInitialized = this.db
      .prepare("SELECT 1 FROM app_settings WHERE setting_key = ?")
      .get(GLOSSARY_PROACTIVE_CREATE_LIMIT_INITIALIZED_KEY);
    if (!glossaryLimitInitialized) {
      this.db
        .prepare(
          `
          INSERT INTO app_settings (setting_key, setting_value, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(setting_key) DO NOTHING
        `,
        )
        .run(
          GLOSSARY_PROACTIVE_CREATE_LIMIT_KEY,
          String(DEFAULT_APP_SETTINGS.glossaryProactiveCreateLimit),
          updatedAt,
        );
      this.db
        .prepare(
          `
          INSERT INTO app_settings (setting_key, setting_value, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(setting_key) DO NOTHING
        `,
        )
        .run(
          GLOSSARY_PROACTIVE_CREATE_LIMIT_INITIALIZED_KEY,
          "true",
          updatedAt,
        );
    }
    this.db
      .prepare(
        `
        INSERT INTO app_settings (setting_key, setting_value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(setting_key) DO NOTHING
      `,
      )
      .run(
        CODING_PROVIDER_SETTINGS_KEY,
        JSON.stringify(DEFAULT_APP_SETTINGS.codingProviderSettings),
        updatedAt,
      );
  }

  /** 保存された項目を既定値に重ね、現在のアプリ設定の形式に正規化して返す。 */
  getSettings(): AppSettings {
    const rows = this.db
      .prepare(
        `
        SELECT setting_key, setting_value
        FROM app_settings
      `,
      )
      .all() as AppSettingRow[];

    const settings = createDefaultAppSettings();
    let glossaryProactiveCreateLimitFound = false;
    for (const row of rows) {
      if (row.setting_key === LAUNCH_AT_LOGIN_ENABLED_KEY) {
        settings.launchAtLoginEnabled = row.setting_value === "true";
        continue;
      }
      if (row.setting_key === SESSION_TURN_NOTIFICATION_ENABLED_KEY) {
        if (row.setting_value === "true" || row.setting_value === "false") {
          settings.sessionTurnNotificationEnabled =
            row.setting_value === "true";
        }
        continue;
      }
      if (
        row.setting_key ===
        SESSION_TURN_NOTIFICATION_RESPONSE_PREVIEW_ENABLED_KEY
      ) {
        if (row.setting_value === "true" || row.setting_value === "false") {
          settings.sessionTurnNotificationResponsePreviewEnabled =
            row.setting_value === "true";
        }
        continue;
      }
      if (row.setting_key === SESSION_APPROVAL_NOTIFICATION_ENABLED_KEY) {
        if (row.setting_value === "true" || row.setting_value === "false") {
          settings.sessionApprovalNotificationEnabled =
            row.setting_value === "true";
        }
        continue;
      }
      if (row.setting_key === CHARACTER_DEFINITION_ENABLED_KEY) {
        if (row.setting_value === "true" || row.setting_value === "false") {
          settings.characterDefinitionEnabled = row.setting_value === "true";
        }
        continue;
      }
      if (row.setting_key === CURRENT_DATE_ENABLED_KEY) {
        if (row.setting_value === "true" || row.setting_value === "false") {
          settings.currentDateEnabled = row.setting_value === "true";
        }
        continue;
      }
      if (row.setting_key === AUTO_COLLAPSE_ACTION_DOCK_ON_SEND_KEY) {
        settings.autoCollapseActionDockOnSend = row.setting_value === "true";
        continue;
      }
      if (row.setting_key === SCROLL_TO_LATEST_ON_SEND_KEY) {
        if (row.setting_value === "true" || row.setting_value === "false") {
          settings.scrollToLatestOnSend = row.setting_value === "true";
        }
        continue;
      }
      if (row.setting_key === FORCE_TURN_AUTO_RUN_AND_FULL_ACCESS_KEY) {
        settings.forceTurnAutoRunAndFullAccess = row.setting_value === "true";
        continue;
      }
      if (row.setting_key === SESSION_HEADER_VISIBILITY_KEY) {
        settings.chatLayoutPreference.header = isChatHeaderVisibility(
          row.setting_value,
        )
          ? row.setting_value
          : "hidden";
        continue;
      }
      if (row.setting_key === SESSION_ACTION_DOCK_PRESENTATION_KEY) {
        settings.chatLayoutPreference.actionDock = isChatActionDockMode(
          row.setting_value,
        )
          ? row.setting_value
          : "compact";
        continue;
      }
      if (row.setting_key === SESSION_SIDE_PANE_KEY) {
        settings.chatLayoutPreference.sidePane = normalizeSessionSidePane(
          row.setting_value,
        );
        continue;
      }
      if (row.setting_key === PREVIEW_WHEEL_ZOOM_STEP_KEY) {
        settings.previewWheelZoomStep = Number(row.setting_value);
        continue;
      }
      if (row.setting_key === GLOSSARY_PROACTIVE_CREATE_LIMIT_KEY) {
        glossaryProactiveCreateLimitFound = true;
        settings.glossaryProactiveCreateLimit = /^\d+$/.test(row.setting_value)
          ? Number(row.setting_value)
          : null;
        continue;
      }
    }
    if (!glossaryProactiveCreateLimitFound) {
      settings.glossaryProactiveCreateLimit = null;
    }

    const modelAvailabilityJson = rows.find(
      (row) => row.setting_key === MODEL_AVAILABILITY_KEY,
    )?.setting_value;
    if (modelAvailabilityJson !== undefined) {
      settings.modelAvailability = normalizeModelAvailability(
        JSON.parse(modelAvailabilityJson),
      );
    }

    const providerSettingsJson = rows.find(
      (row) => row.setting_key === CODING_PROVIDER_SETTINGS_KEY,
    )?.setting_value;
    if (providerSettingsJson) {
      try {
        settings.codingProviderSettings = normalizeAppSettings({
          ...settings,
          codingProviderSettings: JSON.parse(providerSettingsJson),
        }).codingProviderSettings;
      } catch {
        settings.codingProviderSettings =
          createDefaultAppSettings().codingProviderSettings;
      }
    }

    const keyboardShortcutsJson = rows.find(
      (row) => row.setting_key === KEYBOARD_SHORTCUTS_KEY,
    )?.setting_value;
    if (keyboardShortcutsJson) {
      try {
        settings.keyboardShortcuts = normalizeAppSettings({
          ...settings,
          keyboardShortcuts: JSON.parse(keyboardShortcutsJson),
        }).keyboardShortcuts;
      } catch {
        settings.keyboardShortcuts =
          createDefaultAppSettings().keyboardShortcuts;
      }
    }
    return normalizeAppSettings({
      ...settings,
    });
  }

  /** レイアウトと運用方針を上書きせずに通常の設定項目を一括保存し、保存後の設定を読み直す。 */
  updateSettings(nextSettings: AppSettings): AppSettings {
    const normalized = normalizeAppSettings(nextSettings);
    const updatedAt = new Date().toISOString();

    // 古い設定全体のスナップショットで上書きされないよう、チャットのレイアウト設定は専用の経路で保存する。
    this.db.exec("BEGIN IMMEDIATE TRANSACTION");
    try {
      this.db
        .prepare(
          `
          INSERT INTO app_settings (setting_key, setting_value, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(setting_key) DO UPDATE SET
            setting_value = excluded.setting_value,
            updated_at = excluded.updated_at
        `,
        )
        .run(
          MODEL_AVAILABILITY_KEY,
          JSON.stringify(normalized.modelAvailability),
          updatedAt,
        );
      this.db
        .prepare(
          `
          INSERT INTO app_settings (setting_key, setting_value, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(setting_key) DO UPDATE SET
            setting_value = excluded.setting_value,
            updated_at = excluded.updated_at
        `,
        )
        .run(
          LAUNCH_AT_LOGIN_ENABLED_KEY,
          String(normalized.launchAtLoginEnabled),
          updatedAt,
        );
      this.db
        .prepare(
          `
          INSERT INTO app_settings (setting_key, setting_value, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(setting_key) DO UPDATE SET
            setting_value = excluded.setting_value,
            updated_at = excluded.updated_at
        `,
        )
        .run(
          SESSION_TURN_NOTIFICATION_ENABLED_KEY,
          String(normalized.sessionTurnNotificationEnabled),
          updatedAt,
        );
      this.db
        .prepare(
          `
          INSERT INTO app_settings (setting_key, setting_value, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(setting_key) DO UPDATE SET
            setting_value = excluded.setting_value,
            updated_at = excluded.updated_at
        `,
        )
        .run(
          SESSION_APPROVAL_NOTIFICATION_ENABLED_KEY,
          String(normalized.sessionApprovalNotificationEnabled),
          updatedAt,
        );
      this.db
        .prepare(
          `
          INSERT INTO app_settings (setting_key, setting_value, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(setting_key) DO UPDATE SET
            setting_value = excluded.setting_value,
            updated_at = excluded.updated_at
        `,
        )
        .run(
          SESSION_TURN_NOTIFICATION_RESPONSE_PREVIEW_ENABLED_KEY,
          String(normalized.sessionTurnNotificationResponsePreviewEnabled),
          updatedAt,
        );
      this.db
        .prepare(
          `
          INSERT INTO app_settings (setting_key, setting_value, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(setting_key) DO UPDATE SET
            setting_value = excluded.setting_value,
            updated_at = excluded.updated_at
        `,
        )
        .run(
          CHARACTER_DEFINITION_ENABLED_KEY,
          String(normalized.characterDefinitionEnabled),
          updatedAt,
        );
      this.db
        .prepare(
          `
          INSERT INTO app_settings (setting_key, setting_value, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(setting_key) DO UPDATE SET
            setting_value = excluded.setting_value,
            updated_at = excluded.updated_at
        `,
        )
        .run(
          CURRENT_DATE_ENABLED_KEY,
          String(normalized.currentDateEnabled),
          updatedAt,
        );
      this.db
        .prepare(
          `
          INSERT INTO app_settings (setting_key, setting_value, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(setting_key) DO UPDATE SET
            setting_value = excluded.setting_value,
            updated_at = excluded.updated_at
        `,
        )
        .run(
          AUTO_COLLAPSE_ACTION_DOCK_ON_SEND_KEY,
          String(normalized.autoCollapseActionDockOnSend),
          updatedAt,
        );
      this.db
        .prepare(
          `
          INSERT INTO app_settings (setting_key, setting_value, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(setting_key) DO UPDATE SET
            setting_value = excluded.setting_value,
            updated_at = excluded.updated_at
        `,
        )
        .run(
          SCROLL_TO_LATEST_ON_SEND_KEY,
          String(normalized.scrollToLatestOnSend),
          updatedAt,
        );
      this.db
        .prepare(
          `
          INSERT INTO app_settings (setting_key, setting_value, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(setting_key) DO UPDATE SET
            setting_value = excluded.setting_value,
            updated_at = excluded.updated_at
        `,
        )
        .run(
          FORCE_TURN_AUTO_RUN_AND_FULL_ACCESS_KEY,
          String(normalized.forceTurnAutoRunAndFullAccess),
          updatedAt,
        );
      this.db
        .prepare(
          `
          INSERT INTO app_settings (setting_key, setting_value, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(setting_key) DO UPDATE SET
            setting_value = excluded.setting_value,
            updated_at = excluded.updated_at
        `,
        )
        .run(
          PREVIEW_WHEEL_ZOOM_STEP_KEY,
          String(normalized.previewWheelZoomStep),
          updatedAt,
        );
      this.db
        .prepare(
          `
          INSERT INTO app_settings (setting_key, setting_value, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(setting_key) DO UPDATE SET
            setting_value = excluded.setting_value,
            updated_at = excluded.updated_at
        `,
        )
        .run(
          KEYBOARD_SHORTCUTS_KEY,
          JSON.stringify(normalized.keyboardShortcuts),
          updatedAt,
        );
      this.db
        .prepare(
          `
          INSERT INTO app_settings (setting_key, setting_value, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(setting_key) DO UPDATE SET
            setting_value = excluded.setting_value,
            updated_at = excluded.updated_at
        `,
        )
        .run(
          GLOSSARY_PROACTIVE_CREATE_LIMIT_KEY,
          normalized.glossaryProactiveCreateLimit === null
            ? ""
            : String(normalized.glossaryProactiveCreateLimit),
          updatedAt,
        );
      this.db
        .prepare(
          `
          INSERT INTO app_settings (setting_key, setting_value, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(setting_key) DO UPDATE SET
            setting_value = excluded.setting_value,
            updated_at = excluded.updated_at
        `,
        )
        .run(
          CODING_PROVIDER_SETTINGS_KEY,
          JSON.stringify(normalized.codingProviderSettings),
          updatedAt,
        );
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }

    return this.getSettings();
  }

  /** ヘッダー・アクションドック・サイドペインのうち、指定された設定だけを保存する。 */
  updateChatLayoutPreference(update: ChatLayoutPreferenceUpdate): void {
    const [settingKey, settingValue] = (() => {
      if (update.target === "header") {
        return [SESSION_HEADER_VISIBILITY_KEY, update.value] as const;
      }
      if (update.target === "actionDock") {
        return [SESSION_ACTION_DOCK_PRESENTATION_KEY, update.value] as const;
      }
      if (update.target === "sidePane") {
        return [SESSION_SIDE_PANE_KEY, update.value] as const;
      }
      throw new Error("Unsupported chat layout preference target");
    })();
    this.db
      .prepare(
        `
        INSERT INTO app_settings (setting_key, setting_value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(setting_key) DO UPDATE SET
          setting_value = excluded.setting_value,
          updated_at = excluded.updated_at
      `,
      )
      .run(settingKey, settingValue, new Date().toISOString());
  }

  /** 保存済みの運用方針の JSON を読み、未設定は undefined として区別する。 */
  private readOperatingPolicy(key: string): unknown {
    const row = this.db
      .prepare("SELECT setting_value FROM app_settings WHERE setting_key = ?")
      .get(key) as { setting_value: string } | undefined;
    return row ? JSON.parse(row.setting_value) : undefined;
  }

  /** 書き込み直前にランタイムの受付状態を確認し、null なら削除、それ以外なら JSON を保存する。 */
  private writeOperatingPolicy(key: string, value: unknown): void {
    assertRuntimeTurnAdmission();
    if (value === null) {
      this.db
        .prepare("DELETE FROM app_settings WHERE setting_key = ?")
        .run(key);
    } else {
      this.db
        .prepare(
          `INSERT INTO app_settings (setting_key, setting_value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = excluded.updated_at`,
        )
        .run(key, JSON.stringify(value), new Date().toISOString());
    }
  }

  /** 選定方針を現行スキーマで検証して返す。保存行がなければ未設定を表す null を返す。 */
  getSelectionPolicy(): SelectionPolicy | null {
    const value = this.readOperatingPolicy(SELECTION_POLICY_KEY);
    return value === undefined ? null : selectionPolicySchema.parse(value);
  }

  /** 検証済みの選定方針を保存する。null の指定では設定を解除する。 */
  setSelectionPolicy(policy: SelectionPolicy | null): SelectionPolicy | null {
    const value = selectionPolicySchema.nullable().parse(policy);
    this.writeOperatingPolicy(SELECTION_POLICY_KEY, value);
    return value;
  }

  /** 保存済みの worktree 配置方針を検証する。未保存ならルートと個別ルールのない値を返し、保存は行わない。 */
  getWorktreePolicy(): WorktreePolicy {
    const value = this.readOperatingPolicy(WORKTREE_POLICY_KEY);
    return value === undefined
      ? { rootPath: null, repositories: {} }
      : worktreePolicySchema.parse(value);
  }

  /** リポジトリ別ルールを保持したまま、worktree の共通ルートを更新する。 */
  setWorktreeRoot(rootPath: string | null): string | null {
    const policy = this.getWorktreePolicy();
    policy.rootPath = worktreePolicySchema.shape.rootPath.parse(rootPath);
    this.writeOperatingPolicy(WORKTREE_POLICY_KEY, policy);
    return policy.rootPath;
  }

  /** 初回の台帳登録と、リポジトリの配置ルールの保存を一緒に確定させる。 */
  setWorktreeRepository(
    target: RepositorySelection,
    rule: WorktreeRepositoryRule | null,
  ): {
    repositoryId: string | null;
    rootPath: string | null;
    rule: WorktreeRepositoryRule | null;
  } {
    assertRuntimeTurnAdmission();
    const validated =
      rule === null ? null : worktreeRepositoryRuleSchema.parse(rule);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const policy = this.getWorktreePolicy();
      const repository =
        "repositoryId" in target
          ? readRepository(this.db, target.repositoryId)
          : validated === null
            ? findRepository(this.db, target.repositoryPath)
            : registerRepository(this.db, target.repositoryPath);
      if (repository) {
        if (validated === null)
          delete policy.repositories[repository.repositoryId];
        else policy.repositories[repository.repositoryId] = validated;
        this.writeOperatingPolicy(WORKTREE_POLICY_KEY, policy);
      }
      this.db.exec("COMMIT");
      return {
        repositoryId: repository?.repositoryId ?? null,
        rootPath: policy.rootPath,
        rule: validated,
      };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** 端末共通方針を含む設定行を消去して初期値を入れ直す。再初期化に失敗した場合はロールバックする。 */
  resetSettings(): AppSettings {
    this.db.exec("BEGIN IMMEDIATE TRANSACTION");
    try {
      this.db.exec("DELETE FROM app_settings");
      this.ensureSessionSidePaneDefault();
      this.ensureDefaults();
      this.db.exec("COMMIT");
      return this.getSettings();
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** この設定ストアが所有する SQLite 接続を閉じる。 */
  close(): void {
    this.db.close();
  }
}
