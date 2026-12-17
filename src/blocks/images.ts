// 文本块里的图片(ADR-0011):粘贴时把图片存成 tab 文件夹里的文件,在光标处插入 `![](<id>.png)`;
// 所见模式下,光标不在那一行时显示成图片(markdown.ts 的 Image 节点)。
import { type EditorState, type Extension, Facet, StateEffect, StateField } from "@codemirror/state";
import { EditorView, WidgetType } from "@codemirror/view";
import { loadImage, saveImage } from "../ipc";
import { showNote } from "./code-blocks";
import { currentBlock, drawEditingField } from "./editor";
import { isControlLine, newId } from "./model";

/** 与核心层 storage::MAX_IMAGE_BYTES 一致 */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

const EXT_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};
const MIME_BY_EXT: Record<string, string> = { ...invert(EXT_BY_MIME), jpeg: "image/jpeg" };

function invert(o: Record<string, string>) {
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [v, k]));
}

/** 能粘贴的图片格式 → 扩展名;其他返回 null */
export const imageExt = (mime: string): string | null => EXT_BY_MIME[mime] ?? null;

/** 引用的是本 tab 文件夹里的图片(Baner 自己存的),只有这种才显示成图片 */
export const isLocalImage = (url: string) => /^[0-9A-Za-z_-]+\.(png|jpe?g|gif|webp)$/.test(url);

/**
 * 在一行的 col 处插入几张图片的引用:每张独占一行,光标落到图片下面的新行。
 * 光标不在引用那一行,所见模式下图片能立刻显示出来。返回要插入的文字。
 */
export function imageInsert(col: number, names: string[]): string {
  // 光标前有文字就先换行;以换行结尾,光标后原有的文字留在下面一行
  return `${col > 0 ? "\n" : ""}${names.map((n) => `![](${n})`).join("\n")}\n`;
}

/** 等待落盘的一次粘贴:粘贴时的选区及其原文,位置随之后的编辑映射 */
interface PendingPaste {
  id: number;
  from: number;
  to: number;
  text: string;
}
const addPending = StateEffect.define<PendingPaste>();
const dropPending = StateEffect.define<number>();
export const pendingPastes = StateField.define<PendingPaste[]>({
  create: () => [],
  update(v, tr) {
    let out = tr.docChanged
      ? v.map((p) => ({ ...p, from: tr.changes.mapPos(p.from, -1), to: tr.changes.mapPos(p.to, -1) }))
      : v;
    for (const e of tr.effects) {
      if (e.is(addPending)) out = [...out, e.value];
      else if (e.is(dropPending)) out = out.filter((p) => p.id !== e.value);
    }
    return out;
  },
});

/** 落盘后插入引用的位置:粘贴时选中的原文没变就替换它;变了就只插在粘贴起点,不删用户之后的改动 */
function pasteChange(state: EditorState, p: PendingPaste, names: string[]) {
  const to = state.sliceDoc(p.from, p.to) === p.text ? p.to : p.from;
  return { from: p.from, to, insert: imageInsert(p.from - state.doc.lineAt(p.from).from, names) };
}

/** 编辑器取图片、存图片的入口,由 TabEditor 按 tab 提供 */
export interface ImageHooks {
  /** 图片的地址(blob URL);缺失或读取失败时为 null */
  url: (name: string) => Promise<string | null>;
  /** 粘贴图片:先落盘,成功后在粘贴的位置插入引用;失败时原文不动 */
  paste: (view: EditorView, files: File[]) => void;
  /** 图片缺失时登记;同步后(reload)回调,让占位重新取一次 */
  onMissing: (retry: () => void) => void;
}
export const imageHooks = Facet.define<ImageHooks, ImageHooks | null>({ combine: (v) => v[0] ?? null });

/** 一个 tab 的图片:读过的转成 blob URL 缓存;写入排进 TabEditor 的保存队列,同步前的 flush 会等它。 */
export class TabImages implements ImageHooks {
  private urls = new Map<string, Promise<string | null>>();
  private made: string[] = [];
  private missing: (() => void)[] = [];
  private destroyed = false;
  private seq = 0;
  /** 落盘结束的粘贴:文件名,失败为 null。编辑器销毁后由 settle 取用 */
  private results = new Map<number, string[] | null>();

  constructor(
    private readonly tab: string,
    private readonly enqueue: (op: () => Promise<unknown>) => void,
  ) {}

  private blobUrl(blob: Blob) {
    const u = URL.createObjectURL(blob);
    this.made.push(u);
    return u;
  }

  url = (name: string) => {
    let p = this.urls.get(name);
    if (!p) {
      const type = MIME_BY_EXT[name.split(".").pop() ?? ""] ?? "";
      p = loadImage(this.tab, name).then(
        (buf) => (buf.byteLength > 0 ? this.blobUrl(new Blob([buf], { type })) : null),
        () => null,
      );
      // 缺失的不缓存:同步可能稍后把它带过来
      void p.then((u) => {
        if (u === null) this.urls.delete(name);
      });
      this.urls.set(name, p);
    }
    return p;
  };

  paste = (view: EditorView, files: File[]) => {
    const sel = view.state.selection.main;
    const id = ++this.seq;
    view.dispatch({
      effects: addPending.of({ id, from: sel.from, to: sel.to, text: view.state.sliceDoc(sel.from, sel.to) }),
    });
    // 写入排进保存队列:之后排队的块保存(包括编辑器销毁时的那次)一定在它之后
    this.enqueue(async () => {
      const names: string[] = [];
      try {
        for (const f of files) {
          const name = `${newId()}.${imageExt(f.type)}`;
          await saveImage(this.tab, name, new Uint8Array(await f.arrayBuffer()));
          names.push(name);
          if (!this.destroyed) this.urls.set(name, Promise.resolve(this.blobUrl(f)));
        }
      } catch (e) {
        this.finish(view, id, null);
        throw e; // 队列照常记一笔「保存失败」
      }
      this.finish(view, id, names);
    });
  };

  private finish(view: EditorView, id: number, names: string[] | null) {
    if (this.destroyed) {
      this.results.set(id, names);
      return;
    }
    const p = view.state.field(pendingPastes).find((x) => x.id === id);
    if (!p) return;
    if (!names) {
      view.dispatch({ effects: dropPending.of(id) });
      showNote(view, p.from, "图片保存失败", false);
      return;
    }
    const ch = pasteChange(view.state, p, names);
    const sel = view.state.selection.main;
    // 光标还停在粘贴处:像同步粘贴一样移到图片下面;否则不动用户的光标和选区
    const stayed = sel.empty && sel.head === p.to;
    view.dispatch({
      changes: ch,
      effects: dropPending.of(id),
      selection: stayed ? { anchor: ch.from + ch.insert.length } : undefined,
      scrollIntoView: stayed,
      userEvent: "input.paste",
    });
  }

  /** 有粘贴还在等落盘(这时从磁盘重新载入会打乱它的位置) */
  hasPending(state: EditorState) {
    return state.field(pendingPastes).length > 0;
  }

  /**
   * 编辑器销毁后的收尾:把落盘成功的粘贴应用到编辑器最后的状态上,返回要保存的文档。
   * TabEditor 在保存队列里调用,排在这些图片写入之后,所以结果都已知。
   */
  settle(state: EditorState): string {
    const changes = state.field(pendingPastes).flatMap((p) => {
      const names = this.results.get(p.id);
      return names ? [pasteChange(state, p, names)] : [];
    });
    this.results.clear();
    return changes.length ? state.update({ changes }).state.doc.toString() : state.doc.toString();
  }

  onMissing = (retry: () => void) => {
    this.missing.push(retry);
  };

  /** 同步之后调用:缺失的图片可能被带过来了,让占位重新取一次 */
  reload() {
    const retry = this.missing;
    this.missing = [];
    for (const r of retry) r();
  }

  destroy() {
    this.destroyed = true;
    this.missing = [];
    for (const u of this.made) URL.revokeObjectURL(u);
    this.made = [];
    this.urls.clear();
  }

  get extension(): Extension {
    return [imageHooks.of(this), pendingPastes, pastePlugin];
  }
}

/** 剪贴板里要粘贴成图片的文件。有文字时按文字粘贴:Excel、Keynote 复制表格会同时附一张截图 */
function pastedImages(data: DataTransfer | null): File[] {
  if (!data || data.getData("text/plain")) return [];
  const out: File[] = [];
  for (const item of Array.from(data.items)) {
    if (item.kind !== "file" || !imageExt(item.type)) continue;
    const f = item.getAsFile();
    if (f) out.push(f);
  }
  return out;
}

const pastePlugin = EditorView.domEventHandlers({
  paste(e, view) {
    const hooks = view.state.facet(imageHooks);
    const files = pastedImages(e.clipboardData);
    if (!hooks || files.length === 0) return false;
    const { state } = view;
    const sel = state.selection.main;
    const line = state.doc.lineAt(sel.from);
    const cur = currentBlock(state);
    if (state.field(drawEditingField) || !cur || cur.draw || isControlLine(line.text)) return false;
    e.preventDefault();
    if (files.some((f) => f.size > MAX_IMAGE_BYTES)) {
      showNote(view, sel.from, "图片超过 10 MB,没有粘贴", false);
      return true;
    }
    hooks.paste(view, files);
    return true;
  },
});

/** 所见模式下替换 `![](<id>.png)` 的图片。点一下光标进到这一行,显示原文以便修改 */
export class ImageWidget extends WidgetType {
  constructor(readonly name: string) {
    super();
  }
  eq(o: ImageWidget) {
    return o.name === this.name;
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement("span");
    wrap.className = "md-img";
    const img = document.createElement("img");
    img.alt = "";
    img.draggable = false;
    img.addEventListener("load", () => view.requestMeasure());
    wrap.appendChild(img);
    const hooks = view.state.facet(imageHooks);
    const show = () =>
      void (hooks ? hooks.url(this.name) : Promise.resolve(null)).then((u) => {
        if (u) {
          wrap.classList.remove("md-img-missing");
          wrap.replaceChildren(img);
          img.src = u;
          return;
        }
        wrap.classList.add("md-img-missing");
        wrap.textContent = `图片缺失:${this.name}`;
        view.requestMeasure();
        hooks?.onMissing(show);
      });
    show();
    wrap.addEventListener("mousedown", (e) => {
      e.preventDefault();
      view.dispatch({ selection: { anchor: view.posAtDOM(wrap) }, userEvent: "select" });
      view.focus();
    });
    return wrap;
  }
  ignoreEvent() {
    return true;
  }
}

export const imageTheme = EditorView.theme({
  ".md-img": { display: "inline-block", maxWidth: "100%", verticalAlign: "top", cursor: "pointer" },
  ".md-img img": {
    display: "block",
    maxWidth: "100%",
    height: "auto",
    margin: "var(--space-1) 0",
    borderRadius: "var(--radius)",
  },
  ".md-img-missing": { color: "var(--color-faint)", fontSize: "var(--text-sm)" },
});
