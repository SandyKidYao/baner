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
