import { describe, expect, it } from "vitest";
import { imageExt, imageInsert, isLocalImage } from "./images";

describe("粘贴图片", () => {
  it("只接受 png / jpeg / gif / webp", () => {
    expect(imageExt("image/png")).toBe("png");
    expect(imageExt("image/jpeg")).toBe("jpg");
    expect(imageExt("image/webp")).toBe("webp");
    expect(imageExt("image/svg+xml")).toBeNull();
    expect(imageExt("text/plain")).toBeNull();
  });

  it("引用独占一行,光标落到下面的新行", () => {
    expect(imageInsert(0, ["a1.png"])).toBe("![](a1.png)\n");
    // 光标前有文字:先换行
    expect(imageInsert(3, ["a1.png", "b2.jpg"])).toBe("\n![](a1.png)\n![](b2.jpg)\n");
  });
});

describe("哪些引用显示成图片", () => {
  it("只认本 tab 文件夹里 Baner 存的图片名", () => {
    expect(isLocalImage("k3x9q2.png")).toBe(true);
    expect(isLocalImage("k3x9q2.jpeg")).toBe(true);
    expect(isLocalImage("https://example.com/a.png")).toBe(false);
    expect(isLocalImage("../other/a.png")).toBe(false);
    expect(isLocalImage("a.svg")).toBe(false);
  });
});
