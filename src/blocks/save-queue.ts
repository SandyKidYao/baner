// 每个 tab 一条写入队列(块、图块、图片、删除 tab 都排在里面)。
// 数据属于 tab,不属于某个编辑器实例:切走又切回、编辑器销毁时补存、删除 tab,都要按顺序落盘。

const queues = new Map<string, Promise<void>>();
/** 已删除的 tab:之后排到的写入一律丢弃,不能把文件夹写回来 */
const deleted = new Set<string>();

/** 排一个写入。失败只记日志,不打断后面的写入 */
export function enqueueWrite(tab: string, op: () => Promise<unknown>): void {
  const next = idle(tab)
    .then(() => (deleted.has(tab) ? undefined : op()))
    .then(
      () => {},
      (e) => console.error("保存失败", e),
    );
  queues.set(tab, next);
}

/** 这个 tab 目前排着的写入都做完(新编辑器载入前、同步前等它) */
export function idle(tab: string): Promise<void> {
  return queues.get(tab) ?? Promise.resolve();
}

/** 删除 tab:排在它所有写入之后,成功后丢弃之后排到的写入(例如编辑器销毁时补存的那次) */
export function deleteAfterWrites(tab: string, del: () => Promise<unknown>): Promise<void> {
  const next = idle(tab).then(async () => {
    await del();
    deleted.add(tab);
  });
  queues.set(
    tab,
    next.catch(() => {}),
  );
  return next;
}
