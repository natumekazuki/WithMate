import type { ReactNode } from "react";

import {
  HomeMateSetupPanel,
  type HomeMateSetupPanelProps,
} from "../mate/MateSetupPanel.js";
import {
  HomeSettingsContent,
  type HomeSettingsContentProps,
} from "../settings/SettingsContent.js";

/** 設定と Mate セットアップの本体に渡す機能別の引数。 */
type HomeWindowContentSlotsInput = {
  settingsContent: HomeSettingsContentProps;
  mateSetupContent: HomeMateSetupPanelProps;
};

/** ウィンドウの振り分け先へ渡す、機能ごとの組立て済みコンテンツ。 */
type HomeWindowContentSlots = {
  settingsContent: ReactNode;
  mateSetupContent: ReactNode;
};

/** 各コンテンツを共通の機能コンポーネントから作り、どのウィンドウを表示するかの判断は行わない。 */
export function buildHomeWindowContentSlots({
  settingsContent,
  mateSetupContent,
}: HomeWindowContentSlotsInput): HomeWindowContentSlots {
  return {
    settingsContent: <HomeSettingsContent {...settingsContent} />,
    mateSetupContent: <HomeMateSetupPanel {...mateSetupContent} />,
  };
}
