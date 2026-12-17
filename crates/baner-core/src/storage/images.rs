//! 文本块里的图片(ADR-0011):tabs/<tab-id>/<图片id>.<扩展名>[.age]。
//!
//! 图片和块文件放在同一个文件夹,文本块里用相对路径 `![](<图片id>.png)` 引用,
//! 所以明文 tab 在 GitHub 上也能直接显示;加密、同步沿用块文件的逻辑。
//! 文件名用随机 id 而不是内容哈希:加密 tab 的文件名是明文,哈希会暴露「是否含某张已知图片」。

use super::{AGE, Store, check_name, data_files, is_encrypted_dir};
use crate::{Error, Result};
use std::collections::BTreeSet;
use std::fs;

/// 单张图片的上限。界面在粘贴时先检查并提示,这里再兜底。
pub const MAX_IMAGE_BYTES: usize = 10 * 1024 * 1024;

const IMAGE_EXTS: [&str; 5] = ["png", "jpg", "jpeg", "gif", "webp"];

/// 图片的逻辑文件名:`<id>.<扩展名>`,id 只含字母、数字、`-`、`_`,扩展名是小写的图片格式。
fn check_image_name(name: &str) -> Result<()> {
    let Some((stem, ext)) = name.split_once('.') else {
        return Err(Error::InvalidName(name.to_string()));
    };
    check_name(stem).map_err(|_| Error::InvalidName(name.to_string()))?;
    if !IMAGE_EXTS.contains(&ext) {
        return Err(Error::InvalidName(name.to_string()));
    }
    Ok(())
}

impl Store {
    /// 写入一张图片(加密 tab 写成密文)。
    pub fn save_image(&self, tab: &str, name: &str, bytes: &[u8]) -> Result<()> {
        check_image_name(name)?;
        if bytes.len() > MAX_IMAGE_BYTES {
            return Err(Error::ImageTooLarge(bytes.len()));
        }
        let dir = self.existing_tab_dir(tab)?;
        self.write_logical(&dir, name, bytes)?;
        Ok(())
    }

    /// 读取一张图片;不存在时返回 None。加密 tab 在本机没有钥匙时返回 `Error::Locked`。
    pub fn load_image(&self, tab: &str, name: &str) -> Result<Option<Vec<u8>>> {
        check_image_name(name)?;
        let dir = self.tab_dir(tab)?;
        self.read_logical(&dir, name)
    }

    /// 删除各 tab 里没有被任何文本块引用、也还没进 git 的图片,返回被删的 `<tab-id>/<图片名>`。
    ///
    /// `tracked` 是已进 git 的文件(`sync::tracked_files`,路径如 `tabs/t1/x.png.age`)。
    /// 已同步的图片不删:另一台设备可能刚加了引用,删除会在合并时悄悄压过它(ADR-0011)。
    /// 只在应用启动、编辑器载入之前调用:运行中撤销(⌘Z)可能把刚删掉的引用恢复回来。
    /// 判断「引用」只看块文件里是否出现图片名,宁可多留不误删。
    /// 加密而本机没有钥匙、或解不开的 tab 整个跳过。
    pub fn clean_images(&self, tracked: &BTreeSet<String>) -> Result<Vec<String>> {
        let mut removed = vec![];
        for e in fs::read_dir(self.root().join("tabs"))? {
            let e = e?;
            let Some(tab) = e.file_name().to_str().map(String::from) else {
                continue;
            };
            if check_name(&tab).is_err() || !e.file_type()?.is_dir() {
                continue;
            }
            let dir = e.path();
            let logical: BTreeSet<String> = data_files(&dir)?
                .into_iter()
                .map(|n| n.strip_suffix(AGE).map(String::from).unwrap_or(n))
                .collect();
            let images: Vec<&String> = logical
                .iter()
                .filter(|n| check_image_name(n).is_ok())
                .collect();
            // 加密 tab 先确认本机钥匙解得开它(tab.json.age);没有块文件时下面的检查是空的
            if images.is_empty()
                || (is_encrypted_dir(&dir) && self.read_logical(&dir, "tab.json").is_err())
            {
                continue;
            }
            let mut texts = vec![];
            let readable = logical.iter().filter(|n| n.ends_with(".md")).all(|n| {
                match self.read_logical(&dir, n) {
                    Ok(b) => {
                        texts.push(String::from_utf8_lossy(&b.unwrap_or_default()).into_owned());
                        true
                    }
                    Err(_) => false,
                }
            });
            if !readable {
                continue;
            }
            for img in images {
                let in_git = [img.to_string(), format!("{img}{AGE}")]
                    .iter()
                    .any(|f| tracked.contains(&format!("tabs/{tab}/{f}")));
                if !in_git && !texts.iter().any(|t| t.contains(img.as_str())) {
                    self.remove_logical(&dir, img)?;
                    removed.push(format!("{tab}/{img}"));
                }
            }
        }
        Ok(removed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::FileKey;
    use crate::storage::{Block, TabMeta};
    use std::path::Path;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\nSECRETPIXELS";

    fn none() -> BTreeSet<String> {
        BTreeSet::new()
    }

    fn keyed(d: &Path) -> Store {
        let mut s = Store::open(d).unwrap();
        s.set_key(Some(FileKey::generate()));
        s
    }

    #[test]
    fn images_roundtrip_next_to_blocks_and_are_not_blocks() {
        let d = tempfile::tempdir().unwrap();
        let s = Store::open(d.path()).unwrap();
        // 写块之前 tab 文件夹要先存在(真实应用里由 create_tab 建立)
        fs::create_dir_all(d.path().join("tabs/t1")).unwrap();
        s.save_block("t1", &Block::text("b1", "a0", "看图 ![](k3x9.png)"))
            .unwrap();
        s.save_image("t1", "k3x9.png", PNG).unwrap();
        assert!(d.path().join("tabs/t1/k3x9.png").exists());
        assert_eq!(
            s.load_image("t1", "k3x9.png").unwrap().as_deref(),
            Some(PNG)
        );
        assert_eq!(s.load_image("t1", "none.png").unwrap(), None);
        assert_eq!(s.list_blocks("t1").unwrap().len(), 1);
    }

    /// 四审:tab 删掉之后,晚到的写入不能把文件夹重新建出来(加密 tab 会变成明文)
    #[test]
    fn writes_into_a_deleted_tab_are_refused() {
        let d = tempfile::tempdir().unwrap();
        let s = keyed(d.path());
        s.save_tab(&TabMeta::new("t1", "密", "密", "a0")).unwrap();
        s.set_tab_encrypted("t1", true).unwrap();
        s.delete_tab("t1").unwrap();
        assert!(s.save_image("t1", "late.png", PNG).is_err());
        assert!(
            s.save_block("t1", &Block::text("b1", "a0", "secret"))
                .is_err()
        );
        let dr = crate::storage::Drawing {
            scene: "{}".into(),
            svg: "<svg/>".into(),
        };
        assert!(s.save_drawing("t1", "d1", "a0", &dr).is_err());
        assert!(!d.path().join("tabs/t1").exists());
    }

    #[test]
    fn rejects_bad_names_and_oversized_images() {
        let d = tempfile::tempdir().unwrap();
        let s = Store::open(d.path()).unwrap();
        for bad in [
            "../x.png",
            "x.exe",
            "x",
            "a~b.png",
            "x.PNG",
            "x.png.age",
            ".png",
        ] {
            assert!(s.save_image("t1", bad, PNG).is_err(), "{bad}");
            assert!(s.load_image("t1", bad).is_err(), "{bad}");
        }
        assert!(s.save_image("../t", "x.png", PNG).is_err());
        let big = vec![0u8; MAX_IMAGE_BYTES + 1];
        assert!(matches!(
            s.save_image("t1", "x.png", &big),
            Err(Error::ImageTooLarge(_))
        ));
    }

    #[test]
    fn images_in_encrypted_tab_are_ciphertext_and_follow_the_toggle() {
        let d = tempfile::tempdir().unwrap();
        let s = keyed(d.path());
        s.save_tab(&TabMeta::new("t1", "密", "密", "a0")).unwrap();
        s.save_image("t1", "old.png", PNG).unwrap();
        s.set_tab_encrypted("t1", true).unwrap();
        s.save_image("t1", "new.webp", PNG).unwrap();
        for f in ["old.png.age", "new.webp.age"] {
            let raw = fs::read(d.path().join("tabs/t1").join(f)).unwrap();
            assert!(!raw.windows(6).any(|w| w == b"SECRET"), "{f}");
        }
        assert!(!d.path().join("tabs/t1/old.png").exists());
        assert_eq!(
            s.load_image("t1", "new.webp").unwrap().as_deref(),
            Some(PNG)
        );
        let other = Store::open(d.path()).unwrap();
        assert!(matches!(
            other.load_image("t1", "old.png"),
            Err(Error::Locked)
        ));
        s.set_tab_encrypted("t1", false).unwrap();
        assert!(d.path().join("tabs/t1/old.png").exists());
    }

    #[test]
    fn clean_removes_only_unreferenced_images() {
        let d = tempfile::tempdir().unwrap();
        let s = Store::open(d.path()).unwrap();
        // 写块之前 tab 文件夹要先存在(真实应用里由 create_tab 建立)
        fs::create_dir_all(d.path().join("tabs/t1")).unwrap();
        fs::create_dir_all(d.path().join("tabs/t2")).unwrap();
        s.save_block("t1", &Block::text("b1", "a0", "![](keep.png)"))
            .unwrap();
        s.save_image("t1", "keep.png", PNG).unwrap();
        s.save_image("t1", "gone.jpg", PNG).unwrap();
        // 引用在另一个 tab 里不算:图片按相对路径找,只认同一个文件夹
        s.save_block("t2", &Block::text("b2", "a0", "![](gone.jpg)"))
            .unwrap();
        assert_eq!(s.clean_images(&none()).unwrap(), vec!["t1/gone.jpg"]);
        assert!(d.path().join("tabs/t1/keep.png").exists());
        assert!(!d.path().join("tabs/t1/gone.jpg").exists());
        assert!(s.clean_images(&none()).unwrap().is_empty());
    }

    #[test]
    fn clean_keeps_unreferenced_images_already_in_git() {
        let d = tempfile::tempdir().unwrap();
        let s = Store::open(d.path()).unwrap();
        // 写块之前 tab 文件夹要先存在(真实应用里由 create_tab 建立)
        fs::create_dir_all(d.path().join("tabs/t1")).unwrap();
        s.save_block("t1", &Block::text("b1", "a0", "没有引用"))
            .unwrap();
        s.save_image("t1", "synced.png", PNG).unwrap();
        s.save_image("t1", "local.png", PNG).unwrap();
        let tracked = BTreeSet::from(["tabs/t1/synced.png".to_string()]);
        assert_eq!(s.clean_images(&tracked).unwrap(), vec!["t1/local.png"]);
        assert!(d.path().join("tabs/t1/synced.png").exists());
    }

    /// 评审 #4:加密 tab 里只有图片、没有块文件时,钥匙对不上也不能删
    #[test]
    fn clean_skips_encrypted_tab_with_only_images_when_key_mismatches() {
        let d = tempfile::tempdir().unwrap();
        let s = keyed(d.path());
        s.save_tab(&TabMeta::new("t1", "密", "密", "a0")).unwrap();
        s.save_image("t1", "orphan.png", PNG).unwrap();
        s.set_tab_encrypted("t1", true).unwrap();
        let other = keyed(d.path());
        assert!(other.clean_images(&none()).unwrap().is_empty());
        assert!(d.path().join("tabs/t1/orphan.png.age").exists());
    }

    #[test]
    fn clean_skips_encrypted_tabs_it_cannot_read() {
        let d = tempfile::tempdir().unwrap();
        let s = keyed(d.path());
        s.save_tab(&TabMeta::new("t1", "密", "密", "a0")).unwrap();
        s.save_image("t1", "orphan.png", PNG).unwrap();
        s.set_tab_encrypted("t1", true).unwrap();
        // 没有钥匙
        let nokey = Store::open(d.path()).unwrap();
        assert!(nokey.clean_images(&none()).unwrap().is_empty());
        // 钥匙对不上:块文件解不开,整个 tab 跳过
        s.save_block("t1", &Block::text("b1", "a0", "x")).unwrap();
        let other = keyed(d.path());
        assert!(other.clean_images(&none()).unwrap().is_empty());
        assert!(d.path().join("tabs/t1/orphan.png.age").exists());
        // 有钥匙时照常清理,密文版本一起删
        assert_eq!(s.clean_images(&none()).unwrap(), vec!["t1/orphan.png"]);
        assert!(!d.path().join("tabs/t1/orphan.png.age").exists());
    }
}
