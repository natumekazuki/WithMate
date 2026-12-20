import { z } from "zod";
import type {
  LocalPrDetail,
  LocalPrRepositoryMoved,
  LocalPrWindowTarget,
} from "./local-pr-contract.js";

/** Home の選択先で表示する行。 */
export type LocalPrOverviewItem = Pick<
  LocalPrDetail,
  | "id"
  | "title"
  | "state"
  | "latestVersion"
  | "targetBranch"
  | "review"
  | "approvalRequest"
>;

/** 同一 Git リポジトリ内の件数と、その内訳を開くための項目。 */
export type LocalPrOverviewGroup = {
  repositoryId: string;
  repositoryPath: string;
  label: string;
  counts: Record<LocalPrOverviewItem["state"], number>;
};

/** 選択したリポジトリと状態だけを一覧表示する。 */
export const homeLocalPrRowsInput = z.strictObject({
  repositoryId: z.string().min(1),
  state: z.enum(["open", "merged", "closed", "all"]),
  inspect: z.boolean(),
});
/** Home の行読み取りに使う、選択と操作契機。 */
export type HomeLocalPrRowsInput = z.infer<typeof homeLocalPrRowsInput>;

/** レビュー行の変更だけなら、別 repo や件数の再読込は不要。 */
export type HomeLocalPrChange =
  | { repositoryId: string; reviewOnly?: true; kind?: never }
  | LocalPrRepositoryMoved;

/** Home の一覧取得と、共通 PR 画面への接続を提供する。 */
export type HomeLocalPrApi = {
  /** 保存済みの PR を Git リポジトリ単位で取得する。 */
  listHomeLocalPrs(): Promise<LocalPrOverviewGroup[]>;
  /** 選択・手動更新・対象リポジトリの移動時に Open PR の Git 状態を照合する。 */
  listHomeLocalPrRows(
    input: HomeLocalPrRowsInput,
  ): Promise<LocalPrOverviewItem[]>;
  /** 無指定なら全体一覧、指定時は同じ画面で対象の PR を表示する。 */
  openHomeLocalPr(target?: LocalPrWindowTarget): Promise<void>;
  /** 一覧の変更を購読し、解除手段を返す。 */
  subscribeHomeLocalPrs(
    listener: (change?: HomeLocalPrChange) => void,
  ): () => void;
};

/** Home 一覧の読み取りチャネル。 */
export const HOME_LOCAL_PR_LIST = "withmate:local-pr:home-list";
/** Home でリポジトリを選択した後の行一覧。 */
export const HOME_LOCAL_PR_ROWS = "withmate:local-pr:home-rows";
/** Home から共通 PR Window の全体一覧または指定 PR を開くチャネル。 */
export const HOME_LOCAL_PR_OPEN = "withmate:local-pr:home-open";
/** Home 一覧が無効になったことを Main から伝えるチャネル。 */
export const HOME_LOCAL_PR_CHANGED = "withmate:local-pr:home-changed";
