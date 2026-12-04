//! Cloud backup validation, read-only local scanning, and in-memory restore planning.
//! Transport owns authentication, installation, backups, and committing the returned store.

use crate::config::{AppStore, ColorConfig, ProcessRule, ShortcutBinding};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::Path;

const MAX_ENTRIES: usize = 256;
const MAX_ICC_BYTES: usize = 2 * 1024 * 1024;
const MAX_UNIQUE_BYTES: usize = 128 * 1024 * 1024;
// The server limits the complete JSON request; reserve room for request/snapshot fields.
const MAX_MANIFEST_BYTES: usize = 2 * 1024 * 1024 - 16 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SyncManifest {
    pub schema_version: u32,
    pub presets: Vec<ColorConfig>,
    pub icc_files: Vec<IccFile>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub process_rules: Vec<ProcessRule>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub shortcuts: Vec<ShortcutBinding>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct IccFile {
    pub name: String,
    pub sha256: String,
    pub size_bytes: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SyncSnapshot {
    pub revision: u64,
    pub updated_at: Option<String>,
    pub manifest: Option<SyncManifest>,
}

#[derive(Debug)]
pub(crate) struct LocalScan {
    pub manifest: SyncManifest,
    pub local_version: String,
    pub warnings: Vec<String>,
    /// Color/ICC eligibility only. Transport validates the chosen manifest after
    /// optionally removing automation, before preparing an upload.
    pub can_upload: bool,
    pub bytes_by_sha: HashMap<String, Vec<u8>>,
}

#[derive(Debug, Default)]
pub(crate) struct MergeSummary {
    pub restored_presets: usize,
    pub warnings: Vec<String>,
}

/// A single Windows-safe ICC basename; never a path or an alternate data stream.
pub(crate) fn valid_icc_name(name: &str) -> bool {
    if name.encode_utf16().count() > 255
        || name.trim() != name
        || name.ends_with([' ', '.'])
        || name.chars().any(|ch| {
            ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
        })
    {
        return false;
    }
    let Some((stem, extension)) = name.rsplit_once('.') else {
        return false;
    };
    if stem.trim_matches([' ', '.']).is_empty()
        || !(extension.eq_ignore_ascii_case("icc") || extension.eq_ignore_ascii_case("icm"))
    {
        return false;
    }
    let device = stem
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end_matches(' ')
        .to_ascii_uppercase();
    if matches!(
        device.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$" | "CLOCK$"
    ) {
        return false;
    }
    for prefix in ["COM", "LPT"] {
        if let Some(suffix) = device.strip_prefix(prefix) {
            if matches!(
                suffix,
                "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            ) {
                return false;
            }
        }
    }
    true
}

pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

/// Reuse the native tag validator, with the sync gateway's exact size checks.
pub(crate) fn validate_icc_bytes(bytes: &[u8]) -> Result<(), String> {
    if !(128..=MAX_ICC_BYTES).contains(&bytes.len()) {
        return Err("ICC 文件大小必须在 128 字节到 2 MiB 之间".into());
    }
    let declared = u32::from_be_bytes(bytes[..4].try_into().expect("checked ICC header length"));
    if declared as usize != bytes.len() {
        return Err("ICC 头部长度与文件不一致".into());
    }
    crate::icc_validation::validate_profile_tags(bytes).map(|_| ())
}

pub(crate) fn validate_manifest(manifest: &SyncManifest) -> Result<(), String> {
    validate_manifest_core(manifest)?;
    let presets: HashSet<_> = manifest
        .presets
        .iter()
        .map(|preset| fold(&preset.name))
        .chain(std::iter::once("__default__".into()))
        .collect();
    let valid_text = |value: &str| !value.trim().is_empty() && !value.chars().any(char::is_control);
    let mut rule_ids = HashSet::new();
    for rule in &manifest.process_rules {
        if !valid_text(&rule.id) || !rule_ids.insert(&rule.id) || !valid_text(&rule.process_name) {
            return Err(format!("进程规则「{}」的 ID 或进程名无效", rule.process_name));
        }
        if !presets.contains(&fold(&rule.config_name)) {
            return Err(format!(
                "进程规则「{}」引用的方案「{}」不存在，请先打开「设置 → 快捷键」清理失效绑定后重试",
                rule.process_name, rule.config_name
            ));
        }
    }
    let mut shortcuts = HashSet::new();
    for binding in &manifest.shortcuts {
        if !valid_text(&binding.shortcut) {
            return Err(format!("快捷键「{}」格式无效", binding.shortcut));
        }
        if !presets.contains(&fold(&binding.config_name)) {
            return Err(format!(
                "快捷键「{}」引用的方案「{}」不存在，请打开「设置 → 快捷键」自动清理后重试",
                binding.shortcut, binding.config_name
            ));
        }
        if !shortcuts.insert(fold(binding.shortcut.trim())) {
            return Err(format!("快捷键「{}」存在重复绑定", binding.shortcut));
        }
    }
    Ok(())
}

// Restore skips invalid optional automation with warnings; its color/file core must still be valid.
pub(crate) fn validate_manifest_core(manifest: &SyncManifest) -> Result<(), String> {
    if manifest.schema_version != 1 {
        return Err("不支持的云同步清单版本".into());
    }
    if manifest.presets.len() > MAX_ENTRIES || manifest.icc_files.len() > MAX_ENTRIES {
        return Err("云同步最多包含 256 个方案和 256 个 ICC 文件".into());
    }
    let mut file_names = HashSet::new();
    let mut sizes_by_sha = HashMap::new();
    let mut total_bytes = 0usize;
    for file in &manifest.icc_files {
        if !valid_icc_name(&file.name) {
            return Err(format!("无效的 ICC 文件名：{}", file.name));
        }
        if !file_names.insert(fold(&file.name)) {
            return Err(format!("ICC 文件名重复（忽略大小写）：{}", file.name));
        }
        if file.sha256.len() != 64
            || !file
                .sha256
                .bytes()
                .all(|ch| ch.is_ascii_digit() || (b'a'..=b'f').contains(&ch))
        {
            return Err(format!(
                "ICC 文件 SHA-256 必须为 64 位小写十六进制：{}",
                file.name
            ));
        }
        if !(128..=MAX_ICC_BYTES).contains(&file.size_bytes) {
            return Err(format!("ICC 文件大小超出范围：{}", file.name));
        }
        match sizes_by_sha.insert(&file.sha256, file.size_bytes) {
            Some(previous) if previous != file.size_bytes => {
                return Err(format!("相同 ICC 内容的大小不一致：{}", file.name));
            }
            Some(_) => {}
            None => {
                total_bytes += file.size_bytes;
                if total_bytes > MAX_UNIQUE_BYTES {
                    return Err("ICC 唯一内容总大小超过 128 MiB".into());
                }
            }
        }
    }
    let mut preset_names = HashSet::new();
    for preset in &manifest.presets {
        validate_preset(preset)?;
        if !preset_names.insert(fold(&preset.name)) {
            return Err(format!("方案名称重复（忽略大小写）：{}", preset.name));
        }
        if let Some(name) = &preset.icc_profile {
            if !valid_icc_name(name) || !file_names.contains(&fold(name)) {
                return Err(format!(
                    "方案「{}」引用的 ICC 缺失或无效：{name}",
                    preset.name
                ));
            }
        }
    }
    // Count the server's JSON encoding without allocating another large buffer.
    serde_json::to_writer(ManifestSizeLimit::default(), manifest).map_err(|error| {
        format!("云同步清单超过大小限制（2 MiB 中已预留 16 KiB）或无法序列化：{error}")
    })?;
    Ok(())
}

#[derive(Default)]
struct ManifestSizeLimit {
    encoded_bytes: usize,
    separator_prefix: u8,
}

impl Write for ManifestSizeLimit {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        // Go escapes U+2028/U+2029 even with SetEscapeHTML(false): each three-byte
        // UTF-8 sequence becomes six ASCII bytes. Track prefixes across write calls.
        let mut extra_bytes = 0;
        let mut prefix = self.separator_prefix;
        for byte in bytes {
            prefix = match (prefix, *byte) {
                (_, 0xe2) => 1,
                (1, 0x80) => 2,
                (2, 0xa8 | 0xa9) => {
                    extra_bytes += 3;
                    0
                }
                _ => 0,
            };
        }
        let encoded_bytes = bytes.len().saturating_add(extra_bytes);
        if encoded_bytes > MAX_MANIFEST_BYTES - self.encoded_bytes {
            return Err(std::io::Error::other(
                "manifest exceeds reserved payload budget",
            ));
        }
        self.encoded_bytes += encoded_bytes;
        self.separator_prefix = prefix;
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn fold(value: &str) -> String {
    // Shared with Go cases.Lower(language.Und), including expansion and final sigma.
    value.to_lowercase()
}

fn reserved_preset(name: &str) -> bool {
    matches!(fold(name.trim()).as_str(), "__default__" | "__settings__")
}

fn validate_preset(preset: &ColorConfig) -> Result<(), String> {
    if preset.name.trim().is_empty()
        || preset.name.chars().any(char::is_control)
        || reserved_preset(&preset.name)
    {
        return Err(format!("无效或保留的方案名称：{}", preset.name));
    }
    if !(-125..=125).contains(&preset.brightness)
        || !(-82..=82).contains(&preset.contrast)
        || !preset.gamma.is_finite()
        || !(0.4..=2.8).contains(&preset.gamma)
        || !(0..=100).contains(&preset.digital_vibrance)
        || ![preset.rgb_r, preset.rgb_g, preset.rgb_b]
            .iter()
            .all(|value| (-100..=100).contains(value))
    {
        return Err(format!("方案「{}」的颜色参数超出范围", preset.name));
    }
    if preset
        .resolution
        .as_deref()
        .is_some_and(|value| !valid_resolution(value))
    {
        return Err(format!("方案「{}」的分辨率格式无效", preset.name));
    }
    Ok(())
}

fn valid_resolution(value: &str) -> bool {
    let positive = |part: &str, max_digits| {
        !part.is_empty()
            && part.len() <= max_digits
            && !part.starts_with('0')
            && part.bytes().all(|ch| ch.is_ascii_digit())
    };
    let (dimensions, refresh) = match value.split_once('@') {
        Some((dimensions, refresh)) => (dimensions, Some(refresh)),
        None => (value, None),
    };
    let Some((width, height)) = dimensions.split_once(['x', 'X']) else {
        return false;
    };
    positive(width, 5) && positive(height, 5) && refresh.is_none_or(|value| positive(value, 4))
}

// Mirrors color_backend::selected_profile, including its case-sensitive legacy sentinels.
fn selected_icc(profile: Option<&str>) -> Option<&str> {
    profile
        .map(str::trim)
        .filter(|value| !matches!(*value, "" | "Default" | "Default.icc"))
}

/// Captures immutable upload bytes. It neither reads app.json nor changes the ICC directory.
/// Failed/unsafe/oversized entries also enter the version inventory so stale previews fail closed.
pub(crate) fn scan_local(store: &AppStore, icc_dir: &Path) -> Result<LocalScan, String> {
    let raw_store =
        serde_json::to_value(store).map_err(|error| format!("无法序列化本机配置：{error}"))?;
    let entries = fs::read_dir(icc_dir).map_err(|error| format!("无法枚举 ICC 目录：{error}"))?;
    let mut paths = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|error| format!("无法完整枚举 ICC 目录：{error}"))?;
        let path = entry.path();
        let extension = path
            .extension()
            .and_then(|value| value.to_str())
            .unwrap_or("");
        if extension.eq_ignore_ascii_case("icc") || extension.eq_ignore_ascii_case("icm") {
            paths.push(path);
        }
    }
    paths.sort_by(|a, b| {
        let a = a.file_name().unwrap_or_default().to_string_lossy();
        let b = b.file_name().unwrap_or_default().to_string_lossy();
        fold(&a).cmp(&fold(&b)).then_with(|| a.cmp(&b))
    });

    let mut scan = LocalScan {
        manifest: SyncManifest {
            schema_version: 1,
            presets: store
                .presets
                .iter()
                .filter(|preset| !reserved_preset(&preset.name))
                .cloned()
                .collect(),
            icc_files: Vec::new(),
            process_rules: Vec::new(),
            shortcuts: Vec::new(),
        },
        local_version: String::new(),
        warnings: Vec::new(),
        can_upload: true,
        bytes_by_sha: HashMap::new(),
    };
    scan.manifest.presets.sort_by(|a, b| {
        fold(&a.name)
            .cmp(&fold(&b.name))
            .then_with(|| a.name.cmp(&b.name))
    });
    for preset in &mut scan.manifest.presets {
        preset.icc_profile = selected_icc(preset.icc_profile.as_deref()).map(str::to_owned);
    }
    let mut inventory = Vec::new();
    let mut names = HashSet::new();
    let mut captured_bytes = 0usize;
    for path in paths {
        let os_name = path.file_name().unwrap_or_default();
        let name = os_name.to_string_lossy().into_owned();
        let mut item = json!({"name": name});
        let mut warning = None;
        if os_name.to_str().is_none() || !valid_icc_name(&name) {
            warning = Some("文件名不安全".to_string());
        }
        // Never follow directory junctions or symlinks into unrelated files.
        match fs::symlink_metadata(&path) {
            Err(error) => warning = Some(format!("无法读取文件信息：{error}")),
            Ok(metadata) => {
                item["size"] = json!(metadata.len());
                if !metadata.is_file() {
                    warning = Some("不是普通 ICC 文件".into());
                    item["modified"] = modified_version(&metadata);
                } else if metadata.len() > MAX_ICC_BYTES as u64 {
                    warning = Some("文件超过 2 MiB".into());
                    // Excluded content is never read beyond the per-file cap. Metadata still
                    // detects ordinary changes without hashing arbitrarily large invalid files.
                    item["modified"] = modified_version(&metadata);
                } else {
                    match read_bounded(&path) {
                        Err(error) => {
                            warning = Some(error);
                            item["modified"] = modified_version(&metadata);
                        }
                        Ok(bytes) => {
                            let sha = sha256_hex(&bytes);
                            item["sha256"] = json!(sha);
                            item["size"] = json!(bytes.len());
                            if let Err(error) = validate_icc_bytes(&bytes) {
                                warning = Some(error);
                            }
                            if warning.is_none() && !names.insert(fold(&name)) {
                                warning = Some("文件名重复（忽略大小写）".into());
                                scan.can_upload = false;
                            }
                            if warning.is_none() {
                                // Keep every valid inventory entry, even when quotas prevent upload.
                                scan.manifest.icc_files.push(IccFile {
                                    name: name.clone(),
                                    sha256: sha.clone(),
                                    size_bytes: bytes.len(),
                                });
                                if let std::collections::hash_map::Entry::Vacant(entry) =
                                    scan.bytes_by_sha.entry(sha)
                                {
                                    if bytes.len() > MAX_UNIQUE_BYTES - captured_bytes {
                                        scan.can_upload = false;
                                        warning =
                                            Some("唯一内容总大小超过 128 MiB，未捕获此文件".into());
                                    } else {
                                        captured_bytes += bytes.len();
                                        entry.insert(bytes);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        if let Some(warning) = warning {
            scan.warnings
                .push(format!("ICC「{name}」已跳过：{warning}"));
            item["warning"] = json!(warning);
        }
        inventory.push(item);
    }
    if let Err(error) = validate_manifest(&scan.manifest) {
        scan.can_upload = false;
        scan.warnings.push(error);
    }
    let available: HashSet<_> = scan
        .manifest
        .icc_files
        .iter()
        .map(|file| fold(&file.name))
        .collect();
    // Report every bad reference instead of only validate_manifest's first error.
    for preset in &scan.manifest.presets {
        if let Some(name) = &preset.icc_profile {
            if !valid_icc_name(name) || !available.contains(&fold(name)) {
                scan.can_upload = false;
                let warning = format!("方案「{}」引用的 ICC 缺失或无效：{name}", preset.name);
                if !scan.warnings.contains(&warning) {
                    scan.warnings.push(warning);
                }
            }
        }
    }
    // Optional automation must not prevent a color-only backup. Keep it in the
    // captured manifest; transport validates it only when the user includes it.
    scan.manifest.process_rules = store.settings.process_rules.clone();
    scan.manifest.shortcuts = store.settings.shortcuts.clone();
    let version = canonical_json(json!({"store": raw_store, "iccInventory": inventory}));
    let version =
        serde_json::to_vec(&version).map_err(|error| format!("无法计算本机版本：{error}"))?;
    scan.local_version = sha256_hex(&version);
    Ok(scan)
}

fn read_bounded(path: &Path) -> Result<Vec<u8>, String> {
    let file = File::open(path).map_err(|error| format!("无法读取 ICC：{error}"))?;
    let mut bytes = Vec::new();
    file.take(MAX_ICC_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("无法读取 ICC：{error}"))?;
    if bytes.len() > MAX_ICC_BYTES {
        return Err("文件超过 2 MiB".into());
    }
    Ok(bytes)
}

fn modified_version(metadata: &fs::Metadata) -> Value {
    match metadata.modified() {
        Ok(value) => match value.duration_since(std::time::UNIX_EPOCH) {
            Ok(value) => json!([value.as_secs(), value.subsec_nanos()]),
            Err(error) => json!(error.to_string()),
        },
        Err(error) => json!(error.to_string()),
    }
}

fn canonical_json(value: Value) -> Value {
    match value {
        Value::Object(object) => {
            let sorted: BTreeMap<_, _> = object
                .into_iter()
                .map(|(key, value)| (key, canonical_json(value)))
                .collect();
            Value::Object(sorted.into_iter().collect())
        }
        Value::Array(values) => Value::Array(values.into_iter().map(canonical_json).collect()),
        other => other,
    }
}

/// Build the replacement store only. No configuration, files, shortcuts or colors are written.
pub(crate) fn merge_manifest(
    local: &AppStore,
    remote: &SyncManifest,
    file_name_map: &HashMap<String, String>,
    include_automation: bool,
) -> Result<(AppStore, MergeSummary), String> {
    validate_manifest_core(remote)?;
    let files = normalize_file_map(file_name_map)?;
    let mut target_hashes = HashMap::new();
    for file in &remote.icc_files {
        if let Some(target) = files.get(&fold(&file.name)) {
            if let Some(previous) = target_hashes.insert(fold(target), &file.sha256) {
                if previous != &file.sha256 {
                    return Err(format!("不同 ICC 内容映射到了同一本机文件：{target}"));
                }
            }
        }
    }
    let mut merged = local.clone();
    let mut summary = MergeSummary::default();
    // Automation can target the runtime default fallback without a saved default preset.
    let mut preset_map = HashMap::from([("__default__".into(), "__default__".into())]);
    for preset in &remote.presets {
        let mut incoming = preset.clone();
        if let Some(name) = &preset.icc_profile {
            incoming.icc_profile = Some(
                files
                    .get(&fold(name))
                    .ok_or_else(|| format!("ICC 尚未安装或缺少名称映射：{name}"))?
                    .clone(),
            );
        }
        let mut suffix = 0usize;
        loop {
            let candidate = match suffix {
                0 => preset.name.clone(),
                1 => format!("{}（云端）", preset.name),
                number => format!("{}（云端 {number}）", preset.name),
            };
            let existing: Vec<_> = merged
                .presets
                .iter()
                .filter(|local| fold(&local.name) == fold(&candidate))
                .collect();
            if let Some(reused) = existing.iter().find(|local| same_preset(local, &incoming)) {
                preset_map.insert(fold(&preset.name), reused.name.clone());
                break;
            }
            if existing.is_empty() {
                incoming.name = candidate.clone();
                merged.presets.push(incoming);
                preset_map.insert(fold(&preset.name), candidate);
                summary.restored_presets += 1;
                break;
            }
            suffix += 1;
        }
    }
    if include_automation {
        merge_automation(&mut merged, remote, &preset_map, &mut summary);
    }
    Ok((merged, summary))
}

fn normalize_file_map(
    file_name_map: &HashMap<String, String>,
) -> Result<HashMap<String, String>, String> {
    let mut normalized = HashMap::new();
    for (remote, local) in file_name_map {
        if !valid_icc_name(remote) || !valid_icc_name(local) {
            return Err(format!("无效的 ICC 文件名映射：{remote} → {local}"));
        }
        if let Some(previous) = normalized.insert(fold(remote), local.clone()) {
            if fold(&previous) != fold(local) {
                return Err(format!("ICC 文件名映射存在冲突：{remote}"));
            }
        }
    }
    Ok(normalized)
}

fn same_preset(a: &ColorConfig, b: &ColorConfig) -> bool {
    a.icon == b.icon
        && a.brightness == b.brightness
        && a.contrast == b.contrast
        && a.gamma == b.gamma
        && a.digital_vibrance == b.digital_vibrance
        && a.rgb_r == b.rgb_r
        && a.rgb_g == b.rgb_g
        && a.rgb_b == b.rgb_b
        && a.resolution == b.resolution
        && selected_icc(a.icc_profile.as_deref()).map(fold)
            == selected_icc(b.icc_profile.as_deref()).map(fold)
}

fn merge_automation(
    merged: &mut AppStore,
    remote: &SyncManifest,
    preset_map: &HashMap<String, String>,
    summary: &mut MergeSummary,
) {
    for rule in &remote.process_rules {
        let Some(config_name) = preset_map.get(&fold(&rule.config_name)) else {
            summary.warnings.push(format!(
                "进程规则「{}」已跳过：引用的云端方案不存在",
                rule.process_name
            ));
            continue;
        };
        if rule.process_name.trim().is_empty() || rule.process_name.chars().any(char::is_control) {
            summary.warnings.push(format!(
                "进程规则「{}」已跳过：进程名无效",
                rule.process_name
            ));
            continue;
        }
        let existing: Vec<_> = merged
            .settings
            .process_rules
            .iter()
            .filter(|local| fold(&local.process_name) == fold(&rule.process_name))
            .collect();
        if existing.iter().any(|local| {
            fold(&local.config_name) == fold(config_name)
                && local.enabled == rule.enabled
                && local.restore_on_exit == rule.restore_on_exit
        }) {
            continue;
        }
        if !existing.is_empty() {
            summary.warnings.push(format!(
                "进程规则「{}」已跳过：保留本机已有规则",
                rule.process_name
            ));
            continue;
        }
        let mut added = rule.clone();
        added.id = uuid::Uuid::new_v4().to_string();
        added.config_name = config_name.clone();
        merged.settings.process_rules.push(added);
    }

    for binding in &remote.shortcuts {
        let Some(config_name) = preset_map.get(&fold(&binding.config_name)) else {
            summary.warnings.push(format!(
                "快捷键「{}」已跳过：引用的云端方案不存在",
                binding.shortcut
            ));
            continue;
        };
        let Some(combination) = shortcut_key(&binding.shortcut) else {
            summary
                .warnings
                .push(format!("快捷键「{}」已跳过：组合键无效", binding.shortcut));
            continue;
        };
        if merged.settings.shortcuts.iter().any(|local| {
            shortcut_key(&local.shortcut).as_ref() == Some(&combination)
                && fold(&local.config_name) == fold(config_name)
        }) {
            continue;
        }
        if merged.settings.shortcuts.iter().any(|local| {
            shortcut_key(&local.shortcut).as_ref() == Some(&combination)
                || fold(&local.config_name) == fold(config_name)
        }) {
            summary.warnings.push(format!(
                "快捷键「{}」已跳过：组合键或方案已有本机绑定",
                binding.shortcut
            ));
            continue;
        }
        merged.settings.shortcuts.push(ShortcutBinding {
            shortcut: binding.shortcut.clone(),
            config_name: config_name.clone(),
        });
    }
}

fn shortcut_key(value: &str) -> Option<String> {
    if value.chars().any(char::is_control) {
        return None;
    }
    let mut parts: Vec<_> = value.split('+').map(|part| fold(part.trim())).collect();
    if parts.iter().any(String::is_empty) {
        return None;
    }
    for part in &mut parts {
        *part = match part.as_str() {
            "control" | "ctrl" => "ctrl".into(),
            "cmdorctrl" | "commandorcontrol" => "ctrl".into(),
            "option" => "alt".into(),
            "super" | "meta" | "win" | "windows" | "cmd" | "command" => "super".into(),
            _ => std::mem::take(part),
        };
    }
    parts.sort();
    if parts.windows(2).any(|pair| pair[0] == pair[1]) {
        return None;
    }
    Some(parts.join("+"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    use std::fs;
    use std::path::PathBuf;

    struct TestDir(PathBuf);

    impl TestDir {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "filter-manage-cloud-sync-model-{}",
                uuid::Uuid::new_v4()
            ));
            fs::create_dir(&path).unwrap();
            Self(path)
        }

        fn write(&self, name: &str, bytes: &[u8]) {
            fs::write(self.0.join(name), bytes).unwrap();
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            assert_eq!(self.0.parent(), Some(std::env::temp_dir().as_path()));
            if let Err(error) = fs::remove_dir_all(&self.0) {
                eprintln!("cloud sync test cleanup failed: {error}");
            }
        }
    }

    fn preset(name: &str) -> ColorConfig {
        serde_json::from_value(json!({
            "name": name, "icon": "movie", "brightness": 10, "contrast": -2,
            "gamma": 1.2, "digital_vibrance": 60, "icc_profile": null
        }))
        .unwrap()
    }

    fn manifest(presets: Vec<ColorConfig>) -> SyncManifest {
        SyncManifest {
            schema_version: 1,
            presets,
            icc_files: Vec::new(),
            process_rules: Vec::new(),
            shortcuts: Vec::new(),
        }
    }

    fn icc_bytes(marker: u8) -> Vec<u8> {
        let mut bytes = vec![0; 132];
        bytes[..4].copy_from_slice(&132u32.to_be_bytes());
        bytes[36..40].copy_from_slice(b"acsp");
        bytes[80] = marker;
        bytes
    }

    fn file(name: &str, marker: u8) -> IccFile {
        let bytes = icc_bytes(marker);
        IccFile {
            name: name.into(),
            sha256: sha256_hex(&bytes),
            size_bytes: bytes.len(),
        }
    }

    fn rule(process: &str, config: &str) -> ProcessRule {
        ProcessRule {
            id: "cloud-rule-id".into(),
            process_name: process.into(),
            config_name: config.into(),
            enabled: true,
            restore_on_exit: true,
        }
    }

    fn shortcut(keys: &str, config: &str) -> ShortcutBinding {
        ShortcutBinding {
            shortcut: keys.into(),
            config_name: config.into(),
        }
    }

    fn store_json(store: &AppStore) -> Value {
        serde_json::to_value(store).unwrap()
    }

    #[test]
    fn manifest_and_snapshot_keep_the_frozen_wire_format() {
        let mut value = manifest(vec![preset("Game")]);
        value.icc_files.push(file("Display.icc", 0));
        value.process_rules = vec![rule("game.exe", "Game")];
        value.shortcuts = vec![shortcut("Ctrl+1", "Game")];
        let json = serde_json::to_value(&value).unwrap();
        assert_eq!(json["schemaVersion"], 1);
        assert_eq!(json["iccFiles"][0]["sizeBytes"], 132);
        assert_eq!(json["presets"][0]["digital_vibrance"], 60);
        assert_eq!(json["processRules"][0]["process_name"], "game.exe");
        assert!(json.get("schema_version").is_none());
        assert!(serde_json::to_value(manifest(vec![]))
            .unwrap()
            .get("processRules")
            .is_none());
        let snapshot: SyncSnapshot = serde_json::from_value(json!({
            "revision": 0, "updatedAt": null, "manifest": null
        }))
        .unwrap();
        assert_eq!(snapshot.revision, 0);
        assert!(snapshot.manifest.is_none());
        assert_eq!(
            serde_json::to_value(snapshot).unwrap()["updatedAt"],
            Value::Null
        );
    }

    #[test]
    fn icc_names_reject_windows_paths_ads_and_reserved_devices() {
        for name in [
            "",
            ".icc",
            "..",
            "../a.icc",
            "a\\b.icc",
            "C:display.icc",
            "display.icc:payload.icc",
            "CON.icc",
            "prn.icm",
            "AUX.more.icc",
            "NUL.icc",
            "COM1.icc",
            "lpt9.ICM",
            "COM¹.icc",
            "LPT³.icm",
            "CON .icc",
            "CONIN$.icc",
            "CONOUT$.icm",
            " display.icc",
            "display.icc ",
            "display.icc.",
            "a?.icc",
            "a\0.icc",
            "a\n.icc",
            "display.exe",
            "display.icc/other.icc",
        ] {
            assert!(!valid_icc_name(name), "accepted unsafe name {name:?}");
        }
        assert!(!valid_icc_name(&format!("{}.icc", "a".repeat(252))));
        for name in [
            "Display.ICC",
            "显示器.icm",
            "sRGB Color Space Profile.icm",
            "COM10.icc",
            "normal.profile.icc",
        ] {
            assert!(valid_icc_name(name), "rejected safe name {name:?}");
        }
    }

    #[test]
    fn sha256_matches_a_known_digest() {
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn icc_validation_rejects_bad_headers_lengths_and_tag_boundaries() {
        assert!(validate_icc_bytes(&icc_bytes(0)).is_ok());
        assert!(validate_icc_bytes(&[0; 127]).is_err());
        assert!(validate_icc_bytes(&vec![0; 2 * 1024 * 1024 + 1]).is_err());
        let mut bytes = icc_bytes(0);
        bytes[36] = 0;
        assert!(validate_icc_bytes(&bytes).is_err());
        bytes = icc_bytes(0);
        bytes[..4].copy_from_slice(&133u32.to_be_bytes());
        assert!(validate_icc_bytes(&bytes).is_err());
        bytes = icc_bytes(0);
        bytes[128..132].copy_from_slice(&1u32.to_be_bytes());
        assert!(validate_icc_bytes(&bytes).is_err());
    }

    #[test]
    fn manifest_rejects_bad_versions_reserved_and_case_colliding_presets() {
        assert!(validate_manifest(&manifest(vec![preset("Game")])).is_ok());
        let mut value = manifest(vec![]);
        value.schema_version = 2;
        assert!(validate_manifest(&value).is_err());
        for name in [
            "__default__",
            "__DEFAULT__",
            "__settings__",
            "",
            " ",
            "bad\nname",
        ] {
            assert!(
                validate_manifest(&manifest(vec![preset(name)])).is_err(),
                "{name:?}"
            );
        }
        assert!(validate_manifest(&manifest(vec![preset("Game"), preset("gAME")])).is_err());
        assert!(validate_manifest(&manifest(
            (0..257).map(|n| preset(&format!("p{n}"))).collect()
        ))
        .is_err());
    }

    #[test]
    fn manifest_checks_all_numeric_ranges_and_resolution_format() {
        for (field, low, high) in [
            ("brightness", -125, 125),
            ("contrast", -82, 82),
            ("digital_vibrance", 0, 100),
            ("rgb_r", -100, 100),
            ("rgb_g", -100, 100),
            ("rgb_b", -100, 100),
        ] {
            for (number, accepted) in [
                (low, true),
                (high, true),
                (low - 1, false),
                (high + 1, false),
            ] {
                let mut json = serde_json::to_value(preset("Game")).unwrap();
                json[field] = json!(number);
                let config = serde_json::from_value(json).unwrap();
                assert_eq!(
                    validate_manifest(&manifest(vec![config])).is_ok(),
                    accepted,
                    "{field}={number}"
                );
            }
        }
        for number in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY, 0.39, 2.81] {
            let mut config = preset("Game");
            config.gamma = number;
            assert!(validate_manifest(&manifest(vec![config])).is_err());
        }
        for number in [0.4, 2.8] {
            let mut config = preset("Game");
            config.gamma = number;
            assert!(validate_manifest(&manifest(vec![config])).is_ok());
        }
        for (resolution, accepted) in [
            ("1920x1080", true),
            ("1024x768@60", true),
            ("", false),
            ("0x1080", false),
            ("1920x0", false),
            ("1920x1080@0", false),
            ("1920x1080@", false),
            ("1920x1080@60@75", false),
            ("-1x1080", false),
            ("1920 x 1080", false),
            ("+1920x1080", false),
            ("1920x1080@59.94", false),
        ] {
            let mut config = preset("Game");
            config.resolution = Some(resolution.into());
            assert_eq!(
                validate_manifest(&manifest(vec![config])).is_ok(),
                accepted,
                "{resolution}"
            );
        }
    }

    #[test]
    fn manifest_preserves_aliases_but_rejects_bad_hashes_sizes_and_missing_references() {
        let mut value = manifest(vec![preset("Game")]);
        value.presets[0].icc_profile = Some("DISPLAY.ICC".into());
        value.icc_files = vec![file("display.icc", 0), file("alias.icm", 0)];
        assert!(validate_manifest(&value).is_ok());
        value.icc_files[1].name = "DISPLAY.icc".into();
        assert!(validate_manifest(&value).is_err());
        value.icc_files.pop();
        value.icc_files[0].sha256 = "A".repeat(64);
        assert!(validate_manifest(&value).is_err());
        value.icc_files[0] = file("display.icc", 0);
        for size in [0, 127, 2 * 1024 * 1024 + 1] {
            value.icc_files[0].size_bytes = size;
            assert!(validate_manifest(&value).is_err());
        }
        value.icc_files[0] = file("display.icc", 0);
        value.icc_files.push(file("alias.icc", 0));
        value.icc_files[1].size_bytes += 1;
        assert!(validate_manifest(&value).is_err());
        value.icc_files.clear();
        assert!(validate_manifest(&value).is_err());
        value.presets[0].icc_profile = Some("../display.icc".into());
        assert!(validate_manifest(&value).is_err());
    }

    #[test]
    fn manifest_quota_counts_unique_content_instead_of_aliases() {
        let mut value = manifest(vec![]);
        value.icc_files = (0..256)
            .map(|n| IccFile {
                name: format!("alias{n}.icc"),
                sha256: "a".repeat(64),
                size_bytes: 2 * 1024 * 1024,
            })
            .collect();
        assert!(validate_manifest(&value).is_ok());
        value.icc_files.push(file("overflow.icc", 0));
        assert!(validate_manifest(&value).is_err());
        value.icc_files = (0..64)
            .map(|n| IccFile {
                name: format!("unique{n}.icc"),
                sha256: format!("{n:064x}"),
                size_bytes: 2 * 1024 * 1024,
            })
            .collect();
        assert!(validate_manifest(&value).is_ok());
        value.icc_files.push(file("over-quota.icc", 0));
        assert!(validate_manifest(&value).is_err());
    }

    #[test]
    fn manifest_json_is_bounded() {
        let mut config = preset("Game");
        config.icon = Some("x".repeat(2 * 1024 * 1024));
        assert!(validate_manifest(&manifest(vec![config])).is_err());
    }

    #[test]
    fn scan_captures_unused_files_aliases_and_automation_without_default() {
        let dir = TestDir::new();
        dir.write("z-unused.ICM", &icc_bytes(1));
        dir.write("display.icc", &icc_bytes(0));
        dir.write("alias.icm", &icc_bytes(0));
        dir.write("notes.txt", b"ignored");
        let mut store = AppStore::default();
        let mut config = preset("Game");
        config.icc_profile = Some("DISPLAY.ICC".into());
        store.presets = vec![preset("__default__"), config];
        store.settings.process_rules.push(rule("game.exe", "Game"));
        store.settings.shortcuts.push(shortcut("Ctrl+1", "Game"));
        let before = store_json(&store);
        let scan = scan_local(&store, &dir.0).unwrap();
        assert!(scan.can_upload, "{:?}", scan.warnings);
        assert_eq!(scan.manifest.presets.len(), 1);
        assert_eq!(
            scan.manifest
                .icc_files
                .iter()
                .map(|file| file.name.as_str())
                .collect::<Vec<_>>(),
            vec!["alias.icm", "display.icc", "z-unused.ICM"]
        );
        assert_eq!(scan.bytes_by_sha.len(), 2);
        assert_eq!(scan.bytes_by_sha[&sha256_hex(&icc_bytes(0))], icc_bytes(0));
        assert_eq!(scan.manifest.process_rules.len(), 1);
        assert_eq!(scan.manifest.shortcuts.len(), 1);
        assert_eq!(store_json(&store), before);
        dir.write("display.icc", &icc_bytes(9));
        assert_eq!(scan.bytes_by_sha[&sha256_hex(&icc_bytes(0))], icc_bytes(0));
    }

    #[test]
    fn scan_warns_and_skips_bad_files_and_blocks_referenced_failures() {
        let dir = TestDir::new();
        dir.write("good.icc", &icc_bytes(0));
        dir.write("bad.icc", b"broken");
        dir.write("oversized.icm", &vec![0; 2 * 1024 * 1024 + 1]);
        fs::create_dir(dir.0.join("directory.icc")).unwrap();
        let mut store = AppStore::default();
        let scan = scan_local(&store, &dir.0).unwrap();
        assert!(scan.can_upload);
        assert_eq!(scan.manifest.icc_files.len(), 1);
        for name in ["bad.icc", "oversized.icm", "directory.icc"] {
            assert!(scan.warnings.iter().any(|warning| warning.contains(name)));
        }
        for name in ["bad.icc", "missing.icc", "oversized.icm", "../good.icc"] {
            let mut config = preset("Game");
            config.icc_profile = Some(name.into());
            store.presets = vec![config];
            let scan = scan_local(&store, &dir.0).unwrap();
            assert!(!scan.can_upload, "accepted missing reference {name}");
            assert!(scan.warnings.iter().any(|warning| warning.contains(name)));
        }
    }

    #[test]
    fn scan_version_covers_full_store_inventory_and_invalid_file_content() {
        let dir = TestDir::new();
        dir.write("display.icc", &icc_bytes(0));
        dir.write("bad.icc", b"bad1");
        let mut store = AppStore::default();
        store.presets.push(preset("__default__"));
        let version = scan_local(&store, &dir.0).unwrap().local_version;
        assert_eq!(version.len(), 64);
        assert_eq!(scan_local(&store, &dir.0).unwrap().local_version, version);
        store.settings.autostart = true;
        assert_ne!(scan_local(&store, &dir.0).unwrap().local_version, version);
        store.settings.autostart = false;
        store.presets[0].rgb_b = 10;
        assert_ne!(scan_local(&store, &dir.0).unwrap().local_version, version);
        store.presets[0].rgb_b = 0;
        dir.write("bad.icc", b"bad2");
        assert_ne!(scan_local(&store, &dir.0).unwrap().local_version, version);
        dir.write("bad.icc", b"bad1");
        dir.write("display.icc", &icc_bytes(1));
        assert_ne!(scan_local(&store, &dir.0).unwrap().local_version, version);
        dir.write("display.icc", &icc_bytes(0));
        dir.write("alias.icm", &icc_bytes(0));
        assert_ne!(scan_local(&store, &dir.0).unwrap().local_version, version);
    }

    #[test]
    fn scan_directory_failure_is_not_an_empty_successful_backup() {
        let dir = TestDir::new();
        assert!(scan_local(&AppStore::default(), &dir.0.join("absent")).is_err());
    }

    #[test]
    fn merge_preserves_local_default_and_settings_and_reuses_identical_presets() {
        let mut store = AppStore {
            version: 7,
            default_preset: Some("__default__".into()),
            presets: vec![preset("__default__"), preset("Game")],
            ..AppStore::default()
        };
        store.settings.autostart = true;
        store.settings.api_env = "staging".into();
        let before = store_json(&store);
        let remote = manifest(vec![preset("Game"), preset("Movie")]);
        let (merged, summary) = merge_manifest(&store, &remote, &HashMap::new(), false).unwrap();
        assert_eq!(summary.restored_presets, 1);
        assert_eq!(merged.version, store.version);
        assert_eq!(merged.default_preset, store.default_preset);
        assert_eq!(store_json(&merged)["settings"], before["settings"]);
        assert_eq!(store_json(&merged)["presets"][0], before["presets"][0]);
        assert_eq!(store_json(&store), before);
        let (again, summary) = merge_manifest(&merged, &remote, &HashMap::new(), false).unwrap();
        assert_eq!(summary.restored_presets, 0);
        assert_eq!(store_json(&again), store_json(&merged));
    }

    #[test]
    fn merge_renames_parameter_conflicts_and_is_idempotent() {
        let store = AppStore {
            presets: vec![preset("GAME"), preset("Game（云端）")],
            ..AppStore::default()
        };
        let mut cloud = preset("Game");
        cloud.rgb_r = 1;
        let remote = manifest(vec![cloud.clone()]);
        let (merged, summary) = merge_manifest(&store, &remote, &HashMap::new(), false).unwrap();
        assert_eq!(summary.restored_presets, 1);
        assert_eq!(merged.presets.len(), 3);
        assert_eq!(merged.presets[2].name, "Game（云端 2）");
        assert_eq!(merged.presets[2].rgb_r, 1);
        let (again, summary) = merge_manifest(&merged, &remote, &HashMap::new(), false).unwrap();
        assert_eq!(summary.restored_presets, 0);
        assert_eq!(store_json(&again), store_json(&merged));
        let (once, _) = merge_manifest(
            &AppStore {
                presets: vec![preset("Game")],
                ..AppStore::default()
            },
            &remote,
            &HashMap::new(),
            false,
        )
        .unwrap();
        assert_eq!(once.presets[1].name, "Game（云端）");
    }

    #[test]
    fn merge_maps_icc_names_case_insensitively_before_comparing_presets() {
        let mut local_config = preset("game");
        local_config.icc_profile = Some("Installed.icm".into());
        let store = AppStore {
            presets: vec![local_config],
            ..AppStore::default()
        };
        let mut cloud = preset("Game");
        cloud.icc_profile = Some("CLOUD.ICC".into());
        let mut remote = manifest(vec![cloud]);
        remote.icc_files = vec![file("cloud.icc", 0)];
        let mapping = HashMap::from([("Cloud.Icc".into(), "installed.ICM".into())]);
        let (merged, summary) = merge_manifest(&store, &remote, &mapping, false).unwrap();
        assert_eq!(summary.restored_presets, 0);
        assert_eq!(store_json(&merged), store_json(&store));
        let (merged, _) = merge_manifest(&AppStore::default(), &remote, &mapping, false).unwrap();
        assert_eq!(
            merged.presets[0].icc_profile.as_deref(),
            Some("installed.ICM")
        );
        assert!(merge_manifest(&store, &remote, &HashMap::new(), false).is_err());
        assert!(merge_manifest(
            &store,
            &remote,
            &HashMap::from([("cloud.icc".into(), "../unsafe.icc".into())]),
            false
        )
        .is_err());
    }

    #[test]
    fn merge_rejects_conflicting_file_mappings_without_changing_local_store() {
        let store = AppStore::default();
        let before = store_json(&store);
        let mut remote = manifest(vec![preset("Game")]);
        remote.presets[0].icc_profile = Some("cloud.icc".into());
        remote.icc_files = vec![file("cloud.icc", 0)];
        let mapping = HashMap::from([
            ("cloud.icc".into(), "one.icc".into()),
            ("CLOUD.ICC".into(), "two.icc".into()),
        ]);
        assert!(merge_manifest(&store, &remote, &mapping, true).is_err());
        remote.presets[0].gamma = f64::INFINITY;
        assert!(merge_manifest(&store, &remote, &HashMap::new(), true).is_err());
        assert_eq!(store_json(&store), before);
    }

    #[test]
    fn automation_is_opt_in_and_remaps_presets_with_new_rule_ids() {
        let mut store = AppStore::default();
        store.presets.push(preset("Game"));
        let mut config = preset("Game");
        config.brightness += 1;
        let mut remote = manifest(vec![config]);
        remote.process_rules = vec![rule("game.exe", "GAME")];
        remote.shortcuts = vec![shortcut("Ctrl+Shift+1", "game")];
        let (excluded, _) = merge_manifest(&store, &remote, &HashMap::new(), false).unwrap();
        assert!(excluded.settings.process_rules.is_empty());
        assert!(excluded.settings.shortcuts.is_empty());
        let (merged, _) = merge_manifest(&store, &remote, &HashMap::new(), true).unwrap();
        let added = &merged.settings.process_rules[0];
        assert_eq!(added.config_name, "Game（云端）");
        assert_ne!(added.id, "cloud-rule-id");
        assert!(uuid::Uuid::parse_str(&added.id).is_ok());
        assert_eq!(merged.settings.shortcuts[0].config_name, "Game（云端）");
        let (again, summary) = merge_manifest(&merged, &remote, &HashMap::new(), true).unwrap();
        assert_eq!(summary.restored_presets, 0);
        assert!(summary.warnings.is_empty(), "{:?}", summary.warnings);
        assert_eq!(store_json(&again), store_json(&merged));
    }

    #[test]
    fn automation_conflicts_preserve_local_rules_and_shortcuts() {
        let mut store = AppStore {
            presets: vec![preset("Local"), preset("Other")],
            ..AppStore::default()
        };
        store.settings.process_rules.push(rule("GAME.EXE", "Local"));
        store.settings.shortcuts = vec![
            shortcut("Ctrl+Shift+1", "Local"),
            shortcut("Ctrl+2", "Other"),
        ];
        let before = store_json(&store)["settings"].clone();
        let mut remote = manifest(vec![preset("Cloud"), preset("Other")]);
        remote.process_rules = vec![rule("game.exe", "Cloud"), rule("new.exe", "absent")];
        remote.shortcuts = vec![
            shortcut("shift+ctrl+1", "Cloud"),
            shortcut("Ctrl+3", "OTHER"),
            shortcut("Ctrl+4", "absent"),
            shortcut("", "Cloud"),
        ];
        let (merged, summary) = merge_manifest(&store, &remote, &HashMap::new(), true).unwrap();
        assert_eq!(store_json(&merged)["settings"], before);
        assert_eq!(summary.warnings.len(), 6, "{:?}", summary.warnings);
    }

    #[test]
    fn identical_process_rules_ignore_remote_ids_and_do_not_duplicate() {
        let mut store = AppStore::default();
        store.presets.push(preset("Game"));
        let mut local_rule = rule("GAME.EXE", "Game");
        local_rule.id = "keep-local-id".into();
        store.settings.process_rules.push(local_rule);
        let mut remote = manifest(vec![preset("Game")]);
        remote.process_rules = vec![rule("game.exe", "game"), rule("game.exe", "GAME")];
        let (merged, summary) = merge_manifest(&store, &remote, &HashMap::new(), true).unwrap();
        assert_eq!(merged.settings.process_rules.len(), 1);
        assert_eq!(merged.settings.process_rules[0].id, "keep-local-id");
        assert!(summary.warnings.is_empty());
        assert_eq!(store_json(&merged), store_json(&store));
    }

    #[test]
    fn windows_name_limit_counts_utf16_units_and_reserved_names_ignore_padding() {
        assert!(valid_icc_name(&format!("{}.icc", "显".repeat(251))));
        assert!(!valid_icc_name(&format!("{}.icc", "😀".repeat(126))));
        assert!(validate_manifest(&manifest(vec![preset(" __default__ ")])).is_err());
        assert!(validate_manifest(&manifest(vec![preset("__settings__")])).is_err());
    }

    #[test]
    fn manifest_resolution_matches_server_length_and_case_constraints() {
        for (resolution, accepted) in [
            ("1920X1080@144", true),
            ("99999x99999@9999", true),
            ("100000x1080", false),
            ("1920x1080@10000", false),
            ("01920x1080", false),
        ] {
            let mut config = preset("Game");
            config.resolution = Some(resolution.into());
            assert_eq!(
                validate_manifest(&manifest(vec![config])).is_ok(),
                accepted,
                "{resolution}"
            );
        }
    }

    #[test]
    fn manifest_rejects_invalid_automation_but_merge_warns_and_skips_it() {
        let mut remote = manifest(vec![preset("Game")]);
        remote.process_rules = vec![rule("game.exe", "missing")];
        assert!(validate_manifest(&remote).is_err());
        let (merged, summary) =
            merge_manifest(&AppStore::default(), &remote, &HashMap::new(), true).unwrap();
        assert!(merged.settings.process_rules.is_empty());
        assert_eq!(summary.warnings.len(), 1);
        remote.process_rules.clear();
        remote.shortcuts = vec![shortcut("Ctrl+1", "missing")];
        assert!(validate_manifest(&remote).is_err());
        remote.shortcuts = vec![shortcut("Ctrl+1", "Game"), shortcut("ctrl+1", "Game")];
        assert!(validate_manifest(&remote).is_err());
        remote.shortcuts.clear();
        remote.process_rules = vec![rule("game.exe", "Game"), rule("other.exe", "Game")];
        assert!(
            validate_manifest(&remote).is_err(),
            "duplicate rule ids accepted"
        );
    }

    #[test]
    fn merge_can_target_the_existing_local_default_without_replacing_it() {
        let mut store = AppStore {
            default_preset: Some("__default__".into()),
            ..AppStore::default()
        };
        store.presets.push(preset("__default__"));
        let mut remote = manifest(vec![]);
        remote.process_rules = vec![rule("game.exe", "__default__")];
        remote.shortcuts = vec![shortcut("Ctrl+1", "__default__")];
        assert!(validate_manifest(&remote).is_ok());
        let (merged, summary) = merge_manifest(&store, &remote, &HashMap::new(), true).unwrap();
        assert!(summary.warnings.is_empty());
        assert_eq!(merged.settings.process_rules[0].config_name, "__default__");
        assert_eq!(merged.settings.shortcuts[0].config_name, "__default__");
        assert_eq!(
            store_json(&merged)["presets"],
            store_json(&store)["presets"]
        );
    }

    #[test]
    fn scan_exposes_quota_failures_without_truncating_valid_inventory() {
        let dir = TestDir::new();
        for number in 0..257 {
            dir.write(&format!("alias{number:03}.icc"), &icc_bytes(0));
        }
        let scan = scan_local(&AppStore::default(), &dir.0).unwrap();
        assert!(!scan.can_upload);
        assert_eq!(scan.manifest.icc_files.len(), 257);
        assert_eq!(scan.bytes_by_sha.len(), 1);
        assert!(scan.warnings.iter().any(|warning| warning.contains("256")));
    }

    #[test]
    fn skipped_oversized_inventory_uses_metadata_without_capturing_content() {
        let dir = TestDir::new();
        let bytes = vec![0; 2 * 1024 * 1024 + 32];
        dir.write("oversized.icc", &bytes);
        let before = fs::metadata(dir.0.join("oversized.icc"))
            .unwrap()
            .modified()
            .unwrap();
        let version = scan_local(&AppStore::default(), &dir.0)
            .unwrap()
            .local_version;
        let mut changed = bytes;
        *changed.last_mut().unwrap() = 1;
        dir.write("oversized.icc", &changed);
        File::options()
            .write(true)
            .open(dir.0.join("oversized.icc"))
            .unwrap()
            .set_modified(before)
            .unwrap();
        let scan = scan_local(&AppStore::default(), &dir.0).unwrap();
        assert!(scan.bytes_by_sha.is_empty());
        assert_eq!(scan.local_version, version);
        File::options()
            .write(true)
            .open(dir.0.join("oversized.icc"))
            .unwrap()
            .set_len(changed.len() as u64 + 1)
            .unwrap();
        assert_ne!(
            scan_local(&AppStore::default(), &dir.0)
                .unwrap()
                .local_version,
            version
        );
    }

    #[test]
    fn mapping_different_content_to_one_local_filename_is_rejected() {
        let mut remote = manifest(vec![preset("One"), preset("Two")]);
        remote.presets[0].icc_profile = Some("one.icc".into());
        remote.presets[1].icc_profile = Some("two.icc".into());
        remote.icc_files = vec![file("one.icc", 0), file("two.icc", 1)];
        let mapping = HashMap::from([
            ("one.icc".into(), "installed.icc".into()),
            ("two.icc".into(), "INSTALLED.ICC".into()),
        ]);
        assert!(merge_manifest(&AppStore::default(), &remote, &mapping, false).is_err());
    }

    #[test]
    fn scan_normalizes_legacy_default_icc_sentinels_and_keeps_raw_store_version() {
        let dir = TestDir::new();
        for name in ["", "Default", "Default.icc", "  Default.icc  "] {
            let mut config = preset("Game");
            config.icc_profile = Some(name.into());
            let store = AppStore {
                presets: vec![config],
                ..AppStore::default()
            };
            let scan = scan_local(&store, &dir.0).unwrap();
            assert!(scan.can_upload, "{name:?}: {:?}", scan.warnings);
            assert!(scan.manifest.presets[0].icc_profile.is_none());
            assert_eq!(store.presets[0].icc_profile.as_deref(), Some(name));
        }
        let mut store = AppStore {
            presets: vec![preset("Game")],
            ..AppStore::default()
        };
        let version = scan_local(&store, &dir.0).unwrap().local_version;
        store.presets[0].icc_profile = Some("Default".into());
        assert_ne!(scan_local(&store, &dir.0).unwrap().local_version, version);
        store.presets[0].icc_profile = Some("default.icc".into());
        assert!(
            !scan_local(&store, &dir.0).unwrap().can_upload,
            "runtime sentinel matching is case sensitive"
        );
    }

    #[test]
    fn merge_reuses_legacy_no_icc_presets_without_duplicates() {
        let mut store = AppStore {
            presets: vec![preset("Game")],
            ..AppStore::default()
        };
        store.presets[0].icc_profile = Some("Default.icc".into());
        let remote = manifest(vec![preset("Game")]);
        let (merged, summary) = merge_manifest(&store, &remote, &HashMap::new(), false).unwrap();
        assert_eq!(summary.restored_presets, 0);
        assert_eq!(store_json(&merged), store_json(&store));
    }

    #[test]
    fn scan_color_only_upload_is_not_blocked_by_invalid_or_oversized_automation() {
        let dir = TestDir::new();
        let mut store = AppStore {
            presets: vec![preset("Game")],
            ..AppStore::default()
        };
        store.settings.process_rules = vec![rule("game.exe", "missing")];
        store.settings.shortcuts = vec![shortcut("Ctrl+1", "missing")];
        let mut scan = scan_local(&store, &dir.0).unwrap();
        assert!(scan.can_upload, "{:?}", scan.warnings);
        assert_eq!(scan.manifest.process_rules.len(), 1);
        assert!(validate_manifest(&scan.manifest).is_err());
        scan.manifest.process_rules.clear();
        scan.manifest.shortcuts.clear();
        assert!(validate_manifest(&scan.manifest).is_ok());

        store.settings.process_rules = vec![rule(&"x".repeat(2 * 1024 * 1024), "Game")];
        store.settings.shortcuts.clear();
        let mut scan = scan_local(&store, &dir.0).unwrap();
        assert!(scan.can_upload, "{:?}", scan.warnings);
        assert!(validate_manifest(&scan.manifest).is_err());
        scan.manifest.process_rules.clear();
        assert!(validate_manifest(&scan.manifest).is_ok());
    }

    #[test]
    fn automation_entry_count_is_bounded_by_json_size_like_the_server() {
        let mut value = manifest(vec![preset("Game")]);
        value.process_rules = (0..257)
            .map(|number| {
                let mut rule = rule(&format!("game{number}.exe"), "Game");
                rule.id = format!("rule{number}");
                rule
            })
            .collect();
        assert!(validate_manifest(&value).is_ok());
        value.shortcuts = (0..257)
            .map(|number| shortcut(&format!("Ctrl+{number}"), "Game"))
            .collect();
        assert!(validate_manifest(&value).is_ok());
    }

    #[test]
    fn merge_restores_default_automation_into_an_empty_store_without_creating_a_default() {
        let local = AppStore::default();
        let mut remote = manifest(vec![]);
        remote.process_rules = vec![rule("game.exe", "__DEFAULT__")];
        remote.shortcuts = vec![shortcut("Ctrl+1", "__default__")];
        assert!(validate_manifest(&remote).is_ok());

        let (merged, summary) = merge_manifest(&local, &remote, &HashMap::new(), true).unwrap();
        assert!(summary.warnings.is_empty(), "{:?}", summary.warnings);
        assert_eq!(summary.restored_presets, 0);
        assert!(merged.presets.is_empty());
        assert!(merged.default_preset.is_none());
        assert_eq!(merged.settings.process_rules.len(), 1);
        assert_eq!(merged.settings.process_rules[0].config_name, "__default__");
        assert_ne!(merged.settings.process_rules[0].id, "cloud-rule-id");
        assert_eq!(merged.settings.shortcuts.len(), 1);
        assert_eq!(merged.settings.shortcuts[0].config_name, "__default__");
        assert!(local.settings.process_rules.is_empty());
        assert!(local.settings.shortcuts.is_empty());

        let (again, summary) = merge_manifest(&merged, &remote, &HashMap::new(), true).unwrap();
        assert!(summary.warnings.is_empty(), "{:?}", summary.warnings);
        assert_eq!(store_json(&again), store_json(&merged));
    }

    fn manifest_with_json_bytes(size: usize) -> SyncManifest {
        let mut value = manifest(vec![preset("Game")]);
        value.presets[0].icon = Some(String::new());
        let base = serde_json::to_vec(&value).unwrap().len();
        value.presets[0].icon = Some("x".repeat(size.checked_sub(base).unwrap()));
        assert_eq!(serde_json::to_vec(&value).unwrap().len(), size);
        value
    }

    #[test]
    fn manifest_effective_limit_accepts_exact_payload_and_leaves_envelope_room() {
        let size = 2 * 1024 * 1024 - 16 * 1024;
        let value = manifest_with_json_bytes(size);
        assert!(validate_manifest(&value).is_ok());
        let prepare = json!({"baseRevision": u64::MAX, "manifest": value});
        assert!(serde_json::to_vec(&prepare).unwrap().len() < 2 * 1024 * 1024);
        let snapshot = SyncSnapshot {
            revision: u64::MAX,
            updated_at: Some("2026-11-20T12:34:56.123456789Z".into()),
            manifest: Some(value),
        };
        let encoded = serde_json::to_vec(&snapshot).unwrap();
        assert!(encoded.len() < 2 * 1024 * 1024);
        let decoded: SyncSnapshot = serde_json::from_slice(&encoded).unwrap();
        assert!(validate_manifest(decoded.manifest.as_ref().unwrap()).is_ok());
    }

    #[test]
    fn manifest_effective_limit_rejects_one_byte_over_reserved_budget() {
        let value = manifest_with_json_bytes(2 * 1024 * 1024 - 16 * 1024 + 1);
        assert!(validate_manifest(&value).is_err());
    }

    #[test]
    fn unicode_lowercase_uses_full_string_mapping_for_dotted_i_and_final_sigma() {
        for (input, expected) in [
            ("İ", "i\u{307}"),
            ("I", "i"),
            ("ΟΣ", "ος"),
            ("Σ", "σ"),
            ("ΟΣ.icc", "οσ.icc"),
            ("S.icc", "s.icc"),
            ("ſ.icc", "ſ.icc"),
        ] {
            assert_eq!(fold(input), expected, "{input}");
        }
        assert!(validate_manifest(&manifest(vec![preset("İ"), preset("i")])).is_ok());
        assert!(validate_manifest(&manifest(vec![preset("İ"), preset("i\u{307}")])).is_err());
        assert!(validate_manifest(&manifest(vec![preset("ΟΣ"), preset("ος")])).is_err());

        let mut remote = manifest(vec![preset("İ"), preset("ΟΣ")]);
        let mut greek = rule("greek.exe", "ος");
        greek.id = "greek-rule".into();
        remote.process_rules = vec![rule("dotted.exe", "i\u{307}"), greek];
        remote.shortcuts = vec![shortcut("Ctrl+1", "i\u{307}"), shortcut("Ctrl+2", "ος")];
        assert!(validate_manifest(&remote).is_ok());
        let (merged, summary) =
            merge_manifest(&AppStore::default(), &remote, &HashMap::new(), true).unwrap();
        assert!(summary.warnings.is_empty(), "{:?}", summary.warnings);
        assert_eq!(merged.settings.process_rules[0].config_name, "İ");
        assert_eq!(merged.settings.process_rules[1].config_name, "ΟΣ");
        assert_eq!(merged.settings.shortcuts[0].config_name, "İ");
        assert_eq!(merged.settings.shortcuts[1].config_name, "ΟΣ");
        remote.process_rules[1].config_name = "οσ".into();
        assert!(validate_manifest(&remote).is_err());

        let mut files = manifest(vec![]);
        files.icc_files = vec![file("S.icc", 0), file("ſ.icc", 1)];
        assert!(validate_manifest(&files).is_ok());
    }

    #[test]
    fn manifest_budget_counts_go_escaped_unicode_separators() {
        let budget = 2 * 1024 * 1024 - 16 * 1024;
        let mut value = manifest(vec![preset("Game")]);
        value.presets[0].icon = Some(String::new());
        let base = serde_json::to_vec(&value).unwrap().len();
        for separator in ['\u{2028}', '\u{2029}'] {
            let mut icon = separator.to_string().repeat((budget - base) / 6);
            icon.push_str(&"x".repeat((budget - base) % 6));
            value.presets[0].icon = Some(icon);
            let encoded = serde_json::to_string(&value).unwrap();
            let server_encoded = encoded.replace(
                separator,
                if separator == '\u{2028}' {
                    "\\u2028"
                } else {
                    "\\u2029"
                },
            );
            assert_eq!(server_encoded.len(), budget);
            assert!(validate_manifest(&value).is_ok());
            value.presets[0].icon.as_mut().unwrap().push('x');
            assert!(
                validate_manifest(&value).is_err(),
                "accepted separator-expanded payload over budget"
            );
        }
    }

    #[test]
    fn manifest_budget_counts_separators_split_between_writer_calls() {
        let budget = 2 * 1024 * 1024 - 16 * 1024;
        for split in 1..3 {
            let mut writer = ManifestSizeLimit::default();
            writer.write_all(&vec![b'x'; budget - 6]).unwrap();
            let separator = "\u{2028}".as_bytes();
            writer.write_all(&separator[..split]).unwrap();
            writer.write_all(&separator[split..]).unwrap();
            assert!(writer.write_all(b"x").is_err());
        }
    }
}
