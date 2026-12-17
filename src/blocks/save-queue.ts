// 每个 tab 一条写入队列(块、图块、图片、删除 tab 都排在里面)。
// 数据属于 tab,不属于某个编辑器实例:切走又切回、编辑器销毁时补存、删除 tab,都要按顺序落盘。

interface WriteQueue {
  tail: Promise<void>;
}

const queues = new Map<string, WriteQueue>();

function queueFor(tab: string): WriteQueue {
  let queue = queues.get(tab);
  if (!queue) {
    queue = { tail: Promise.resolve() };
    queues.set(tab, queue);
  }
  return queue;
}

/** 编辑器只向打开时的队列写入。删除后即使同步恢复了同一 id,旧编辑器也不能写进新队列。 */
export function createTabWriter(tab: string) {
  const queue = queueFor(tab);
  return (op: () => Promise<unknown>): void => {
    queue.tail = queue.tail
      .then(() => (queues.get(tab) === queue ? op() : undefined))
      .then(
        () => {},
        (e) => console.error("保存失败", e),
      );
  };
}

/** 这个 tab 目前排着的写入都做完(新编辑器载入前、同步前等它) */
export function idle(tab: string): Promise<void> {
  return queues.get(tab)?.tail ?? Promise.resolve();
}

/** 删除 tab:排在它所有写入之后,成功后丢弃之后排到的写入(例如编辑器销毁时补存的那次) */
export function deleteAfterWrites(tab: string, del: () => Promise<unknown>): Promise<void> {
  const queue = queueFor(tab);
  const next = queue.tail.then(async () => {
    if (queues.get(tab) !== queue) return;
    await del();
    queues.delete(tab);
  });
  queue.tail = next.catch(() => {});
  return next;
}
