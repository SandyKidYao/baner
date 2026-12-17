import { expect, type Page, test } from "@playwright/test";

const editor = (page: Page) => page.getByTestId("editor");
const line = (page: Page, n: number) => page.locator(".cm-line").nth(n);

// 1×1 的红色 PNG
const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

type MockDb = Record<string, { id: string; text: string }[]> & { __images?: Record<string, string> };
const db = (page: Page) =>
  page.evaluate(() => JSON.parse(localStorage.getItem("baner-mock-store") ?? "{}")) as Promise<MockDb>;

/** 模拟系统粘贴:剪贴板里是一张图片,可选再带一段文字 */
function paste(page: Page, opts: { text?: string; bytes?: number } = {}) {
  return page.evaluate(
    ({ b64, text, bytes }) => {
      const data = bytes ? new Uint8Array(bytes) : Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([data], "image.png", { type: "image/png" }));
      if (text) dt.setData("text/plain", text);
      const target = document.querySelector(".cm-content") as HTMLElement;
      target.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }),
      );
    },
    { b64: PNG_B64, ...opts },
  );
}

async function open(page: Page) {
  await page.goto("/");
  await editor(page).click();
}

test("粘贴截图:插入引用、存下图片,所见模式显示成图片;重启后仍在", async ({ page }) => {
  await open(page);
  await page.keyboard.type("看这张图");
  await paste(page);
  // 引用独占一行,光标落在它下面,图片立即显示
  await expect(line(page, 1).locator(".md-img img")).toHaveAttribute("src", /^blob:/);
  await expect(line(page, 0)).toHaveText("看这张图");

  await expect.poll(async () => Object.keys((await db(page)).__images ?? {}).length).toBe(1);
  const d = await db(page);
  const [key] = Object.keys(d.__images ?? {});
  const name = key.split("/")[1];
  expect(name).toMatch(/^[0-9a-z]+\.png$/);
  expect(d.__images?.[key]).toBe(PNG_B64);
  await expect
    .poll(async () =>
      Object.values(await db(page))
        .flat()
        .some((b) => b?.text?.includes(`![](${name})`)),
    )
    .toBe(true);

  await page.reload();
  await expect(page.locator(".md-img img")).toHaveAttribute("src", /^blob:/);
  // 光标进到图片那一行:显示原文,可以直接改
  await page.locator(".md-img").click();
  await expect(page.locator(".cm-line", { hasText: `![](${name})` })).toBeVisible();
  await expect(page.locator(".md-img")).toHaveCount(0);
});

test("剪贴板里同时有文字(如从表格复制):按文字粘贴", async ({ page }) => {
  await open(page);
  await paste(page, { text: "a\tb" });
  await expect(page.locator(".md-img")).toHaveCount(0);
  expect((await db(page)).__images).toBeUndefined();
});

test("超过 10 MB 的图片不粘贴,并提示", async ({ page }) => {
  await open(page);
  await paste(page, { bytes: 10 * 1024 * 1024 + 1 });
  await expect(page.getByRole("status")).toContainText("超过 10 MB");
  await expect(page.locator(".md-img")).toHaveCount(0);
});

test("源码模式只显示引用文字;缺失的图片显示提示", async ({ page }) => {
  await open(page);
  await page.keyboard.type("![](missing1.png)");
  await page.keyboard.press("Enter");
  await expect(page.locator(".md-img-missing")).toContainText("图片缺失");
  await page.locator(".ph").getByRole("button", { name: "源码" }).click();
  await expect(page.locator(".md-img")).toHaveCount(0);
  await expect(line(page, 0)).toHaveText("![](missing1.png)");
});

test("评审 #2:图片保存失败时保留原文,不留下失效的引用", async ({ page }) => {
  await open(page);
  await page.keyboard.type("原来的文字");
  await page.waitForTimeout(450);
  await page.evaluate(() => localStorage.setItem("baner-mock-save-image-error", "io: disk full"));
  await page.keyboard.press("Shift+Home"); // 选中这一行,粘贴会替换选区
  await paste(page);
  await expect(page.getByRole("status")).toContainText("图片保存失败");
  await page.waitForTimeout(450);
  await page.reload();
  await expect(line(page, 0)).toHaveText("原来的文字");
  await expect(page.locator(".md-img")).toHaveCount(0);
});

test("评审 #3:跨行的图片语法不让编辑器崩溃,原样显示", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await open(page);
  await page.keyboard.type("![第一行");
  await page.keyboard.press("Enter");
  await page.keyboard.type("第二行](x1.png)");
  await page.keyboard.press("Enter");
  await page.keyboard.type("正文");
  await expect(line(page, 2)).toHaveText("正文");
  await expect(line(page, 1)).toHaveText("第二行](x1.png)");
  expect(errors).toEqual([]);
});

test("评审 #5:同步只带回图片文件时,「图片缺失」变成图片", async ({ page }) => {
  await open(page);
  await page.keyboard.type("![](late1.png)");
  await page.keyboard.press("Enter");
  await expect(page.locator(".md-img-missing")).toBeVisible();
  await page.waitForTimeout(450);
  const tab = (await page.evaluate(
    () => JSON.parse(localStorage.getItem("baner-mock-store") ?? "{}").__tabs[0].id,
  )) as string;
  await page.evaluate(
    ([t, b64]) =>
      localStorage.setItem(
        "baner-mock-sync-incoming",
        JSON.stringify({ tabs: [], blocks: {}, images: { [`${t}/late1.png`]: b64 } }),
      ),
    [tab, PNG_B64],
  );
  await page.getByRole("button", { name: "同步与加密" }).click();
  const panel = page.getByRole("region", { name: "同步与加密" });
  await panel.getByRole("button", { name: "用 GitHub 登录" }).click();
  await panel.getByRole("list", { name: "仓库" }).getByRole("button", { name: "octo/baner-notes" }).click();
  await expect(page.locator(".md-img img")).toHaveAttribute("src", /^blob:/);
  await expect(page.locator(".md-img-missing")).toHaveCount(0);
});

const blockTexts = async (page: Page) =>
  Object.entries(await db(page))
    .filter(([k]) => !k.startsWith("__"))
    .flatMap(([, v]) => (v as { text: string }[]).map((b) => b.text));

test("复审 #1:落盘期间选中了别的文字,图片引用插在粘贴的位置,不覆盖新选区", async ({ page }) => {
  await open(page);
  await page.keyboard.type("原来的一整行");
  await page.evaluate(() => localStorage.setItem("baner-mock-save-image-delay", "600"));
  await paste(page); // 光标在行末
  await page.keyboard.press("Shift+Home"); // 落盘之前选中整行
  await expect(page.locator(".md-img img")).toHaveAttribute("src", /^blob:/);
  // 含引用的块保存排在图片写入(模拟 600ms)之后:等它存好再刷新
  await expect.poll(async () => (await blockTexts(page)).some((t) => t.includes("!["))).toBe(true);
  await page.reload();
  await expect(line(page, 0)).toHaveText("原来的一整行");
  await expect(page.locator(".md-img img")).toHaveCount(1);
});

test("复审 #3:粘贴后立刻切走 tab,落盘完成后引用照样写进块里", async ({ page }) => {
  await open(page);
  await page.keyboard.type("切走之前");
  await page.evaluate(() => localStorage.setItem("baner-mock-save-image-delay", "600"));
  await paste(page);
  await page.keyboard.press("ControlOrMeta+t");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(900); // 落盘在切走之后才完成
  await expect
    .poll(async () => (await blockTexts(page)).some((t) => /!\[\]\([0-9a-z]+\.png\)/.test(t)))
    .toBe(true);
  await page.keyboard.press("ControlOrMeta+1");
  await expect(page.locator(".md-img img")).toHaveAttribute("src", /^blob:/);
  await expect(line(page, 0)).toHaveText("切走之前");
});

test("三审 #1:落盘期间切走再切回 tab,新输入的文字不被旧编辑器的收尾覆盖", async ({ page }) => {
  await open(page);
  await page.keyboard.type("原文");
  await page.waitForTimeout(450); // 先让「原文」落盘,新旧编辑器操作的是同一个块
  await page.evaluate(() => localStorage.setItem("baner-mock-save-image-delay", "1200"));
  await paste(page);
  await page.keyboard.press("ControlOrMeta+t");
  await page.keyboard.press("Escape");
  await page.keyboard.press("ControlOrMeta+1"); // 图片还没写完就切回来
  await editor(page).click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type("新文字");
  await page.waitForTimeout(1800); // 自动保存 + 图片写完 + 旧编辑器收尾
  await page.reload();
  await expect(editor(page)).toContainText("新文字");
  await expect(page.locator(".md-img img")).toHaveCount(1);
});

test("三审 #2:同步等待期间切走 tab,收尾存好的图片引用不被再次覆盖", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "同步与加密" }).click();
  const panel = page.getByRole("region", { name: "同步与加密" });
  await panel.getByRole("button", { name: "用 GitHub 登录" }).click();
  await panel.getByRole("list", { name: "仓库" }).getByRole("button", { name: "octo/baner-notes" }).click();
  await expect(page.getByRole("button", { name: /已同步/ })).toBeVisible();
  await page.getByRole("button", { name: "关闭" }).click();
  await editor(page).click();
  await page.keyboard.type("原文");
  await page.evaluate(() => localStorage.setItem("baner-mock-save-image-delay", "800"));
  await paste(page);
  await page
    .getByRole("button", { name: /已同步|同步/ })
    .first()
    .click();
  await page.keyboard.press("ControlOrMeta+t");
  await page.waitForTimeout(1500);
  expect((await blockTexts(page)).some((t) => /原文\n!\[\]\([0-9a-z]+\.png\)/.test(t))).toBe(true);
});

test("三审 #4:选中文字粘贴图片后接着输入,不会把图片替换掉", async ({ page }) => {
  await open(page);
  await page.keyboard.type("要被替换的字");
  await page.keyboard.press("Shift+Home");
  await paste(page);
  await expect(page.locator(".md-img img")).toHaveAttribute("src", /^blob:/);
  await page.keyboard.type("图片说明");
  await page.waitForTimeout(450);
  await page.reload();
  await expect(page.locator(".md-img img")).toHaveCount(1);
  await expect(editor(page)).toContainText("图片说明");
  await expect(editor(page)).not.toContainText("要被替换的字");
});

test("四审:图片还在写时删除 tab,之后不会再写回这个 tab", async ({ page }) => {
  await page.goto("/");
  const rail = page.getByRole("navigation", { name: "tab" });
  await rail.getByRole("button", { name: "新 tab" }).click();
  await page.getByLabel("tab 名称").press("Enter");
  const doomed = (await page.evaluate(
    () => JSON.parse(localStorage.getItem("baner-mock-store") ?? "{}").__tabs[1].id,
  )) as string;
  await editor(page).click();
  await page.keyboard.type("要删的 tab");
  await page.evaluate(() => localStorage.setItem("baner-mock-save-image-delay", "800"));
  await paste(page);
  await rail.locator(".tab").nth(0).click(); // 切走,旧编辑器的写入还在队列里
  await rail.locator(".tab").nth(1).click({ button: "right" });
  await page.getByRole("menu").getByRole("menuitem", { name: "删除" }).click();
  await page.getByRole("menu").getByRole("menuitem", { name: "再按一次确认删除" }).click();
  await expect(rail.locator(".tab")).toHaveCount(1);
  await page.waitForTimeout(1200); // 图片写完
  const d = await db(page);
  expect(d[doomed] ?? []).toEqual([]);
  expect(Object.keys(d.__images ?? {}).filter((k) => k.startsWith(`${doomed}/`))).toEqual([]);
});
