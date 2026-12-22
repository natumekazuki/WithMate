/** 停止受付後の終了待ちでは操作をbusyのまま保ちつつスピナーを止める。 */
export function isStopButtonBusy(
  isCanceling: boolean,
  isAwaitingRunStop: boolean,
): boolean {
  return isCanceling && !isAwaitingRunStop;
}
