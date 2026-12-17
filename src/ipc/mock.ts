// 浏览器内测试用:用内存(加 localStorage)模拟核心层命令,不需要启动 Tauri。
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import type { Block, Drawing, SyncEntry, TabMeta } from "./types";

const KEY = "baner-mock-store";
type MockSync = {
  remoteUrl: string | null;
  githubLogin: string | null;
  unsyncedTabs: string[];
  hasToken: boolean;
};
const NO_SYNC: MockSync = { remoteUrl: null, githubLogin: null, unsyncedTabs: [], hasToken: false };
const config = (c: MockSync) => ({
  remoteUrl: c.remoteUrl,
  githubLogin: c.githubLogin,
  githubId: c.githubLogin ? 1 : null,
  unsyncedTabs: c.unsyncedTabs,
});
type Db = Record<string, Block[]> & {
  __tabs?: TabMeta[];
  __sync?: MockSync;
  /** 模拟:本机是否有文件钥匙;本机是否已有 identity.age;主密钥;
   *  remotePass:远端仓库里已有主密钥、但还没同步到本机 */
  __crypto?: {
    configured: boolean;
    repoHasIdentity: boolean;
    pass?: string;
    remotePass?: string;
    /** 这些 tab 是用另一把钥匙加密的 */
    mismatch?: string[];
  };
  /** 同步记录,新的在前 */
  __history?: SyncEntry[];
  /** 图块内容,键为 "<tab>/<块id>" */
  __drawings?: Record<string, Drawing>;
  /** 文本块里的图片(base64),键为 "<tab>/<图片名>" */
  __images?: Record<string, string>;
};

const toBase64 = (b: Uint8Array) => btoa(Array.from(b, (c) => String.fromCharCode(c)).join(""));
const fromBase64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

function read(): Db {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "{}") as Db;
  } catch {
    return {};
  }
}
function write(db: Db) {
  try {
    localStorage.setItem(KEY, JSON.stringify(db));
  } catch {
    /* 测试环境无存储时忽略 */
  }
}

/** 与核心层 SyncHistory 相同:新的在前,连续的「没有变化」或同样的失败合并,最多 50 条 */
function recordSync(e: Omit<SyncEntry, "at" | "count">) {
  const db = read();
  const list = db.__history ?? [];
  const noop = (x: Omit<SyncEntry, "at" | "count">) =>
    !x.error && !x.committed && !x.pushed && x.changedTabs.length === 0 && x.conflicts === 0;
  const last = list[0];
  if (last && ((noop(last) && noop(e)) || (e.error && last.error === e.error))) {
    last.at = Date.now();
    last.count += 1;
  } else {
    list.unshift({ ...e, at: Date.now(), count: 1 });
  }
  db.__history = list.slice(0, 50);
  write(db);
}

export function installMockIpc() {
  mockWindows("main");
  const handler = (cmd: string, args?: unknown): unknown => {
    const a = (args ?? {}) as { tab?: string; block?: Block; id?: string };
    const db = read();
    switch (cmd) {
      case "load_blocks": {
        const t = (db.__tabs ?? []).find((x) => x.id === a.tab);
        if (t?.encrypted && !db.__crypto?.configured)
          throw "locked: master key not configured on this device";
        if (t && db.__crypto?.mismatch?.includes(t.id)) throw "locked: key mismatch";
        return [...(db[a.tab ?? ""] ?? [])].sort((x, y) => x.key.localeCompare(y.key));
      }
      case "save_block": {
        const tab = a.tab ?? "";
        const b = a.block as Block;
        if (!tab) throw new Error("mock: missing tab");
        const list = (db[tab] ?? []).filter((x) => x.id !== b.id);
        db[tab] = [...list, b];
        write(db);
        return true;
      }
      case "delete_block": {
        const tab = a.tab ?? "";
        const id = (args as { id?: string }).id;
        db[tab] = (db[tab] ?? []).filter((x) => x.id !== id);
        if (db.__drawings) delete db.__drawings[`${tab}/${id}`];
        write(db);
        return null;
      }
      case "load_drawing": {
        const x = args as { tab: string; id: string };
        const t = (db.__tabs ?? []).find((y) => y.id === x.tab);
        if (t?.encrypted && !db.__crypto?.configured)
          throw "locked: master key not configured on this device";
        return db.__drawings?.[`${x.tab}/${x.id}`] ?? null;
      }
      case "save_drawing": {
        const x = args as { tab: string; id: string; key: string; drawing: Drawing };
        db.__drawings = { ...db.__drawings, [`${x.tab}/${x.id}`]: x.drawing };
        db[x.tab] = [
          ...(db[x.tab] ?? []).filter((y) => y.id !== x.id),
          { id: x.id, key: x.key, text: "", kind: "draw" },
        ];
        write(db);
        return true;
      }
      case "load_image": {
        const x = args as { tab: string; name: string };
        const t = (db.__tabs ?? []).find((y) => y.id === x.tab);
        if (t?.encrypted && !db.__crypto?.configured)
          throw "locked: master key not configured on this device";
        const b64 = db.__images?.[`${x.tab}/${x.name}`];
        return b64 ? fromBase64(b64).buffer : new ArrayBuffer(0);
      }
      case "list_tabs": {
        const locked = !db.__crypto?.configured;
        return [...(db.__tabs ?? [])]
          .map((t) => (t.encrypted && locked ? { ...t, name: "", glyph: "⚿", key: "~", locked: true } : t))
          .sort((x, y) => x.key.localeCompare(y.key));
      }
      case "save_tab": {
        const t = (args as { tab: TabMeta }).tab;
        const name = t.name.trim();
        if (!name) throw new Error("invalid name: empty tab name");
        const glyph = [...(t.glyph.trim() || name)][0];
        const prev = (db.__tabs ?? []).find((x) => x.id === t.id);
        db.__tabs = [
          ...(db.__tabs ?? []).filter((x) => x.id !== t.id),
          { ...t, name, glyph, encrypted: prev?.encrypted ?? false, locked: false },
        ];
        write(db);
        // 测试可设置 localStorage["baner-mock-save-tab-delay"] 让写 tab 变慢,复现启动时的竞争
        const delay = Number(localStorage.getItem("baner-mock-save-tab-delay"));
        return delay ? new Promise((r) => setTimeout(() => r(null), delay)) : null;
      }
      case "create_tab": {
        const t = (args as { tab: TabMeta }).tab;
        const c = db.__sync ?? { ...NO_SYNC };
        db.__sync = { ...c, unsyncedTabs: [...c.unsyncedTabs.filter((x) => x !== t.id), t.id] };
        write(db);
        const saved = handler("save_tab", { tab: t });
        const c2 = config(read().__sync ?? NO_SYNC);
        return saved instanceof Promise ? saved.then(() => c2) : c2;
      }
      case "delete_tab": {
        db.__tabs = (db.__tabs ?? []).filter((x) => x.id !== a.id);
        delete db[a.id ?? ""];
        // 和核心层一样删掉整个文件夹:图块、图片一起删
        for (const store of [db.__drawings, db.__images])
          for (const k of Object.keys(store ?? {})) if (k.startsWith(`${a.id}/`)) delete store?.[k];
        if (db.__sync) db.__sync.unsyncedTabs = db.__sync.unsyncedTabs.filter((x) => x !== a.id);
        write(db);
        return null;
      }
      case "sync_status": {
        const c = db.__sync ?? NO_SYNC;
        return {
          detect: { isRepo: !!c.remoteUrl, remoteUrl: c.remoteUrl, hasCommits: false },
          config: config(c),
          hasToken: c.hasToken,
        };
      }
      case "github_login_start":
        localStorage.setItem("baner-mock-github-polls", "0");
        return { userCode: "WDJB-MJHT", interval: 0.05, expiresIn: 900 };
      case "github_login_poll": {
        // 测试可设置 localStorage["baner-mock-github-poll"] = pending / denied / expired;不设则第二次轮询完成
        const n = Number(localStorage.getItem("baner-mock-github-polls")) + 1;
        localStorage.setItem("baner-mock-github-polls", String(n));
        const forced = localStorage.getItem("baner-mock-github-poll");
        if (forced) return { state: forced };
        if (n < 2) return { state: "pending" };
        db.__sync = { ...(db.__sync ?? NO_SYNC), githubLogin: "octo", hasToken: true };
        write(db);
        return { state: "done", status: handler("sync_status", {}) };
      }
      case "github_logout":
        db.__sync = { ...(db.__sync ?? NO_SYNC), githubLogin: null, hasToken: false };
        write(db);
        return handler("sync_status", {});
      case "github_repos": {
        // 测试可设置 localStorage["baner-mock-github-repos"] 为 RepoList 的 JSON
        const custom = localStorage.getItem("baner-mock-github-repos");
        if (custom) return JSON.parse(custom);
        return {
          installed: true,
          repos: [
            { fullName: "octo/baner-notes", private: true, pushedAt: "2026-11-01T00:00:00Z" },
            { fullName: "octo/blog", private: false, pushedAt: "2026-10-01T00:00:00Z" },
          ],
        };
      }
      case "github_open": {
        const opened = JSON.parse(localStorage.getItem("baner-mock-opened") ?? "[]") as string[];
        opened.push((args as { page: string }).page);
        localStorage.setItem("baner-mock-opened", JSON.stringify(opened));
        return null;
      }
      case "sync_use_repo": {
        const name = (args as { fullName: string }).fullName;
        db.__sync = { ...(db.__sync ?? NO_SYNC), remoteUrl: `https://github.com/${name}.git` };
        write(db);
        return handler("sync_status", {});
      }
      case "set_tab_synced": {
        const x = args as { id: string; synced: boolean };
        const c = db.__sync ?? { ...NO_SYNC };
        c.unsyncedTabs = c.unsyncedTabs.filter((t) => t !== x.id);
        if (!x.synced) c.unsyncedTabs.push(x.id);
        db.__sync = c;
        write(db);
        return config(c);
      }
      case "sync_now": {
        localStorage.setItem(
          "baner-mock-sync-skip",
          JSON.stringify((args as { skip?: string[] }).skip ?? []),
        );
        // 测试可设置 localStorage["baner-mock-sync-error"] 来模拟失败
        const err = localStorage.getItem("baner-mock-sync-error");
        localStorage.setItem(
          "baner-mock-sync-count",
          String(Number(localStorage.getItem("baner-mock-sync-count")) + 1),
        );
        // 测试可设置 localStorage["baner-mock-sync-incoming"] = {tabs, blocks, images?} 模拟远端带来的内容;
        // images 的键是 "<tab>/<图片名>",值是 base64
        const incoming = localStorage.getItem("baner-mock-sync-incoming");
        let changedTabs: string[] = [];
        // 测试可设置 localStorage["baner-mock-sync-keyreset"] 模拟本机钥匙被仓库里的主密钥取代
        const keyReset = !err && !!localStorage.getItem("baner-mock-sync-keyreset");
        if (keyReset) {
          localStorage.removeItem("baner-mock-sync-keyreset");
          const cur = read();
          cur.__crypto = { configured: false, repoHasIdentity: true, pass: cur.__crypto?.remotePass };
          write(cur);
        }
        if (!err && incoming) {
          const x = JSON.parse(incoming) as {
            tabs: TabMeta[];
            blocks: Record<string, Block[]>;
            images?: Record<string, string>;
          };
          const cur = read();
          cur.__tabs = [...(cur.__tabs ?? []), ...x.tabs];
          for (const [t, bs] of Object.entries(x.blocks)) cur[t] = bs;
          cur.__images = { ...cur.__images, ...x.images };
          write(cur);
          localStorage.removeItem("baner-mock-sync-incoming");
          const imageTabs = Object.keys(x.images ?? {}).map((k) => k.split("/")[0]);
          changedTabs = [...new Set([...x.tabs.map((t) => t.id), ...Object.keys(x.blocks), ...imageTabs])];
        }
        // 测试可设置 localStorage["baner-mock-sync-noop"] 模拟没有任何变化的同步
        const noop = !!localStorage.getItem("baner-mock-sync-noop");
        const report = { committed: !noop, changedTabs, conflicts: [], pushed: !noop, keyReset };
        return new Promise((resolve, reject) =>
          setTimeout(() => {
            recordSync(
              err
                ? { error: err, committed: false, pushed: false, changedTabs: [], conflicts: 0 }
                : { ...report, error: null, conflicts: 0 },
            );
            err ? reject(err) : resolve(report);
          }, 150),
        );
      }
      case "sync_history":
        return db.__history ?? [];
      case "crypto_status":
        return {
          configured: !!db.__crypto?.configured,
          repoHasIdentity: !!db.__crypto?.repoHasIdentity,
        };
      case "crypto_setup": {
        const pass = (args as { passphrase: string }).passphrase;
        if ([...pass].length < 8) throw "crypto: master key too short";
        const c = db.__crypto ?? { configured: false, repoHasIdentity: false };
        if (!c.repoHasIdentity && c.remotePass) {
          // 先从仓库取来 identity.age,即使主密钥输错也留在本机
          c.repoHasIdentity = true;
          c.pass = c.remotePass;
          db.__crypto = c;
          write(db);
        }
        if (c.repoHasIdentity && c.pass && c.pass !== pass) throw "wrong master key";
        db.__crypto = { configured: true, repoHasIdentity: true, pass: c.pass ?? pass };
        write(db);
        return { configured: true, repoHasIdentity: true };
      }
      case "set_tab_encrypted": {
        const x = args as { id: string; on: boolean };
        if (!db.__crypto?.configured) throw "locked: master key not configured on this device";
        db.__tabs = (db.__tabs ?? []).map((t) => (t.id === x.id ? { ...t, encrypted: x.on } : t));
        write(db);
        return null;
      }
      case "app_ready":
        return null;
      case "plugin:app|version":
        return "0.1.1";
      case "update_check": {
        // 测试可设置 localStorage["baner-mock-update"] 为 UpdateInfo 的 JSON 模拟有新版本;
        // 设为 "error" 模拟连不上
        const u = localStorage.getItem("baner-mock-update");
        localStorage.setItem(
          "baner-mock-update-checks",
          String(Number(localStorage.getItem("baner-mock-update-checks")) + 1),
        );
        if (u === "error") throw "update: error sending request: network unreachable";
        return u ? JSON.parse(u) : null;
      }
      case "update_install":
        // 真实应用会在这里重启;模拟只记一笔
        localStorage.setItem("baner-mock-update-installed", "1");
        return new Promise((r) => setTimeout(() => r(null), 150));
      default:
        throw new Error(`mock: unknown command ${cmd}`);
    }
  };
  mockIPC((cmd, args) => handler(cmd, args));
  // mockIPC 不把请求头交给回调,save_image(原始字节 + 请求头)在这里单独接住
  const internals = (window as unknown as { __TAURI_INTERNALS__: { invoke: Invoke } }).__TAURI_INTERNALS__;
  const inner = internals.invoke;
  internals.invoke = async (cmd, args, options) => {
    if (cmd !== "save_image") return inner(cmd, args, options);
    const h = new Headers(options?.headers);
    const tab = h.get("baner-tab");
    const name = h.get("baner-name");
    if (!tab || !name || !(args instanceof Uint8Array)) throw "invalid name: bad save_image request";
    // 测试可设置 localStorage["baner-mock-save-image-error"] 模拟写入失败
    // 测试可设置 localStorage["baner-mock-save-image-delay"](毫秒)让写入变慢
    const delay = Number(localStorage.getItem("baner-mock-save-image-delay"));
    if (delay) await new Promise((r) => setTimeout(r, delay));
    const err = localStorage.getItem("baner-mock-save-image-error");
    if (err) throw err;
    const db = read();
    db.__images = { ...db.__images, [`${tab}/${name}`]: toBase64(args) };
    write(db);
    return null;
  };
}

type Invoke = (cmd: string, args?: unknown, options?: { headers?: HeadersInit }) => Promise<unknown>;
