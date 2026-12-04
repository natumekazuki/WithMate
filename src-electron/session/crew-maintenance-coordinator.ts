/** 開く・開始する操作と保守の先着順を、対象 Crew の範囲だけで調停する。 */
export class CrewMaintenanceCoordinator {
  private readonly uses = new Set<Promise<string | null>>();
  private readonly maintenance = new Map<
    string,
    { priorUses: ReadonlySet<Promise<string | null>>; done: Promise<void> }
  >();

  /** 所属を読む前に使用を登録し、先に始まった保守があればその終了を待つ。 */
  async use<T>(
    readRoot: () => Promise<string>,
    run: () => Promise<T>,
  ): Promise<T> {
    const root = Promise.resolve().then(readRoot);
    const lookup = root.catch(() => null);
    this.uses.add(lookup);
    try {
      const active = this.maintenance.get(await root);
      if (active && !active.priorUses.has(lookup)) await active.done;
      return await run();
    } finally {
      this.uses.delete(lookup);
    }
  }

  /** 先に届いた操作は所属だけを読み、同じ Crew の使用が先なら見送る。 */
  async tryMaintenance(
    rootId: string,
    run: () => Promise<boolean>,
  ): Promise<boolean> {
    if (this.maintenance.has(rootId)) return false;
    const priorUses = new Set(this.uses);
    let release!: () => void;
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.maintenance.set(rootId, { priorUses, done });
    try {
      if ((await Promise.all(priorUses)).includes(rootId)) return false;
      return await run();
    } finally {
      this.maintenance.delete(rootId);
      release();
    }
  }
}
