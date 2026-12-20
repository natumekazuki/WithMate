import { repositoryPathKey } from "./repository-path.js";

/** 初回登録は同じ実体パス、登録済みのPR操作は同じ固定IDで待ち合わせる。 */
export class RepositoryOperationQueue {
  private readonly tails = new Map<string, Promise<void>>();

  /** パスとIDの両方が必要な操作は、必ずパスを先に取る。 */
  runForPath<T>(path: string, operation: () => Promise<T>): Promise<T> {
    return this.run(`path:${repositoryPathKey(path)}`, operation);
  }

  /** 逆方向の移動も同じ順序で待ち合わせ、同一パスは一度だけ取る。 */
  runForPaths<T>(
    from: string,
    to: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const [first, second] = [from, to].map(repositoryPathKey).sort();
    return this.run(`path:${first}`, () =>
      first === second ? operation() : this.run(`path:${second}`, operation),
    );
  }

  /** 保存済みPRからの要求も、同じIDの作成要求を追い越さない。 */
  runForId<T>(id: string, operation: () => Promise<T>): Promise<T> {
    return this.run(`id:${id}`, operation);
  }

  /** 一つの要求の失敗で、後続の要求やキューの解放を止めない。 */
  private async run<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const result = (this.tails.get(key) ?? Promise.resolve()).then(operation);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(key, tail);
    try {
      return await result;
    } finally {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}
