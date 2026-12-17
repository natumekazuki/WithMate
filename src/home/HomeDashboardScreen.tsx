import type { ReactNode } from "react";

/** 通常の Home に表示するヘッダー、選択中のタブと起動関連の表示。 */
type HomeDashboardScreenProps = {
  homePageClassName: string;
  header: ReactNode;
  content: ReactNode;
  launchErrors?: ReactNode;
  launchDialog: ReactNode;
};

/** 左のナビゲーションの隣に、選択した一覧だけを配置する。 */
export function HomeDashboardScreen({
  homePageClassName,
  header,
  content,
  launchErrors,
  launchDialog,
}: HomeDashboardScreenProps) {
  return (
    <div className={`${homePageClassName} home-page-dashboard`}>
      {header}
      <main className="home-layout home-dashboard-layout rise-2">
        {content}
      </main>
      {launchErrors}
      {launchDialog}
    </div>
  );
}
