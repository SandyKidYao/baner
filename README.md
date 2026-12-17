# 板儿(Baner)

一块超轻量的分块记事板。同页、无限、分块书写,支持图块、tab、按 tab 的 git 同步与端侧加密。数据就是你自己 git 仓库里的普通文件。

> 状态:MVP 开发中(macOS、Windows;iOS 可自己构建装到手机)。

![板儿的主界面](site/app-light.png)

## 特点

- **分块书写**:同一页一直往下写,`⌘↵` 新建块,`⌘A` 选中当前块。文本块按 Markdown 显示,所见与源码用 `⌘E` 切换;代码块带高亮和复制按钮,`⇧⌥F` 格式化;截图等图片可以直接 `⌘V` 粘贴进文本块,和块文件存在同一个文件夹。
- **图块**:`⌘D` 在页面里原地画图(Excalidraw),存成 `.excalidraw` 场景和 `.svg` 预览。
- **tab**:每个 tab 一个文件夹,可以单独决定同步与否、加密与否。
- **git 同步**:用 GitHub 登录,选一个你自己的仓库(只授权这一个),自动提交、合并、推送;有冲突不弹窗,冲突标记留在块里。
- **端侧加密**:加密 tab 的内容和名字在仓库里都是密文(age 格式),不用板儿也能用 `age` 命令行工具解开。
- **数据即文件**:文本块就是普通的 `.md` 文件,明文 tab 在 git 网页上直接能读。

## 下载

**macOS 11+**(Apple 芯片与 Intel 通用):[下载最新版 `.dmg`](https://github.com/SandyKidYao/baner/releases/latest/download/Baner_macOS_universal.dmg),把 Baner 拖进「应用程序」。这个版本是 ad-hoc 签名、没有公证,第一次打开时在「系统设置 → 隐私与安全性」里点「仍要打开」,或执行 `xattr -dr com.apple.quarantine /Applications/Baner.app`。

**Windows 10/11**(x64):[下载最新版安装包](https://github.com/SandyKidYao/baner/releases/latest/download/Baner_Windows_x64-setup.exe)运行,装在当前用户下,不需要管理员权限。安装包没有代码签名,SmartScreen 拦下时点「更多信息 → 仍要运行」。快捷键里的 `⌘` 对应 `Ctrl`、`⇧⌥` 对应 `Shift+Alt`。

应用会自动检查新版本(macOS 自 0.1.1 起,Windows 自 0.1.5 起),在「⚙ → 版本」里一键更新并重启。历史版本和更新说明在 [Releases](https://github.com/SandyKidYao/baner/releases)。

## 从源码跑起来

### macOS

需要 Node 22+、Rust stable、Xcode 命令行工具。先取得源码:

```bash
git clone https://github.com/SandyKidYao/baner.git && cd baner
```

然后:

```bash
npm install                    # 1. 安装依赖(同时启用提交前钩子)
npm run tauri dev              # 2. 启动开发版
```

自己打正式版:`scripts/install-app.sh`(release 构建、ad-hoc 签名、不公证,装到 `/Applications/Baner.app`)。本机构建的应用不带隔离标记,可以直接打开。

### Windows

需要 Node 22+、Rust stable(MSVC 工具链,`rustup` 默认即是)、Visual Studio 生成工具里的「使用 C++ 的桌面开发」,以及 WebView2(Windows 10/11 一般已自带)。命令同上;`scripts/*.sh` 在 Git Bash 里运行。自己打安装包:`npm run tauri build`,产物在 `target/release/bundle/nsis/`。

### iOS(装到自己的 iPhone)

不需要付费的 Apple 开发者账号,用免费 Apple ID 经 USB 安装:

1. 在 macOS 上装好 Xcode,打开一次,在 Settings → Apple Accounts 里登录 Apple ID。另外需要 `brew install xcodegen` 和 `rustup target add aarch64-apple-ios`。
2. iPhone 用数据线连上 Mac,点「信任」,在「设置 → 隐私与安全性」里打开「开发者模式」。
3. 把 `src-tauri/gen/apple/project.yml` 里的 `DEVELOPMENT_TEAM` 换成自己的 Team ID,并在 `src-tauri/gen/apple/` 下运行 `xcodegen generate`。
4. 运行 `scripts/ios-deploy.sh`。第一次打开时,在「设置 → 通用 → VPN 与设备管理」里信任自己的开发者证书。

免费 Apple ID 签名的应用 7 天后打不开,重跑 `scripts/ios-deploy.sh` 即可续期(覆盖安装,数据保留)。iOS 上没有应用内更新,升级也是重新部署。手机上图块只读。

数据在 `~/Library/Application Support/dev.baner.app/`(Windows:`%APPDATA%\dev.baner.app\`):`data/` 是数据目录(可以作为 git 仓库同步),`secrets.json` 和 `config.json` 只留在本机。

## 性能对比

```bash
scripts/perf/measure.sh /Applications/Baner.app=Baner /Applications/Heynote.app=Heynote
```

两个应用交替冷启动,记录从 `open` 到窗口出现的时间,以及静置后所有相关进程的内存(footprint)。

## 检查与测试

```bash
scripts/check.sh               # 全部:格式、lint、类型、Rust 测试、Vitest、Playwright
scripts/check.sh --fast        # 只做格式、lint、类型(提交前钩子用)
```

## 目录

| 目录 | 内容 |
|---|---|
| `src/` | 界面层(React + TypeScript + CodeMirror 6) |
| `crates/baner-core/` | 核心逻辑(纯 Rust):存储、加密、git 同步、本机密钥文件 |
| `src-tauri/` | Tauri 外壳,只注册命令 |
| `tests/e2e/` | 浏览器内的界面冒烟测试(核心层命令被模拟) |
| `scripts/` | 检查、安装、发版、性能测量脚本 |

## 文档

- [架构](docs/tech/architecture.md)与[架构决策记录](docs/tech/adr/README.md)
- [体验设计规范](docs/design/design.md)
- [工程约定](docs/dev/conventions.md)
- 给 AI 协作者的说明:[AGENTS.md](AGENTS.md)

## 许可证

[MIT](LICENSE)
