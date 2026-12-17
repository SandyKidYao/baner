//! Tauri 外壳:只注册命令,逻辑全部交给 baner-core。

use baner_core::config::{ConfigStore, SyncConfig};
use baner_core::crypto::{self, FileKey};
use baner_core::github::{self, Https, Page, Poll, RepoList, Token};
use baner_core::secrets::SecretStore;
use baner_core::storage::{Block, Drawing, Store, TabMeta};
use baner_core::sync::history::{SyncEntry, SyncHistory};
use baner_core::sync::{self, Author, Credentials, Detect, SyncReport};
use serde::Serialize;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::{Manager, State};
use tauri_plugin_opener::OpenerExt;
#[cfg(desktop)]
use tauri_plugin_updater::{Update, UpdaterExt};

struct AppState {
    store: Arc<Mutex<Store>>,
    data_dir: PathBuf,
    secrets: Arc<SecretStore>,
    config: Arc<ConfigStore>,
    /// 最近的同步记录(本机,不进仓库)
    history: SyncHistory,
    /// 同一时间只跑一次同步
    sync_lock: Arc<Mutex<()>>,
    http: Arc<Https>,
    /// 进行中的 GitHub 登录:device code 只留在这里,不交给界面
    login: Arc<Mutex<Option<String>>>,
    /// 检查到、还没安装的新版本
    #[cfg(desktop)]
    update: Mutex<Option<Update>>,
}

const TOKEN: &str = "git-token";
const FILE_KEY: &str = "file-key";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CryptoStatus {
    /// 本机已有文件钥匙
    configured: bool,
    /// 仓库里已有 identity.age(另一台设备设置过主密钥)
    repo_has_identity: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SyncStatus {
    detect: Detect,
    config: SyncConfig,
    has_token: bool,
}

type CmdResult<T> = Result<T, baner_core::Error>;

#[tauri::command]
fn load_blocks(state: State<AppState>, tab: String) -> CmdResult<Vec<Block>> {
    state.store.lock().unwrap().list_blocks(&tab)
}

#[tauri::command]
fn save_block(state: State<AppState>, tab: String, block: Block) -> CmdResult<bool> {
    state.store.lock().unwrap().save_block(&tab, &block)
}

#[tauri::command]
fn delete_block(state: State<AppState>, tab: String, id: String, key: String) -> CmdResult<()> {
    state.store.lock().unwrap().delete_block(&tab, &id, &key)
}

#[tauri::command]
fn load_drawing(
    state: State<AppState>,
    tab: String,
    id: String,
    key: String,
) -> CmdResult<Option<Drawing>> {
    state.store.lock().unwrap().load_drawing(&tab, &id, &key)
}

#[tauri::command]
fn save_drawing(
    state: State<AppState>,
    tab: String,
    id: String,
    key: String,
    drawing: Drawing,
) -> CmdResult<bool> {
    state
        .store
        .lock()
        .unwrap()
        .save_drawing(&tab, &id, &key, &drawing)
}

/// 图片字节不走 JSON(ADR-0011):请求体是原始字节,tab 和图片名放在请求头里。
fn image_header<'a>(request: &'a tauri::ipc::Request, name: &str) -> CmdResult<&'a str> {
    request
        .headers()
        .get(name)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| baner_core::Error::InvalidName(format!("missing header {name}")))
}

#[tauri::command]
fn save_image(state: State<AppState>, request: tauri::ipc::Request) -> CmdResult<()> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err(baner_core::Error::InvalidName(
            "image body must be raw bytes".into(),
        ));
    };
    let tab = image_header(&request, "baner-tab")?;
    let name = image_header(&request, "baner-name")?;
    state.store.lock().unwrap().save_image(tab, name, bytes)
}

/// 返回原始字节;图片不存在时返回空内容,界面显示为缺失
#[tauri::command]
fn load_image(
    state: State<AppState>,
    tab: String,
    name: String,
) -> CmdResult<tauri::ipc::Response> {
    let bytes = state.store.lock().unwrap().load_image(&tab, &name)?;
    Ok(tauri::ipc::Response::new(bytes.unwrap_or_default()))
}

#[tauri::command]
fn list_tabs(state: State<AppState>) -> CmdResult<Vec<TabMeta>> {
    state.store.lock().unwrap().list_tabs()
}

#[tauri::command]
fn save_tab(state: State<AppState>, tab: TabMeta) -> CmdResult<()> {
    state.store.lock().unwrap().save_tab(&tab)
}

/// 新建 tab:默认不同步。先记进本机配置再写文件,同步不会在两步之间把它推上去。
#[tauri::command]
fn create_tab(state: State<AppState>, tab: TabMeta) -> CmdResult<SyncConfig> {
    let mut c = state.config.load()?;
    c.set_tab_synced(&tab.id, false);
    state.config.save(&c)?;
    state.store.lock().unwrap().save_tab(&tab)?;
    Ok(c)
}

#[tauri::command]
fn delete_tab(state: State<AppState>, id: String) -> CmdResult<()> {
    state.store.lock().unwrap().delete_tab(&id)?;
    // 文件夹已删掉,不同步的名单里也不用再留着它
    let mut c = state.config.load()?;
    if !c.is_tab_synced(&id) {
        c.set_tab_synced(&id, true);
        state.config.save(&c)?;
    }
    Ok(())
}

#[tauri::command]
fn sync_status(state: State<AppState>) -> CmdResult<SyncStatus> {
    Ok(SyncStatus {
        detect: sync::detect(&state.data_dir),
        config: state.config.load()?,
        has_token: state.secrets.get(TOKEN)?.is_some(),
    })
}

/// 界面拿到的验证码(不含 device code)
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LoginCode {
    user_code: String,
    /// 秒
    interval: u64,
    expires_in: u64,
}

#[derive(Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
enum LoginPoll {
    Pending,
    SlowDown { interval: u64 },
    Expired,
    Denied,
    Done { status: SyncStatus },
}

/// 网络请求放到后台线程,不阻塞界面。
async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> CmdResult<T> + Send + 'static,
) -> CmdResult<T> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| baner_core::Error::Github(e.to_string()))?
}

/// GitHub 登录第一步:申请验证码。
#[tauri::command]
async fn github_login_start(state: State<'_, AppState>) -> CmdResult<LoginCode> {
    let http = state.http.clone();
    let code = blocking(move || github::start_login(http.as_ref())).await?;
    *state.login.lock().unwrap() = Some(code.device_code);
    Ok(LoginCode {
        user_code: code.user_code,
        interval: code.interval,
        expires_in: code.expires_in,
    })
}

/// GitHub 登录第二步:界面按间隔调用,直到授权完成、过期或被拒绝。
#[tauri::command]
async fn github_login_poll(state: State<'_, AppState>) -> CmdResult<LoginPoll> {
    let device = state
        .login
        .lock()
        .unwrap()
        .clone()
        .ok_or_else(|| baner_core::Error::Github("no login in progress".into()))?;
    let http = state.http.clone();
    let poll = blocking(move || github::poll_login(http.as_ref(), &device)).await?;
    let token = match poll {
        Poll::Pending => return Ok(LoginPoll::Pending),
        Poll::SlowDown(interval) => return Ok(LoginPoll::SlowDown { interval }),
        Poll::Expired | Poll::Denied => {
            *state.login.lock().unwrap() = None;
            return Ok(if matches!(poll, Poll::Expired) {
                LoginPoll::Expired
            } else {
                LoginPoll::Denied
            });
        }
        Poll::Done(t) => t,
    };
    *state.login.lock().unwrap() = None;
    let http = state.http.clone();
    let t = token.clone();
    let user = blocking(move || github::current_user(http.as_ref(), &t)).await?;
    state.secrets.set(TOKEN, token.expose())?;
    let mut c = state.config.load()?;
    c.github_login = Some(user.login);
    c.github_id = Some(user.id);
    state.config.save(&c)?;
    Ok(LoginPoll::Done {
        status: sync_status(state)?,
    })
}

/// 退出登录:删除本机 token,保留仓库选择(再次登录后接着用)。
#[tauri::command]
fn github_logout(state: State<AppState>) -> CmdResult<SyncStatus> {
    *state.login.lock().unwrap() = None;
    state.secrets.delete(TOKEN)?;
    let mut c = state.config.load()?;
    c.github_login = None;
    c.github_id = None;
    state.config.save(&c)?;
    sync_status(state)
}

/// 用户授权给 Baner 的仓库。
#[tauri::command]
async fn github_repos(state: State<'_, AppState>) -> CmdResult<RepoList> {
    let token = state
        .secrets
        .get(TOKEN)?
        .map(Token::new)
        .ok_or_else(|| baner_core::Error::Github("unauthorized".into()))?;
    let http = state.http.clone();
    blocking(move || github::list_repos(http.as_ref(), &token)).await
}

/// 在浏览器里打开 GitHub 的某个页面。地址由核心层给出,界面不能指定任意网址。
#[tauri::command]
fn github_open(app: tauri::AppHandle, page: Page) -> CmdResult<()> {
    app.opener()
        .open_url(github::page_url(page), None::<&str>)
        .map_err(|e| baner_core::Error::Github(e.to_string()))
}

/// 选定同步用的仓库(`owner/repo`)。首次会初始化本地仓库。
#[tauri::command]
fn sync_use_repo(state: State<AppState>, full_name: String) -> CmdResult<SyncStatus> {
    let url = github::remote_url(&full_name)?;
    sync::configure(&state.data_dir, &url)?;
    let mut c = state.config.load()?;
    c.remote_url = Some(url);
    state.config.save(&c)?;
    sync_status(state)
}

#[tauri::command]
fn set_tab_synced(state: State<AppState>, id: String, synced: bool) -> CmdResult<SyncConfig> {
    let mut c = state.config.load()?;
    c.set_tab_synced(&id, synced);
    state.config.save(&c)?;
    Ok(c)
}

/// 访问远端的身份:GitHub 登录得到的 token,提交作者用 GitHub 账号。
fn credentials(state: &AppState) -> CmdResult<Credentials> {
    let cfg = state.config.load()?;
    let author = match (cfg.github_login, cfg.github_id) {
        (Some(login), Some(id)) => {
            let email = github::User {
                login: login.clone(),
                id,
            }
            .noreply_email();
            Some(Author { name: login, email })
        }
        _ => None,
    };
    Ok(Credentials {
        username: Some("x-access-token".into()),
        token: state.secrets.get(TOKEN)?,
        author,
    })
}

/// `skip`:界面请求这次临时跳过的 tab(还没用过的占位 tab)。只有本机确实没有任何块时才跳过,
/// 免得新设备首次同步时把空的「工作」tab 推进仓库。
#[tauri::command]
async fn sync_now(state: State<'_, AppState>, skip: Vec<String>) -> CmdResult<SyncReport> {
    let result = run_sync(&state, skip).await;
    let at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64);
    let entry = match &result {
        Ok(r) => SyncEntry::ok(at, r),
        Err(e) => SyncEntry::failed(at, e),
    };
    // 记录只是给人看的,写不进去也不影响同步结果
    let _ = state.history.record(entry);
    result
}

/// 最近的同步记录,新的在前。
#[tauri::command]
fn sync_history(state: State<AppState>) -> Vec<SyncEntry> {
    state.history.list()
}

async fn run_sync(state: &AppState, skip: Vec<String>) -> CmdResult<SyncReport> {
    let dir = state.data_dir.clone();
    let mut cfg = state.config.load()?;
    {
        let store = state.store.lock().unwrap();
        for id in skip {
            let empty = store.list_blocks(&id).is_ok_and(|b| b.is_empty());
            if empty && !cfg.unsynced_tabs.contains(&id) {
                cfg.unsynced_tabs.push(id);
            }
        }
    }
    let creds = credentials(state)?;
    let lock = state.sync_lock.clone();
    let store = state.store.clone();
    let secrets = state.secrets.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock.lock().unwrap();
        // 以本机配置为准对齐 git 远端(比如数据目录的 .git 被删掉重建过),避免「已选仓库却同步不了」
        if let Some(url) = &cfg.remote_url {
            sync::configure(&dir, url)?;
        }
        let mut report = sync::sync(&dir, &cfg.unsynced_tabs, &creds)?;
        if report.key_reset {
            // 本机的钥匙没用过,已换成仓库里的 identity.age:清掉旧钥匙,让用户输入主密钥
            secrets.delete(FILE_KEY)?;
            store.lock().unwrap().set_key(None);
        }
        // 合并可能把明文文件带进加密 tab(另一台设备开启加密前的修改),立即加密掉
        let fixed = store.lock().unwrap().enforce_encryption()?;
        if !fixed.is_empty() {
            report.changed_tabs.extend(fixed);
            report.changed_tabs.sort();
            report.changed_tabs.dedup();
        }
        Ok(report)
    })
    .await
    .map_err(|e| baner_core::Error::Git(e.to_string()))?
}

#[tauri::command]
fn crypto_status(state: State<AppState>) -> CmdResult<CryptoStatus> {
    Ok(CryptoStatus {
        configured: state.store.lock().unwrap().has_key(),
        repo_has_identity: state.data_dir.join(crypto::IDENTITY_FILE).exists(),
    })
}

/// 设置或输入主密钥。已选仓库而本机还没有 identity.age 时,先从仓库取来,
/// 避免新设备在第一次同步前生成另一把钥匙(见 crypto::setup)。
#[tauri::command]
async fn crypto_setup(state: State<'_, AppState>, passphrase: String) -> CmdResult<CryptoStatus> {
    let dir = state.data_dir.clone();
    let has_remote = state.config.load()?.remote_url.is_some();
    let creds = credentials(&state)?;
    let lock = state.sync_lock.clone();
    // 网络请求和 scrypt(约 1 秒)都放到后台线程
    let key = blocking(move || {
        let _guard = lock.lock().unwrap();
        let remote = if has_remote && !dir.join(crypto::IDENTITY_FILE).exists() {
            sync::fetch_identity(&dir, &creds)?
        } else {
            None
        };
        crypto::setup(&dir, &passphrase, remote)
    })
    .await?;
    state.secrets.set(FILE_KEY, &key.export())?;
    state.store.lock().unwrap().set_key(Some(key));
    crypto_status(state)
}

#[tauri::command]
fn set_tab_encrypted(state: State<AppState>, id: String, on: bool) -> CmdResult<()> {
    state.store.lock().unwrap().set_tab_encrypted(&id, on)
}

/// 界面拿到的新版本信息
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateInfo {
    version: String,
    current_version: String,
    notes: Option<String>,
}

fn update_err(e: impl std::fmt::Display) -> baner_core::Error {
    baner_core::Error::Update(e.to_string())
}

/// 到 GitHub Release 上的 latest.json 检查新版本(ADR-0010)。没有新版本时返回 None。
#[cfg(desktop)]
#[tauri::command]
async fn update_check(app: tauri::AppHandle) -> CmdResult<Option<UpdateInfo>> {
    let update = app
        .updater()
        .map_err(update_err)?
        .check()
        .await
        .map_err(update_err)?;
    let info = update.as_ref().map(|u| UpdateInfo {
        version: u.version.clone(),
        current_version: u.current_version.clone(),
        notes: u.body.clone(),
    });
    *app.state::<AppState>().update.lock().unwrap() = update;
    Ok(info)
}

/// 下载并安装 `update_check` 找到的新版本(校验签名后替换 .app),然后重启。
#[cfg(desktop)]
#[tauri::command]
async fn update_install(app: tauri::AppHandle) -> CmdResult<()> {
    if cfg!(debug_assertions) {
        // 开发版不在 .app 里运行,替换不了
        return Err(update_err("not available in dev builds"));
    }
    let update = app
        .state::<AppState>()
        .update
        .lock()
        .unwrap()
        .take()
        .ok_or_else(|| update_err("no update available"))?;
    update
        .download_and_install(|_, _| {}, || {})
        .await
        .map_err(update_err)?;
    app.restart()
}

/// 手机上没有应用内更新(重新部署或走应用商店),界面也不会调用这两个命令。
#[cfg(mobile)]
#[tauri::command]
async fn update_check() -> CmdResult<Option<UpdateInfo>> {
    Ok(None)
}

#[cfg(mobile)]
#[tauri::command]
async fn update_install() -> CmdResult<()> {
    Err(update_err("not available on this platform"))
}

/// 界面内容就绪后调用:再显示窗口,避免空白闪烁。
#[tauri::command]
fn app_ready(window: tauri::WebviewWindow) {
    let _ = window.show();
    let _ = window.set_focus();
}

/// 密钥文件所在目录。iOS 默认把 Application Support 备份到 iCloud 和电脑,
/// 所以单独放一个目录并标记为不备份;标记打在目录上,文件被原子替换后依然有效。
#[cfg(not(target_os = "ios"))]
fn secrets_dir(app_dir: &std::path::Path) -> PathBuf {
    app_dir.to_path_buf()
}

#[cfg(target_os = "ios")]
fn secrets_dir(app_dir: &std::path::Path) -> PathBuf {
    use objc2_foundation::{NSNumber, NSString, NSURL, NSURLIsExcludedFromBackupKey};
    let dir = app_dir.join("private");
    if std::fs::create_dir_all(&dir).is_ok()
        && let Some(p) = dir.to_str()
    {
        let url = NSURL::fileURLWithPath(&NSString::from_str(p));
        let yes = NSNumber::new_bool(true);
        // 失败时(极少见)密钥照常可用,只是会进备份;不因此阻止启动
        let _ =
            unsafe { url.setResourceValue_forKey_error(Some(&yes), NSURLIsExcludedFromBackupKey) };
    }
    dir
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            #[cfg(desktop)]
            app.handle()
                .plugin(tauri_plugin_updater::Builder::new().build())?;
            // BANER_APP_DIR / BANER_DATA_DIR 可覆盖默认位置(例如在一台机器上模拟两台设备)
            let app_dir: PathBuf = std::env::var_os("BANER_APP_DIR")
                .map(Into::into)
                .unwrap_or_else(|| app.path().app_data_dir().expect("app data dir"));
            let dir: std::path::PathBuf = std::env::var_os("BANER_DATA_DIR")
                .map(Into::into)
                .unwrap_or_else(|| app_dir.join("data"));
            let mut store = Store::open(&dir)?;
            // 密钥文件在数据目录之外,永不进仓库(ADR-0008)
            let secrets = SecretStore::open(secrets_dir(&app_dir).join("secrets.json"), &dir)?;
            if let Some(k) = secrets.get(FILE_KEY)? {
                store.set_key(Some(FileKey::parse(&k)?));
            }
            // 编辑器载入之前清理没人引用、也还没进 git 的图片(ADR-0011);
            // 读不了 git 时不清理,失败也不影响启动,下次再清
            if let Ok(tracked) = sync::tracked_files(&dir) {
                let _ = store.clean_images(&tracked);
            }
            app.manage(AppState {
                store: Arc::new(Mutex::new(store)),
                data_dir: dir,
                secrets: Arc::new(secrets),
                config: Arc::new(ConfigStore::new(app_dir.join("config.json"))),
                history: SyncHistory::new(app_dir.join("sync-log.json")),
                sync_lock: Arc::new(Mutex::new(())),
                http: Arc::new(Https::default()),
                login: Arc::new(Mutex::new(None)),
                #[cfg(desktop)]
                update: Mutex::new(None),
            });
            Ok(())
        })
        // macOS:点关闭按钮(或 ⌘W)不关窗口,而是隐藏整个应用(同 ⌘H),应用留在 Dock;⌘Q 才退出。
        // 不用 window.hide():窗口被隐藏后再显示,WebView 的辅助功能树会失效,
        // 读屏和自动化都点不到界面里的控件。
        .on_window_event(|window, event| {
            #[cfg(target_os = "macos")]
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.app_handle().hide();
            }
            #[cfg(not(target_os = "macos"))]
            let _ = (window, event);
        })
        .invoke_handler(tauri::generate_handler![
            load_blocks,
            save_block,
            delete_block,
            load_drawing,
            save_drawing,
            save_image,
            load_image,
            list_tabs,
            save_tab,
            create_tab,
            delete_tab,
            sync_status,
            github_login_start,
            github_login_poll,
            github_logout,
            github_repos,
            github_open,
            sync_use_repo,
            set_tab_synced,
            sync_now,
            sync_history,
            crypto_status,
            crypto_setup,
            set_tab_encrypted,
            update_check,
            update_install,
            app_ready
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            // 关闭后点 Dock 图标:恢复应用和窗口
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = event {
                let _ = app.show();
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.unminimize();
                    let _ = w.show();
                    let _ = w.set_focus();
                }
            }
            #[cfg(not(target_os = "macos"))]
            let _ = (app, event);
        });
}
