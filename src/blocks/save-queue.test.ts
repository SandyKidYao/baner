import { describe, expect, it } from "vitest";
import { createTabWriter, deleteAfterWrites, idle } from "./save-queue";

describe("tab 写入队列", () => {
  it("先写后删,恢复同一 id 后只接受新编辑器的写入", async () => {
    const ops: string[] = [];
    const old = createTabWriter("restored");
    old(async () => ops.push("保存"));
    const deletion = deleteAfterWrites("restored", async () => ops.push("删除"));
    old(async () => ops.push("排在删除后的补存"));
    await deletion;

    const current = createTabWriter("restored");
    old(async () => ops.push("旧编辑器迟到的写入"));
    current(async () => ops.push("恢复后的保存"));
    await idle("restored");
    expect(ops).toEqual(["保存", "删除", "恢复后的保存"]);
  });

  it("删除失败时原编辑器仍可保存", async () => {
    const ops: string[] = [];
    const write = createTabWriter("kept");
    const deletion = deleteAfterWrites("kept", async () => {
      throw new Error("删除失败");
    });
    write(async () => ops.push("保存"));
    await expect(deletion).rejects.toThrow("删除失败");
    await idle("kept");
    expect(ops).toEqual(["保存"]);
  });
});
