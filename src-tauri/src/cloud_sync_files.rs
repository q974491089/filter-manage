use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

pub(crate) struct InstalledFiles {
    pub names: HashMap<String, String>,
    pub installed: usize,
    pub reused: usize,
    created: Vec<(PathBuf, String)>,
    committed: bool,
}

impl InstalledFiles {
    pub fn commit(mut self) {
        self.committed = true;
    }
}

impl Drop for InstalledFiles {
    fn drop(&mut self) {
        if !self.committed {
            for (path, expected_hash) in &self.created {
                if read_bounded(path)
                    .map(|bytes| content_hash(&bytes) != *expected_hash)
                    .unwrap_or(false)
                {
                    eprintln!("[cloud-sync] newly installed ICC was edited externally; preserved during rollback");
                    continue;
                }
                if let Err(error) = std::fs::remove_file(path) {
                    eprintln!("[cloud-sync] cannot roll back newly installed ICC: {error}");
                }
            }
        }
    }
}

pub(crate) fn install_files(
    directory: &Path,
    files: &[(String, String)],
    bytes: &HashMap<String, Vec<u8>>,
) -> Result<InstalledFiles, String> {
    let mut result = InstalledFiles {
        names: HashMap::new(),
        installed: 0,
        reused: 0,
        created: Vec::new(),
        committed: false,
    };
    let mut by_hash = HashMap::new();
    let mut taken = std::collections::HashSet::new();
    for entry in std::fs::read_dir(directory).map_err(|e| format!("读取 ICC 目录失败：{e}"))?
    {
        let entry = entry.map_err(|e| format!("读取 ICC 文件信息失败：{e}"))?;
        let name = entry.file_name().to_string_lossy().to_string();
        taken.insert(name.to_lowercase());
        if !safe_name(&name)
            || name.eq_ignore_ascii_case("Default.icc")
            || !entry.file_type().map(|t| t.is_file()).unwrap_or(false)
        {
            continue;
        }
        if let Ok(data) = read_bounded(&entry.path()) {
            by_hash.entry(content_hash(&data)).or_insert(name);
        }
    }
    for (name, hash) in files {
        if !safe_name(name) {
            return Err("云备份包含不安全的 ICC 文件名".into());
        }
        let data = bytes
            .get(hash)
            .ok_or_else(|| format!("ICC 文件未下载完整：{name}"))?;
        if content_hash(data) != *hash {
            return Err(format!("ICC 内容校验不一致：{name}"));
        }
        crate::cloud_sync_model::validate_icc_bytes(data)?;
        if let Some(existing) = by_hash.get(hash) {
            result.names.insert(name.clone(), existing.clone());
            result.reused += 1;
            continue;
        }
        let mut filename = name.clone();
        let stem = &name[..name.len() - 4];
        let extension = &name[name.len() - 4..];
        for index in 0..10000 {
            if index == 0 && name.eq_ignore_ascii_case("Default.icc") {
                continue;
            }
            if index > 0 {
                filename = conflict_name(stem, extension, index);
            }
            if taken.contains(&filename.to_lowercase()) {
                continue;
            }
            let path = directory.join(&filename);
            match std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
            {
                Ok(mut file) => {
                    result.created.push((path, hash.clone()));
                    file.write_all(data)
                        .and_then(|()| file.sync_all())
                        .map_err(|e| format!("写入恢复 ICC 失败：{e}"))?;
                    taken.insert(filename.to_lowercase());
                    by_hash.insert(hash.clone(), filename.clone());
                    result.names.insert(name.clone(), filename.clone());
                    result.installed += 1;
                    break;
                }
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                    taken.insert(filename.to_lowercase());
                }
                Err(error) => return Err(format!("安装恢复 ICC 失败：{error}")),
            }
        }
        if !result.names.contains_key(name) {
            return Err("ICC 重名文件过多，无法安装".into());
        }
    }
    Ok(result)
}

fn content_hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn conflict_name(stem: &str, extension: &str, index: usize) -> String {
    let tail = format!("（云端{index}）{extension}");
    let budget = 255 - tail.encode_utf16().count();
    let mut used = 0;
    let head: String = stem
        .chars()
        .take_while(|c| {
            used += c.len_utf16();
            used <= budget
        })
        .collect();
    format!("{head}{tail}")
}

pub(crate) fn read_bounded(path: &Path) -> Result<Vec<u8>, String> {
    let file = std::fs::File::open(path).map_err(|e| format!("无法读取 ICC：{e}"))?;
    let mut bytes = Vec::new();
    file.take(2 * 1024 * 1024 + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("无法读取 ICC：{e}"))?;
    if bytes.len() > 2 * 1024 * 1024 {
        return Err("ICC 文件超过 2 MiB".into());
    }
    Ok(bytes)
}

fn safe_name(name: &str) -> bool {
    crate::cloud_sync_model::valid_icc_name(name)
}

#[cfg(test)]
mod tests {
    use super::*;
    struct TestDir(PathBuf);
    impl TestDir {
        fn new() -> Self {
            let path =
                std::env::temp_dir().join(format!("filter-sync-files-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for TestDir {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.0).unwrap();
        }
    }
    fn profile(marker: u8) -> Vec<u8> {
        let mut bytes = vec![0; 132];
        bytes[..4].copy_from_slice(&132u32.to_be_bytes());
        bytes[36..40].copy_from_slice(b"acsp");
        bytes[44] = marker;
        bytes
    }

    #[test]
    fn different_names_with_identical_content_reuse_one_local_file() {
        let dir = TestDir::new();
        let data = profile(1);
        std::fs::write(dir.0.join("existing.icc"), &data).unwrap();
        let hash = content_hash(&data);
        let restored = install_files(
            &dir.0,
            &[("new.icm".into(), hash.clone())],
            &HashMap::from([(hash, data)]),
        )
        .unwrap();
        assert_eq!(restored.names["new.icm"], "existing.icc");
        assert_eq!(restored.reused, 1);
        assert_eq!(restored.installed, 0);
    }

    #[test]
    fn a_name_collision_keeps_existing_bytes_and_rolls_back_uncommitted_new_file() {
        let dir = TestDir::new();
        let original = profile(1);
        let incoming = profile(2);
        std::fs::write(dir.0.join("same.icc"), &original).unwrap();
        let hash = content_hash(&incoming);
        let restored = install_files(
            &dir.0,
            &[("same.icc".into(), hash.clone())],
            &HashMap::from([(hash, incoming)]),
        )
        .unwrap();
        let new_name = restored.names["same.icc"].clone();
        assert_ne!(new_name, "same.icc");
        assert!(dir.0.join(&new_name).exists());
        drop(restored);
        assert!(!dir.0.join(new_name).exists());
        assert_eq!(std::fs::read(dir.0.join("same.icc")).unwrap(), original);
    }

    #[test]
    fn a_hash_mismatch_or_unsafe_name_never_installs_a_file() {
        let dir = TestDir::new();
        assert!(install_files(
            &dir.0,
            &[("bad.icc".into(), "0".repeat(64))],
            &HashMap::from([("0".repeat(64), profile(1))])
        )
        .is_err());
        assert!(install_files(
            &dir.0,
            &[("../escape.icc".into(), "0".repeat(64))],
            &HashMap::new()
        )
        .is_err());
        assert_eq!(std::fs::read_dir(&dir.0).unwrap().count(), 0);
    }

    #[test]
    fn partial_failure_removes_only_files_created_by_this_restore() {
        let dir = TestDir::new();
        let first = profile(1);
        let hash = content_hash(&first);
        assert!(install_files(
            &dir.0,
            &[
                ("first.icc".into(), hash.clone()),
                ("missing.icc".into(), "1".repeat(64))
            ],
            &HashMap::from([(hash, first)])
        )
        .is_err());
        assert_eq!(std::fs::read_dir(&dir.0).unwrap().count(), 0);
    }

    #[test]
    fn conflict_suffix_remains_a_valid_windows_filename_at_maximum_length() {
        let name = conflict_name(&"显".repeat(251), ".icc", 123);
        assert!(safe_name(&name));
        assert_eq!(name.encode_utf16().count(), 255);
        assert!(name.ends_with("（云端123）.icc"));
    }

    #[test]
    fn rollback_preserves_a_restored_file_that_was_changed_externally() {
        let dir = TestDir::new();
        let data = profile(1);
        let hash = content_hash(&data);
        let restored = install_files(
            &dir.0,
            &[("new.icc".into(), hash.clone())],
            &HashMap::from([(hash, data)]),
        )
        .unwrap();
        let modified = profile(2);
        std::fs::write(dir.0.join("new.icc"), &modified).unwrap();
        drop(restored);
        assert_eq!(std::fs::read(dir.0.join("new.icc")).unwrap(), modified);
    }

    #[test]
    fn an_explicit_profile_never_reuses_the_default_sentinel_filename() {
        let dir = TestDir::new();
        let data = profile(1);
        std::fs::write(dir.0.join("Default.icc"), &data).unwrap();
        let hash = content_hash(&data);
        let restored = install_files(
            &dir.0,
            &[("game.icc".into(), hash.clone())],
            &HashMap::from([(hash, data)]),
        )
        .unwrap();
        assert_ne!(restored.names["game.icc"], "Default.icc");
        assert_eq!(restored.installed, 1);
    }
}
