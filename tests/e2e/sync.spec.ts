import { expect, type Page, test } from "@playwright/test";

const openSettings = (page: Page) => page.getByRole("button", { name: "同步与加密" }).click();
const panel = (page: Page) => page.getByRole("region", { name: "同步与加密" });

/** 用 GitHub 登录(模拟的 Device Flow)并选择仓库 */
async function loginAndPick(page: Page, repo = "octo/baner-notes") {
  await openSettings(page);
  await panel(page).getByRole("button", { name: "用 GitHub 登录" }).click();
  await panel(page).getByRole("list", { name: "仓库" }).getByRole("button", { name: repo }).click();
}

test("U7:未配置时不显示同步符号;用 GitHub 登录并选择仓库后开始同步", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".sync-btn")).toHaveCount(0);
  // 先停在「等待授权」,免得机器慢时还没点到按钮,模拟的授权就已经完成
  await page.evaluate(() => localStorage.setItem("baner-mock-github-poll", "pending"));
  await openSettings(page);
  await panel(page).getByRole("button", { name: "用 GitHub 登录" }).click();

  // 显示验证码;点按钮打开 GitHub 的验证码页面
  await expect(panel(page).getByLabel("验证码", { exact: true })).toHaveText("WDJB-MJHT");
  await panel(page).getByRole("button", { name: "复制验证码并打开 GitHub" }).click();
  expect(await page.evaluate(() => localStorage.getItem("baner-mock-opened"))).toBe('["device"]');
  await page.evaluate(() => localStorage.removeItem("baner-mock-github-poll")); // 用户在 GitHub 上授权

  // 授权完成后列出仓库
  const repos = panel(page).getByRole("list", { name: "仓库" });
  await expect(repos.getByRole("button")).toHaveText(["octo/baner-notes", "octo/blog"]);
  await expect(panel(page).getByText("@octo")).toBeVisible();
  await expect(page.locator(".sync-btn")).toHaveCount(0); // 还没选仓库

  await repos.getByRole("button", { name: "octo/baner-notes" }).click();
  await expect(panel(page).locator(".gh-current")).toContainText("octo/baner-notes");
  await expect(page.getByRole("button", { name: /已同步/ })).toBeVisible();
  expect(await page.evaluate(() => Number(localStorage.getItem("baner-mock-sync-count")))).toBeGreaterThan(0);
});

test("U7:换仓库、退出登录", async ({ page }) => {
  await page.goto("/");
  await loginAndPick(page);
  await panel(page).getByRole("button", { name: "换仓库" }).click();
  await expect(panel(page).getByText("换仓库后,本机的笔记会合并进新仓库")).toBeVisible();
  await panel(page).getByRole("list", { name: "仓库" }).getByRole("button", { name: "octo/blog" }).click();
  await expect(panel(page).locator(".gh-current")).toContainText("octo/blog");

  await panel(page).getByRole("button", { name: "退出登录" }).click();
  await expect(panel(page).getByRole("button", { name: "用 GitHub 登录" })).toBeVisible();
  await expect(panel(page).getByText("已选仓库 octo/blog,登录后继续同步")).toBeVisible();
  await expect(page.locator(".sync-btn")).toHaveCount(0);
});

test("U7:还没授权仓库时引导去安装 App,也可以新建私有仓库", async ({ page }) => {
  await page.goto("/");
  await page.evaluate(() =>
    localStorage.setItem("baner-mock-github-repos", JSON.stringify({ installed: false, repos: [] })),
  );
  await openSettings(page);
  await panel(page).getByRole("button", { name: "用 GitHub 登录" }).click();
  await expect(panel(page).getByText("还没有仓库授权给 Baner")).toBeVisible();
  await panel(page).getByRole("button", { name: "授权仓库" }).click();
  await panel(page).getByRole("button", { name: "新建私有仓库" }).click();
  expect(await page.evaluate(() => localStorage.getItem("baner-mock-opened"))).toBe('["install","newRepo"]');
  await expect(panel(page).getByText("在 GitHub 上建好后")).toBeVisible();

  // 用户在浏览器里授权后回到应用:窗口获得焦点时刷新列表
  await page.evaluate(() => {
    localStorage.setItem(
      "baner-mock-github-repos",
      JSON.stringify({
        installed: true,
        repos: [{ fullName: "octo/baner-notes", private: true, pushedAt: null }],
      }),
    );
    window.dispatchEvent(new Event("focus"));
  });
  await expect(panel(page).getByRole("list", { name: "仓库" }).getByRole("button")).toHaveText([
    "octo/baner-notes",
  ]);
});

test("U7:验证码旁的按钮复制验证码", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/");
  await page.evaluate(() => localStorage.setItem("baner-mock-github-poll", "pending"));
  await openSettings(page);
  await panel(page).getByRole("button", { name: "用 GitHub 登录" }).click();
  const copy = panel(page).getByRole("button", { name: "复制验证码", exact: true });
  await copy.click();
  await expect(copy).toHaveAttribute("title", "已复制"); // 图标变成 ✓
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("WDJB-MJHT");
  await expect(copy).toHaveAttribute("title", "复制验证码"); // 稍后恢复
});

test("U7:验证码过期后可以重新获取", async ({ page }) => {
  await page.goto("/");
  await page.evaluate(() => localStorage.setItem("baner-mock-github-poll", "expired"));
  await openSettings(page);
  await panel(page).getByRole("button", { name: "用 GitHub 登录" }).click();
  await expect(panel(page).getByText("验证码已过期")).toBeVisible();
  await page.evaluate(() => localStorage.removeItem("baner-mock-github-poll"));
  await panel(page).getByRole("button", { name: "重新获取验证码" }).click();
  await expect(panel(page).getByRole("list", { name: "仓库" })).toBeVisible();
});

test("U7:按 tab 打开同步,重启后保持(首次启动建的「工作」默认不同步)", async ({ page }) => {
  await page.goto("/");
  await openSettings(page);
  const tog = panel(page).getByRole("button", { name: "同步「工作」" });
  await expect(tog).toHaveAttribute("aria-pressed", "false");
  await tog.click();
  await expect(tog).toHaveAttribute("aria-pressed", "true");
  await page.reload();
  await openSettings(page);
  await expect(panel(page).getByRole("button", { name: "同步「工作」" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
});

/** 已登录、已选仓库,同步会以 err 失败;时钟由测试推进 */
async function configuredWithError(page: Page, err: string) {
  await page.clock.install();
  await page.goto("/");
  await page.evaluate((err) => {
    localStorage.setItem("baner-mock-sync-error", err);
    localStorage.setItem(
      "baner-mock-store",
      JSON.stringify({
        __sync: {
          remoteUrl: "https://github.com/octo/notes.git",
          githubLogin: "octo",
          unsyncedTabs: [],
          hasToken: true,
        },
      }),
    );
  }, err);
  await page.reload();
  await page.clock.runFor(1000);
  return () => page.evaluate(() => Number(localStorage.getItem("baner-mock-sync-count")));
}

test("U8:同步失败时显示 ✕,点开看到原因并可以重试", async ({ page }) => {
  await page.goto("/");
  await page.evaluate(() => localStorage.setItem("baner-mock-sync-error", "git: index is locked"));
  await loginAndPick(page);

  const btn = page.getByRole("button", { name: /同步失败/ });
  await expect(btn).toBeVisible();
  await btn.click();
  await expect(page.getByRole("alert")).toContainText("git: index is locked");

  await page.evaluate(() => localStorage.removeItem("baner-mock-sync-error"));
  await page.getByRole("alert").getByRole("button", { name: "重试" }).click();
  await expect(page.getByRole("button", { name: /已同步/ })).toBeVisible();
});

test("U8:授权失效时暂停自动同步,引导重新登录", async ({ page }) => {
  const count = await configuredWithError(page, "auth: remote rejected the credentials");
  const btn = page.getByRole("button", { name: /同步失败:GitHub 授权失效/ });
  await expect(btn).toBeVisible();
  const before = await count();

  // 编辑、切回窗口、定时拉取都不再触发同步
  await page.getByTestId("editor").click();
  await page.keyboard.type("离线写的");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.clock.runFor(6 * 60_000);
  expect(await count()).toBe(before);

  // 弹出层的「重新登录」打开设置面板,不用先退出就能重新登录
  await btn.click();
  await expect(page.getByRole("alert")).toContainText("GitHub 授权失效,请重新登录");
  await page.getByRole("alert").getByRole("button", { name: "重新登录" }).click();
  await expect(panel(page).getByText("GitHub 授权已失效,重新登录后继续同步。")).toBeVisible();
  await page.evaluate(() => localStorage.removeItem("baner-mock-sync-error"));
  await panel(page).getByRole("button", { name: "重新登录" }).click();
  await page.clock.runFor(30_000); // 轮询授权结果
  await expect(page.getByRole("button", { name: /已同步/ })).toBeVisible();
  await expect(panel(page).getByText("GitHub 授权已失效")).toHaveCount(0);
});

test("U8:网络不通时安静地显示,逐步拉长间隔自动重试,网络恢复立即同步", async ({ page }) => {
  const count = await configuredWithError(
    page,
    "network: failed to connect to github.com: Operation timed out",
  );
  const btn = page.getByRole("button", { name: /网络不通,稍后自动重试/ });
  await expect(btn).toBeVisible();
  await expect(btn).toHaveClass(/offline/);
  await expect(page.getByRole("button", { name: /同步失败/ })).toHaveCount(0);
  const before = await count();

  // 30 秒内切回窗口不触发同步,到点自动重试一次
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.clock.runFor(25_000);
  expect(await count()).toBe(before);
  await page.clock.runFor(6_000);
  await expect.poll(count).toBe(before + 1);
  // 第二次失败后等 60 秒
  await page.clock.runFor(50_000);
  expect(await count()).toBe(before + 1);

  // 网络恢复:立即同步
  await page.evaluate(() => {
    localStorage.removeItem("baner-mock-sync-error");
    window.dispatchEvent(new Event("online"));
  });
  await page.clock.runFor(500);
  await expect(page.getByRole("button", { name: /已同步/ })).toBeVisible();
});

test("冲突标记所在的块显示冲突样式", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("editor").click();
  await page.keyboard.type("<<<<<<< 本机\na\n=======\nb\n>>>>>>> 远端");
  await expect(page.locator(".blk-conflict").first()).toBeVisible();
});

async function configureWithIncoming(page: Page) {
  await page.evaluate(() =>
    localStorage.setItem(
      "baner-mock-sync-incoming",
      JSON.stringify({
        tabs: [{ id: "remote1", name: "需求池", glyph: "需", key: "a5" }],
        blocks: { remote1: [{ id: "rb1", key: "a0", text: "来自另一台设备" }] },
      }),
    ),
  );
  await loginAndPick(page);
}

test("新设备首次同步:自动建的空「工作」tab 被远端内容取代", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".strip .tab .tab-g")).toHaveText(["工"]);
  await configureWithIncoming(page);
  await expect(page.locator(".strip .tab .tab-g")).toHaveText(["需"]);
  await page.getByRole("button", { name: "关闭" }).click();
  await expect(page.locator(".cm-line.blk-first").first()).toHaveText("来自另一台设备");
});

test("占位 tab 里写过内容就保留", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("editor").click();
  await page.keyboard.type("我自己的内容");
  await page.waitForTimeout(450);
  await configureWithIncoming(page);
  await expect(page.locator(".strip .tab .tab-g")).toHaveText(["工", "需"]);
});

test("删除的 tab 经同步恢复后,同一窗口里新写的内容仍能保存", async ({ page }) => {
  const tab = { id: "t1", name: "笔记", glyph: "笔", key: "a0" };
  await page.addInitScript((tab) => {
    localStorage.setItem(
      "baner-mock-store",
      JSON.stringify({
        __sync: { remoteUrl: "https://github.com/octo/notes.git", hasToken: true, unsyncedTabs: [] },
        __tabs: [tab, { id: "t2", name: "工作", glyph: "工", key: "a1" }],
      }),
    );
  }, tab);
  await page.goto("/");
  const sync = page.getByRole("button", { name: /已同步/ });
  await expect(sync).toBeVisible();
  const notes = page.locator(".strip .tab", { hasText: "笔记" });
  await notes.click({ button: "right" });
  await page.getByRole("menuitem", { name: "删除", exact: true }).click();
  await page.getByRole("menuitem", { name: "再按一次确认删除" }).click();
  await expect(notes).toHaveCount(0);

  // 另一台设备修改了这个 tab,合并保留修改的一边,tab id 不变。
  await page.evaluate((tab) => {
    localStorage.setItem(
      "baner-mock-sync-incoming",
      JSON.stringify({ tabs: [tab], blocks: { t1: [{ id: "b1", key: "a0", text: "远端" }] } }),
    );
  }, tab);
  await sync.click();
  await notes.click();
  const editor = page.getByTestId("editor");
  await expect(editor).toContainText("远端");
  await editor.click();
  await page.keyboard.press("End");
  await page.keyboard.type("和本机");
  await expect(editor).toContainText("远端和本机");
  await page.locator(".strip .tab", { hasText: "工作" }).click();
  await expect(editor).not.toContainText("远端");
  await notes.click();
  await expect(editor).toContainText("远端和本机");
});

test("新设备首次同步时跳过还没用过的占位 tab;写了内容之后就同步它", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".strip .tab .tab-g")).toHaveText(["工"]);
  const ph = await page.evaluate(() => localStorage.getItem("baner.placeholderTab"));
  expect(ph).toBeTruthy();
  await loginAndPick(page);
  await expect(page.getByRole("button", { name: /已同步/ })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("baner-mock-sync-skip"))).toBe(JSON.stringify([ph]));

  await page.getByRole("button", { name: "关闭" }).click();
  await page.getByTestId("editor").click();
  await page.keyboard.type("我的第一条");
  await page.waitForTimeout(450);
  await page.getByRole("button", { name: /已同步/ }).click();
  await expect.poll(() => page.evaluate(() => localStorage.getItem("baner-mock-sync-skip"))).toBe("[]");
});

test("新建、改名 tab 后会自动安排同步", async ({ page }) => {
  await page.clock.install();
  await page.goto("/");
  await page.evaluate(() =>
    localStorage.setItem(
      "baner-mock-store",
      JSON.stringify({
        __sync: {
          remoteUrl: "https://github.com/octo/notes.git",
          githubLogin: "octo",
          unsyncedTabs: [],
          hasToken: true,
        },
      }),
    ),
  );
  await page.reload();
  await page.clock.runFor(1000);
  await expect(page.getByRole("button", { name: /已同步/ })).toBeVisible();
  const count = () => page.evaluate(() => Number(localStorage.getItem("baner-mock-sync-count")));
  const before = await count();

  await page.getByRole("button", { name: "新 tab" }).click();
  await page.keyboard.type("想法");
  await page.keyboard.press("Enter");
  await expect(page.locator(".strip .tab")).toHaveCount(2);
  await page.clock.runFor(9000);
  expect(await count()).toBe(before); // 停手 10 秒后才同步
  await page.clock.runFor(2000);
  await expect.poll(count).toBe(before + 1);
});

test("已登录的新设备启动时自动同步:也会跳过刚建好的占位 tab", async ({ page }) => {
  await page.goto("/");
  await page.evaluate(() => {
    localStorage.clear();
    localStorage.setItem("baner-mock-save-tab-delay", "300");
    localStorage.setItem(
      "baner-mock-store",
      JSON.stringify({
        __sync: {
          remoteUrl: "https://github.com/octo/notes.git",
          githubLogin: "octo",
          unsyncedTabs: [],
          hasToken: true,
        },
      }),
    );
  });
  await page.reload();
  await expect(page.getByRole("button", { name: /已同步/ })).toBeVisible();
  const ph = await page.evaluate(() => localStorage.getItem("baner.placeholderTab"));
  expect(ph).toBeTruthy();
  expect(await page.evaluate(() => localStorage.getItem("baner-mock-sync-skip"))).toBe(JSON.stringify([ph]));
});

test("同步记录:显示上次同步的时间和每次同步的结果;同步按钮提示上次同步时间", async ({ page }) => {
  await page.goto("/");
  await openSettings(page);
  await expect(panel(page).getByRole("heading", { name: "同步记录" })).toHaveCount(0); // 没配置时不显示
  await panel(page).getByRole("button", { name: "用 GitHub 登录" }).click();
  await panel(page)
    .getByRole("list", { name: "仓库" })
    .getByRole("button", { name: "octo/baner-notes" })
    .click();

  const log = panel(page).getByRole("list", { name: "同步记录" });
  await expect(log.getByRole("listitem")).toHaveText([/^\d\d:\d\d✓ ↑ 推送$/]);
  await expect(panel(page).locator(".sync-last")).toHaveText(/^上次同步 \d\d:\d\d$/);
  await expect(page.getByRole("button", { name: /^已同步 \d\d:\d\d,点击立即同步$/ })).toBeVisible();

  // 连续的「没有变化」合并成一条
  await page.evaluate(() => localStorage.setItem("baner-mock-sync-noop", "1"));
  for (let i = 0; i < 2; i++) {
    await page.getByRole("button", { name: /已同步/ }).click();
    await expect(log.getByRole("listitem").first()).toContainText(i === 0 ? "✓ 无变化" : "✓ 无变化 ×2");
  }

  // 失败的记录显示原因;「上次同步」仍是最近一次成功的时间
  await page.evaluate(() =>
    localStorage.setItem("baner-mock-sync-error", "auth: remote rejected the credentials"),
  );
  await page.getByRole("button", { name: /已同步/ }).click();
  await expect(log.getByRole("listitem").first()).toContainText("✕ GitHub 授权失效,请重新登录");
  await expect(log.getByRole("listitem")).toHaveCount(3);
  await expect(panel(page).locator(".sync-last")).toHaveText(/^上次同步 \d\d:\d\d$/);
});

test("同步记录:远端带来的变化显示 tab 名", async ({ page }) => {
  await page.goto("/");
  await configureWithIncoming(page);
  await expect(
    panel(page).getByRole("list", { name: "同步记录" }).getByRole("listitem").first(),
  ).toContainText("✓ ↓ 需求池 · ↑ 推送");
});
