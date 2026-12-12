import type {
  LocalPrDetail,
  LocalPrWindowTarget,
} from "./local-pr-contract.js";

/** Home で表示する状態と最新版。Git の現在の承認可否は含めない。 */
export type LocalPrOverviewItem = Pick<
  LocalPrDetail,
  "id" | "title" | "state" | "latestVersion" | "targetBranch"
>;

/** 同一 Git リポジトリ内の件数と、その内訳を開くための項目。 */
export type LocalPrOverviewGroup = {
  repositoryId: string;
  repositoryPath: string;
  label: string;
  counts: Record<LocalPrOverviewItem["state"], number>;
  items: LocalPrOverviewItem[];
};

/** Home の一覧取得と、共通 PR 画面への接続を提供する。 */
export type HomeLocalPrApi = {
  /** 保存済みの PR を Git リポジトリ単位で取得する。 */
  listHomeLocalPrs(): Promise<LocalPrOverviewGroup[]>;
  /** 無指定なら全体一覧、指定時は同じ画面で対象の PR を表示する。 */
  openHomeLocalPr(target?: LocalPrWindowTarget): Promise<void>;
  /** 一覧の変更を購読し、解除手段を返す。 */
  subscribeHomeLocalPrs(listener: () => void): () => void;
};

/** Home 一覧の読み取りチャネル。 */
export const HOME_LOCAL_PR_LIST = "withmate:local-pr:home-list";
/** Home から共通 PR Window の全体一覧または指定 PR を開くチャネル。 */
export const HOME_LOCAL_PR_OPEN = "withmate:local-pr:home-open";
/** Home 一覧が無効になったことを Main から伝えるチャネル。 */
export const HOME_LOCAL_PR_CHANGED = "withmate:local-pr:home-changed";
