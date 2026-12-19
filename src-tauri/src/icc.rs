use base64::Engine;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use tauri::{Emitter, Manager};
use winreg::enums::*;
use winreg::RegKey;

/// ICC 单文件上限：与上传网关（Worker）和投稿链路保持一致，避免出现
/// 「客户端能选、服务端拒收」的错位。
const MAX_ICC_BYTES: usize = 2 * 1024 * 1024;

// 本应用的 ICC 文件写入与云恢复的最终复核共用锁；不会改变屏幕颜色。
static ICC_FILE_TRANSACTION: std::sync::Mutex<()> = std::sync::Mutex::new(());
pub(crate) fn lock_icc_files() -> Result<std::sync::MutexGuard<'static, ()>, String> {
    ICC_FILE_TRANSACTION.lock().map_err(|_| "ICC 文件状态锁不可用".into())
}

/// 系统 ICC 配置文件目录。Windows 通常在 C 盘，但系统可能装在其它盘符，
/// 用 %SystemRoot%（找不到时回退 C:\Windows）拼出真实路径。
pub(crate) fn color_dir() -> PathBuf {
    let root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".to_string());
    PathBuf::from(root).join("System32\\spool\\drivers\\color")
}

/// 判断文件是否为 ICC/ICM 配置（扩展名大小写不敏感）
fn is_icc_ext(path: &std::path::Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| {
            let e = e.to_ascii_lowercase();
            e == "icc" || e == "icm"
        })
        .unwrap_or(false)
}

/// 将打包的内置 ICC 文件安装到系统 ICC 目录（首次启动调用）
#[tauri::command]
pub fn install_builtin_icc_profiles(app: tauri::AppHandle) -> Result<u32, String> {
    let _files = lock_icc_files()?;
    let color_dir = color_dir();
    let resource_dir = app.path().resource_dir()
        .map_err(|e| format!("Failed to get resource dir: {}", e))?
        .join("icc");

    if !resource_dir.exists() {
        return Ok(0);
    }

    let mut count = 0u32;
    for entry in fs::read_dir(&resource_dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let src = entry.path();
        if src.extension().map(|e| e == "icc" || e == "icm").unwrap_or(false) {
            let dest = color_dir.join(entry.file_name());
            if !dest.exists() {
                fs::copy(&src, &dest).map_err(|e| format!("Failed to copy {:?}: {}", src, e))?;
                count += 1;
            }
        }
    }
    Ok(count)
}

#[derive(Debug, Serialize, Deserialize)]
pub struct IccProfile {
    pub name: String,
    pub path: String,
    pub is_active: bool,
    #[serde(default)]
    pub is_protected: bool,
}

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct DeleteIccResult {
    pub deleted_name: String,
    pub detached_presets: Vec<String>,
}

/// Windows 系统内置关键色彩配置文件，禁止在应用内删除以免破坏系统默认色彩管理。
pub(crate) fn is_protected_system_icc(name: &str) -> bool {
    matches!(
        name.trim().to_ascii_lowercase().as_str(),
        "srgb color space profile.icm" | "srgb iec61966-2.1.icc" | "rswop.icm"
    )
}

#[derive(Debug, Serialize, Deserialize, PartialEq)]
pub struct DisplayMonitor {
    pub name: String,
    pub device_id: String,
    pub pnp_id: String,
    pub is_primary: bool,
}

/// 从 EDID 数据解析 Monitor Name Descriptor (tag 0xFC)
fn parse_edid_monitor_name(edid: &[u8]) -> Option<String> {
    if edid.len() < 128 { return None; }
    // 4 个 18-byte descriptor blocks，从 offset 54 开始
    for i in 0..4 {
        let base = 54 + i * 18;
        if base + 18 > edid.len() { break; }
        // Monitor Name descriptor: 00 00 00 FC 00 ...
        if edid[base] == 0 && edid[base+1] == 0 && edid[base+2] == 0 && edid[base+3] == 0xFC {
            let name_bytes = &edid[base+5..base+18];
            let name = name_bytes.iter()
                .take_while(|&&b| b != b'\n' && b != 0)
                .map(|&b| b as char)
                .collect::<String>();
            let name = name.trim().to_string();
            if !name.is_empty() { return Some(name); }
        }
    }
    None
}

/// 从注册表 EDID 获取显示器型号名称
/// pnp_id 格式: \\?\DISPLAY#ACR0838#...#{...}  或  DISPLAY\ACR0838\...
pub(crate) fn get_monitor_name_from_edid(pnp_id: &str) -> Option<String> {
    let upper = pnp_id.to_uppercase();
    // 支持多种格式:
    //   MONITOR\ACR0838\{...}\0001        (EnumDisplayDevices 不带flag)
    //   \\?\DISPLAY#ACR0838#4&...#{...}   (带EDD_GET_DEVICE_INTERFACE_NAME)
    //   DISPLAY\ACR0838\...
    let hw_id = if let Some(pos) = upper.find("MONITOR\\") {
        let after = &pnp_id[pos + 8..];
        after.split('\\').next().unwrap_or("").to_string()
    } else if let Some(pos) = upper.find("DISPLAY#") {
        let after = &pnp_id[pos + 8..];
        after.split('#').next().unwrap_or("").to_string()
    } else if let Some(pos) = upper.find("DISPLAY\\") {
        let after = &pnp_id[pos + 8..];
        after.split('\\').next().unwrap_or("").to_string()
    } else {
        return None;
    };

    if hw_id.is_empty() { return None; }

    let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
    let enum_display = hklm.open_subkey_with_flags(
        format!("SYSTEM\\CurrentControlSet\\Enum\\DISPLAY\\{}", hw_id),
        KEY_READ,
    ).ok()?;

    for instance in enum_display.enum_keys().flatten() {
        let instance_key = enum_display.open_subkey_with_flags(&instance, KEY_READ).ok()?;
        let params = instance_key.open_subkey_with_flags("Device Parameters", KEY_READ).ok()?;
        let edid: Vec<u8> = params.get_raw_value("EDID").ok()?.bytes;
        if let Some(name) = parse_edid_monitor_name(&edid) {
            return Some(name);
        }
    }
    None
}

const DISPLAY_DEVICE_PRIMARY_DEVICE: u32 = 0x00000004;
const DISPLAY_DEVICE_ACTIVE: u32 = 0x00000001;
const CLASS_MONITOR: u32 = 0x6D6E7472; // 'mntr'

#[repr(C)]
#[allow(non_snake_case)]
struct DISPLAY_DEVICEW {
    cb: u32,
    DeviceName: [u16; 32],
    DeviceString: [u16; 128],
    StateFlags: u32,
    DeviceID: [u16; 128],
    DeviceKey: [u16; 128],
}

impl Default for DISPLAY_DEVICEW {
    fn default() -> Self {
        Self {
            cb: std::mem::size_of::<Self>() as u32,
            DeviceName: [0; 32],
            DeviceString: [0; 128],
            StateFlags: 0,
            DeviceID: [0; 128],
            DeviceKey: [0; 128],
        }
    }
}

fn u16_to_str(arr: &[u16]) -> String {
    let len = arr.iter().position(|&c| c == 0).unwrap_or(arr.len());
    String::from_utf16_lossy(&arr[..len])
}

fn active_monitor_pnp(monitors: impl IntoIterator<Item = (u32, String)>) -> String {
    // 同一输出下可能残留未启用的旧屏；枚举第 0 项不一定是当前活动监视器。
    monitors.into_iter()
        .find(|(flags, _)| flags & DISPLAY_DEVICE_ACTIVE != 0)
        .map(|(_, pnp)| pnp)
        .unwrap_or_default()
}

#[cfg(test)]
mod active_monitor_tests {
    use super::active_monitor_pnp;

    #[test]
    fn skips_inactive_monitor_before_active_monitor() {
        assert_eq!(
            active_monitor_pnp([
                (2, r"MONITOR\AOC2730\old".to_string()),
                (3, r"MONITOR\AOCB453\current".to_string()),
            ]),
            r"MONITOR\AOCB453\current",
        );
    }

    #[test]
    fn keeps_active_first_monitor() {
        assert_eq!(
            active_monitor_pnp([(1, "current".into()), (2, "old".into())]),
            "current",
        );
    }

    #[test]
    fn does_not_fall_back_to_inactive_monitor() {
        assert_eq!(active_monitor_pnp([(2, "old".into())]), "");
    }

    #[test]
    fn accepts_empty_monitor_list() {
        assert_eq!(active_monitor_pnp([]), "");
    }

    #[test]
    #[ignore = "requires an active AMD primary display; only reads driver state"]
    fn live_primary_amd_saturation_probe() {
        let monitor = super::enumerate_display_monitors().into_iter()
            .find(|monitor| monitor.is_primary).expect("active primary monitor");
        println!("monitor={monitor:?}");
        let (min, max, default, current) = crate::amd::get_saturation_info(&monitor.device_id)
            .expect("primary AMD display saturation is supported");
        println!("AMD saturation min={min} max={max} default={default} current={current}");
        assert!(max > min && (min..=max).contains(&current));
        crate::amd::shutdown();
    }
}

/// 枚举当前活动显示器（无日志、可高频调用）。
/// 显示器拓扑监听线程（display_watch）与 get_display_monitors 命令共用。
pub fn enumerate_display_monitors() -> Vec<DisplayMonitor> {
    let mut monitors = Vec::new();

    unsafe {
        let Ok(user32) = windows::Win32::System::LibraryLoader::LoadLibraryW(windows::core::w!("user32.dll")) else {
            eprintln!("ICC: Failed to load user32.dll for monitor enumeration");
            return monitors;
        };

        type FnEnumDisplayDevicesW = unsafe extern "system" fn(*const u16, u32, *mut DISPLAY_DEVICEW, u32) -> i32;
        if let Some(proc_addr) =
            windows::Win32::System::LibraryLoader::GetProcAddress(user32, windows::core::s!("EnumDisplayDevicesW"))
        {
            let enum_fn: FnEnumDisplayDevicesW = std::mem::transmute(proc_addr);

            let mut adapter_idx = 0;
            let mut adapter: DISPLAY_DEVICEW = Default::default();

            while enum_fn(std::ptr::null(), adapter_idx, &mut adapter, 0) != 0 {
                let is_primary = adapter.StateFlags & DISPLAY_DEVICE_PRIMARY_DEVICE != 0;
                let adapter_name_str = u16_to_str(&adapter.DeviceName);

                if adapter.StateFlags & DISPLAY_DEVICE_ACTIVE != 0 {
                    // 用不带 EDD flag 的第二层枚举拿 DeviceID（PnP 路径）
                    let pnp_id = active_monitor_pnp((0..).map_while(|index| {
                        let mut mon: DISPLAY_DEVICEW = Default::default();
                        (enum_fn(adapter.DeviceName.as_ptr(), index, &mut mon, 0) != 0)
                            .then(|| (mon.StateFlags, u16_to_str(&mon.DeviceID)))
                    }));

                    let model = get_monitor_name_from_edid(&pnp_id)
                        .unwrap_or_else(|| u16_to_str(&adapter.DeviceString));

                    let display_num: String = adapter_name_str
                        .chars()
                        .rev()
                        .take_while(|c| c.is_ascii_digit())
                        .collect::<String>()
                        .chars()
                        .rev()
                        .collect();

                    let label = if display_num.is_empty() {
                        model
                    } else {
                        format!("显示器 {} {}", display_num, model)
                    };

                    monitors.push(DisplayMonitor {
                        name: label,
                        device_id: adapter_name_str,
                        pnp_id,
                        is_primary,
                    });
                }

                adapter_idx += 1;
                adapter = Default::default();
            }
        } else {
            eprintln!("ICC: EnumDisplayDevicesW not found");
        }

        let _ = windows::Win32::Foundation::FreeLibrary(user32);
    }

    monitors
}

#[tauri::command]
pub fn get_display_monitors() -> Result<Vec<DisplayMonitor>, String> {
    let monitors = enumerate_display_monitors();
    eprintln!("ICC: Found {} monitors", monitors.len());
    Ok(monitors)
}

fn resolve_device_pnp(target: Option<String>) -> Result<String, String> {
    let monitors = get_display_monitors()?;

    if let Some(target_id) = target {
        // 用户传的是 device_id (如 \\.\DISPLAY1)，找到对应的 pnp_id
        if let Some(m) = monitors.iter().find(|m| m.device_id == target_id) {
            return Ok(m.pnp_id.clone());
        }
        if let Some(m) = monitors.iter().find(|m| m.pnp_id == target_id) {
            return Ok(m.pnp_id.clone());
        }
        return Err(format!("Monitor '{}' not found", target_id));
    }

    if let Some(m) = monitors.iter().find(|m| m.is_primary) {
        return Ok(m.pnp_id.clone());
    }

    monitors.first()
        .map(|m| m.pnp_id.clone())
        .ok_or("No monitors found".to_string())
}

// ---------- 显示模式（分辨率）枚举与安全切换 ----------
//
// 与 get_display_monitors 相同的动态加载模式：user32 的 EnumDisplaySettingsExW /
// ChangeDisplaySettingsExW 不通过 windows crate 静态链接。DEVMODEW 按 MSDN 布局
// 定义（联合体取显示器分支：POINTL + 2×DWORD 与打印机分支 8×SHORT 大小对齐一致，
// 总计 220 字节，由单元测试校验布局偏移）。
//
// 安全准则（避免 AMD 等驱动切分辨率花屏后写死注册表导致重启无法恢复）：
// 1. 枚举与切换严格过滤隔行（DM_INTERLACED）、灰度（DM_GRAYSCALE）、非匹配色深与
//    非当前旋转方向模式，并移除旧的 1024 上限截断；
// 2. 切换时直接复用 EnumDisplaySettingsExW 返回的完整 DEVMODEW（保留色深、标志、
//    缩放方式与驱动版本字段，清零 dmDriverExtra 防止越界读取），不从零手拼；
// 3. 任何切换均先以 dwFlags = 0 动态生效（绝不直接写 CDS_UPDATEREGISTRY），由后端
//    独立看门狗线程倒计时 15 秒等待用户确认；超时或退出未确认时自动还原原始 DEVMODEW，
//    仅在手动切换明确点击「保留」后才落盘注册表。

const ENUM_CURRENT_SETTINGS: u32 = 0xFFFF_FFFF;
const DM_POSITION: u32 = 0x0000_0020;
const DM_DISPLAYORIENTATION: u32 = 0x0000_0080;
const DM_BITSPERPEL: u32 = 0x0004_0000;
const DM_PELSWIDTH: u32 = 0x0008_0000;
const DM_PELSHEIGHT: u32 = 0x0010_0000;
const DM_DISPLAYFLAGS: u32 = 0x0020_0000;
const DM_DISPLAYFREQUENCY: u32 = 0x0040_0000;
const DM_DISPLAYFIXEDOUTPUT: u32 = 0x2000_0000;
const DM_GRAYSCALE: u32 = 0x0000_0001;
const DM_INTERLACED: u32 = 0x0000_0002;
const DMDFO_DEFAULT: u32 = 0;
const CDS_UPDATEREGISTRY: u32 = 0x0000_0001;
const CDS_TEST: u32 = 0x0000_0002;
const MAX_ENUM_DISPLAY_MODES: u32 = 8192;

/// 切换分辨率后等待用户确认保留的超时秒数（与 Windows 显示设置保持一致）。
const RESOLUTION_CONFIRM_TIMEOUT_SECS: u64 = 15;
/// 方案路径切换分辨率后给驱动/链路训练/DWM 的短暂稳定缓冲，避免 0ms 紧跟写入 ICC/LUT/ADLX。
pub(crate) const RESOLUTION_SETTLE_DELAY: std::time::Duration = std::time::Duration::from_millis(250);
/// 前端监听分辨率确认状态变更的事件名。
const RESOLUTION_CONFIRM_EVENT: &str = "resolution-confirmation-changed";

#[repr(C)]
#[derive(Clone, Copy)]
#[allow(non_snake_case)]
#[allow(clippy::upper_case_acronyms)]
struct DEVMODEW {
    dmDeviceName: [u16; 32],
    dmSpecVersion: u16,
    dmDriverVersion: u16,
    dmSize: u16,
    dmDriverExtra: u16,
    dmFields: u32,
    dmPosition: windows::Win32::Foundation::POINTL,
    dmDisplayOrientation: u32,
    dmDisplayFixedOutput: u32,
    dmColor: i16,
    dmDuplex: i16,
    dmYResolution: i16,
    dmTTOption: i16,
    dmCollate: i16,
    dmFormName: [u16; 32],
    dmLogPixels: u16,
    dmBitsPerPel: u32,
    dmPelsWidth: u32,
    dmPelsHeight: u32,
    dmDisplayFlags: u32,
    dmDisplayFrequency: u32,
    dmICMMethod: u32,
    dmICMIntent: u32,
    dmMediaType: u32,
    dmDitherType: u32,
    dmReserved1: u32,
    dmReserved2: u32,
    dmPanningWidth: u32,
    dmPanningHeight: u32,
}

impl Default for DEVMODEW {
    fn default() -> Self {
        Self {
            dmDeviceName: [0; 32],
            dmSpecVersion: 0,
            dmDriverVersion: 0,
            dmSize: std::mem::size_of::<Self>() as u16,
            dmDriverExtra: 0,
            dmFields: 0,
            dmPosition: windows::Win32::Foundation::POINTL { x: 0, y: 0 },
            dmDisplayOrientation: 0,
            dmDisplayFixedOutput: 0,
            dmColor: 0,
            dmDuplex: 0,
            dmYResolution: 0,
            dmTTOption: 0,
            dmCollate: 0,
            dmFormName: [0; 32],
            dmLogPixels: 0,
            dmBitsPerPel: 0,
            dmPelsWidth: 0,
            dmPelsHeight: 0,
            dmDisplayFlags: 0,
            dmDisplayFrequency: 0,
            dmICMMethod: 0,
            dmICMIntent: 0,
            dmMediaType: 0,
            dmDitherType: 0,
            dmReserved1: 0,
            dmReserved2: 0,
            dmPanningWidth: 0,
            dmPanningHeight: 0,
        }
    }
}

type FnEnumDisplaySettingsExW = unsafe extern "system" fn(*const u16, u32, *mut DEVMODEW, u32) -> i32;
type FnChangeDisplaySettingsExW =
    unsafe extern "system" fn(*const u16, *mut DEVMODEW, *mut std::ffi::c_void, u32, *mut std::ffi::c_void) -> i32;

/// 校验目标显示器并返回其适配器设备名（\\.\DISPLAYn）。
/// device_id 为空时回退主显示器，与 resolve_device_pnp 的语义保持一致。
fn resolve_display_device_name(device_id: Option<String>) -> Result<String, String> {
    let monitors = get_display_monitors()?;
    if let Some(id) = device_id.filter(|s| !s.is_empty()) {
        if let Some(m) = monitors.iter().find(|m| m.device_id == id) {
            return Ok(m.device_id.clone());
        }
        return Err(format!("Monitor '{}' not found", id));
    }
    if let Some(m) = monitors.iter().find(|m| m.is_primary) {
        return Ok(m.device_id.clone());
    }
    monitors
        .first()
        .map(|m| m.device_id.clone())
        .ok_or_else(|| "No monitors found".to_string())
}

fn wide_c_string(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn disp_change_error(code: i32) -> String {
    match code {
        -1 => "Display driver failed the specified graphics mode".to_string(),
        -2 => "Graphics mode not supported".to_string(),
        -3 => "Unable to write settings to registry (applied for this session)".to_string(),
        -4 => "Invalid flags combination".to_string(),
        -5 => "Invalid parameter".to_string(),
        -6 => "Dual view mode not supported".to_string(),
        1 => "Applied, but requires a computer restart".to_string(),
        other => format!("ChangeDisplaySettingsExW failed: {}", other),
    }
}

#[derive(Debug, Serialize)]
pub struct DisplayModeInfo {
    pub width: u32,
    pub height: u32,
    /// 该分辨率下驱动提供的全部安全刷新率（已剔除隔行与非匹配色深），降序
    pub refresh_rates: Vec<u32>,
    pub is_current: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct CurrentDisplayMode {
    pub width: u32,
    pub height: u32,
    pub refresh_rate: u32,
}

impl CurrentDisplayMode {
    fn from_devmode(dm: &DEVMODEW) -> Self {
        Self {
            width: dm.dmPelsWidth,
            height: dm.dmPelsHeight,
            refresh_rate: dm.dmDisplayFrequency,
        }
    }

    fn label(&self) -> String {
        format!("{}x{}@{}Hz", self.width, self.height, self.refresh_rate)
    }
}

#[derive(Debug, Serialize)]
pub struct DisplayModeList {
    pub modes: Vec<DisplayModeInfo>,
    /// 当前正在使用的模式（枚举失败时为 null）
    pub current: Option<CurrentDisplayMode>,
}

/// 待用户确认的分辨率切换状态（供前端倒计时弹窗渲染与刷新同步）。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct PendingResolutionConfirmation {
    pub token: u64,
    pub device_id: String,
    pub previous: CurrentDisplayMode,
    pub target: CurrentDisplayMode,
    pub remaining_ms: u64,
    pub timeout_secs: u64,
    pub persist_on_confirm: bool,
}

/// 分辨率确认守卫状态变更事件（先更新内存状态再 emit，防止前端挂载竞态）。
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum ResolutionConfirmationEvent {
    Pending {
        confirmation: PendingResolutionConfirmation,
    },
    Confirmed {
        token: u64,
        device_id: String,
        target: CurrentDisplayMode,
        persisted: bool,
    },
    RevertedManual {
        token: u64,
        device_id: String,
        previous: CurrentDisplayMode,
    },
    RevertedTimeout {
        token: u64,
        device_id: String,
        previous: CurrentDisplayMode,
    },
    Cleared,
}

/// 切换分辨率时是否需要挂接 15 秒自动回滚确认守卫。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ResolutionGuardPolicy {
    /// 后台自动路径（托盘/快捷键/进程监听/启动恢复）：不弹窗，但仍只做动态切换（不写注册表）。
    None,
    /// 前台交互路径：切换后立即启动后端 15 秒自动回滚计时器，并在确认时按需写入注册表。
    Confirm { persist_on_confirm: bool },
}

fn required_bpp(current: Option<&DEVMODEW>) -> u32 {
    current
        .filter(|c| c.dmBitsPerPel > 0)
        .map(|c| c.dmBitsPerPel)
        .unwrap_or(32)
}

/// 过滤驱动枚举出的危险/不兼容显示模式：
/// - 剔除宽高/刷新率为 0 的无效条目；
/// - 剔除隔行扫描（DM_INTERLACED）与灰度（DM_GRAYSCALE）模式——AMD/HDMI 切隔行极易花屏；
/// - 仅保留与当前色深一致（通常 32 bpp）的条目，避免误落 8/16-bit 兼容模式；
/// - 保持与当前屏幕旋转方向一致，不意外触发横竖屏翻转。
fn is_safe_display_mode(dm: &DEVMODEW, current: Option<&DEVMODEW>) -> bool {
    if dm.dmPelsWidth == 0 || dm.dmPelsHeight == 0 || dm.dmDisplayFrequency == 0 {
        return false;
    }
    if (dm.dmDisplayFlags & (DM_INTERLACED | DM_GRAYSCALE)) != 0 {
        return false;
    }
    if dm.dmBitsPerPel != required_bpp(current) {
        return false;
    }
    if let Some(cur) = current {
        let both_specify_orient =
            (cur.dmFields & DM_DISPLAYORIENTATION) != 0 && (dm.dmFields & DM_DISPLAYORIENTATION) != 0;
        if both_specify_orient && dm.dmDisplayOrientation != cur.dmDisplayOrientation {
            return false;
        }
    }
    true
}

/// 在目标分辨率的安全刷新率集合中择优：
/// - 显式指定 `@Hz` 时必须精确命中；
/// - 缺省时优先保持当前刷新率；若目标分辨率无该值，优先取不超过当前刷新率的最高值
///   （避免当前 60Hz/144Hz 时盲目跳升到超频/线材带宽临界高刷），若全部高于当前值则
///   取最接近当前值的最低刷新率（如 59Hz → 60Hz 而非跳到 144Hz）。
fn select_target_refresh_rate(
    available_freqs: &[u32],
    current_freq: u32,
    requested: Option<u32>,
    width: u32,
    height: u32,
) -> Result<u32, String> {
    if available_freqs.is_empty() {
        return Err(format!("Display mode {}x{} not supported", width, height));
    }
    if let Some(hz) = requested {
        if available_freqs.contains(&hz) {
            return Ok(hz);
        }
        return Err(format!(
            "Refresh rate {} Hz not supported at {}x{}",
            hz, width, height
        ));
    }
    if current_freq > 0 {
        if available_freqs.contains(&current_freq) {
            return Ok(current_freq);
        }
        if let Some(&best_le) = available_freqs.iter().filter(|&&f| f <= current_freq).max() {
            return Ok(best_le);
        }
        return Ok(*available_freqs.iter().min().unwrap());
    }
    if available_freqs.contains(&60) {
        Ok(60)
    } else {
        Ok(*available_freqs.iter().min().unwrap())
    }
}

/// 清理准备下发给 ChangeDisplaySettingsExW 的枚举 DEVMODEW：
/// 复用驱动返回的完整结构体（保留色深/标志/缩放/驱动版本），强制 dmSize 正确、
/// dmDriverExtra 归零（防止尾随私有数据越界读取），并清除 DM_POSITION 避免破坏多屏坐标。
fn sanitize_target_devmode(dm: &DEVMODEW) -> DEVMODEW {
    let mut out = *dm;
    out.dmSize = std::mem::size_of::<DEVMODEW>() as u16;
    out.dmDriverExtra = 0;
    out.dmFields |=
        DM_PELSWIDTH | DM_PELSHEIGHT | DM_DISPLAYFREQUENCY | DM_BITSPERPEL | DM_DISPLAYFLAGS;
    out.dmFields &= !DM_POSITION;
    out
}

/// 清理用于回滚还原的原始 DEVMODEW（来自 ENUM_CURRENT_SETTINGS）。
fn sanitize_restore_devmode(dm: &DEVMODEW, include_position: bool) -> DEVMODEW {
    let mut out = *dm;
    out.dmSize = std::mem::size_of::<DEVMODEW>() as u16;
    out.dmDriverExtra = 0;
    out.dmFields |=
        DM_PELSWIDTH | DM_PELSHEIGHT | DM_DISPLAYFREQUENCY | DM_BITSPERPEL | DM_DISPLAYFLAGS;
    if !include_position {
        out.dmFields &= !DM_POSITION;
    }
    out
}

/// 从驱动枚举出的全部 DEVMODEW 中选出最匹配且安全的一条完整结构体。
/// 优先匹配与当前模式一致的 dmDisplayFixedOutput（缩放模式），其次 DMDFO_DEFAULT (0)。
fn select_target_devmode(
    candidates: &[DEVMODEW],
    current: Option<&DEVMODEW>,
    width: u32,
    height: u32,
    refresh_rate: Option<u32>,
) -> Result<DEVMODEW, String> {
    let matching: Vec<&DEVMODEW> = candidates
        .iter()
        .filter(|dm| {
            dm.dmPelsWidth == width
                && dm.dmPelsHeight == height
                && is_safe_display_mode(dm, current)
        })
        .collect();

    let mut freqs: Vec<u32> = Vec::new();
    for dm in &matching {
        if !freqs.contains(&dm.dmDisplayFrequency) {
            freqs.push(dm.dmDisplayFrequency);
        }
    }

    let current_freq = current.map(|c| c.dmDisplayFrequency).unwrap_or(0);
    let target_freq = select_target_refresh_rate(&freqs, current_freq, refresh_rate, width, height)?;

    let preferred_fixed = current
        .filter(|c| (c.dmFields & DM_DISPLAYFIXEDOUTPUT) != 0)
        .map(|c| c.dmDisplayFixedOutput)
        .unwrap_or(DMDFO_DEFAULT);

    let at_freq: Vec<&DEVMODEW> = matching
        .into_iter()
        .filter(|dm| dm.dmDisplayFrequency == target_freq)
        .collect();

    let chosen = at_freq
        .iter()
        .copied()
        .find(|dm| dm.dmDisplayFixedOutput == preferred_fixed)
        .or_else(|| {
            at_freq
                .iter()
                .copied()
                .find(|dm| dm.dmDisplayFixedOutput == DMDFO_DEFAULT)
        })
        .or_else(|| at_freq.first().copied())
        .ok_or_else(|| {
            format!(
                "Display mode {}x{}@{}Hz not supported",
                width, height, target_freq
            )
        })?;

    Ok(sanitize_target_devmode(chosen))
}

fn build_display_mode_list(
    candidates: &[DEVMODEW],
    current: Option<&DEVMODEW>,
) -> DisplayModeList {
    // (宽, 高) -> 该分辨率下全部安全刷新率
    let mut best: Vec<(u32, u32, Vec<u32>)> = Vec::new();
    for dm in candidates {
        if !is_safe_display_mode(dm, current) {
            continue;
        }
        let (w, h, freq) = (dm.dmPelsWidth, dm.dmPelsHeight, dm.dmDisplayFrequency);
        match best.iter_mut().find(|(bw, bh, _)| *bw == w && *bh == h) {
            Some((_, _, rates)) => {
                if !rates.contains(&freq) {
                    rates.push(freq);
                }
            }
            None => best.push((w, h, vec![freq])),
        }
    }

    best.sort_by_key(|(w, h, _)| std::cmp::Reverse(*w as u64 * *h as u64));
    let modes = best
        .into_iter()
        .map(|(w, h, mut rates)| {
            rates.sort_unstable_by(|a, b| b.cmp(a));
            DisplayModeInfo {
                width: w,
                height: h,
                refresh_rates: rates,
                is_current: current.is_some_and(|c| c.dmPelsWidth == w && c.dmPelsHeight == h),
            }
        })
        .collect();

    let current_info = current.map(CurrentDisplayMode::from_devmode);
    DisplayModeList {
        modes,
        current: current_info,
    }
}

/// 枚举指定显示器的当前 DEVMODEW 与驱动支持的全部原始模式列表。
fn enumerate_raw_display_modes(device_name: &str) -> Result<(Option<DEVMODEW>, Vec<DEVMODEW>), String> {
    let device_wide = wide_c_string(device_name);

    unsafe {
        let user32 = windows::Win32::System::LibraryLoader::LoadLibraryW(windows::core::w!("user32.dll"))
            .map_err(|e| format!("Failed to load user32.dll: {}", e))?;
        let result = (|| -> Result<(Option<DEVMODEW>, Vec<DEVMODEW>), String> {
            let enum_fn: FnEnumDisplaySettingsExW = std::mem::transmute(
                windows::Win32::System::LibraryLoader::GetProcAddress(
                    user32,
                    windows::core::s!("EnumDisplaySettingsExW"),
                )
                .ok_or("EnumDisplaySettingsExW not found")?,
            );

            let mut current: DEVMODEW = Default::default();
            let has_current =
                enum_fn(device_wide.as_ptr(), ENUM_CURRENT_SETTINGS, &mut current, 0) != 0;

            let mut candidates = Vec::new();
            for mode_num in 0..MAX_ENUM_DISPLAY_MODES {
                let mut dm: DEVMODEW = Default::default();
                if enum_fn(device_wide.as_ptr(), mode_num, &mut dm, 0) == 0 {
                    break;
                }
                candidates.push(dm);
            }

            Ok((has_current.then_some(current), candidates))
        })();

        let _ = windows::Win32::Foundation::FreeLibrary(user32);
        result
    }
}

/// 底层 Win32 模式提交：`persist_registry = false` 时仅动态生效（`dwFlags = 0`），绝不写注册表；
/// `persist_registry = true` 仅在用户明确点击「保留」确认画面正常后才调用。
fn apply_devmode_win32(
    device_name: &str,
    dm: &DEVMODEW,
    persist_registry: bool,
    test_first: bool,
) -> Result<(), String> {
    let device_wide = wide_c_string(device_name);
    let mut dm = *dm;
    dm.dmSize = std::mem::size_of::<DEVMODEW>() as u16;
    dm.dmDriverExtra = 0;

    unsafe {
        let user32 = windows::Win32::System::LibraryLoader::LoadLibraryW(windows::core::w!("user32.dll"))
            .map_err(|e| format!("Failed to load user32.dll: {}", e))?;
        let result = (|| -> Result<(), String> {
            let change_fn: FnChangeDisplaySettingsExW = std::mem::transmute(
                windows::Win32::System::LibraryLoader::GetProcAddress(
                    user32,
                    windows::core::s!("ChangeDisplaySettingsExW"),
                )
                .ok_or("ChangeDisplaySettingsExW not found")?,
            );

            if test_first {
                let test = change_fn(
                    device_wide.as_ptr(),
                    &mut dm,
                    std::ptr::null_mut(),
                    CDS_TEST,
                    std::ptr::null_mut(),
                );
                if test != 0 {
                    return Err(disp_change_error(test));
                }
            }

            let flags = if persist_registry { CDS_UPDATEREGISTRY } else { 0 };
            let applied = change_fn(
                device_wide.as_ptr(),
                &mut dm,
                std::ptr::null_mut(),
                flags,
                std::ptr::null_mut(),
            );
            match applied {
                0 => Ok(()),
                // -3 (DISP_CHANGE_NOTUPDATED)：模式已动态生效，仅注册表写入失败
                -3 => {
                    eprintln!(
                        "[resolution] ChangeDisplaySettingsExW returned DISP_CHANGE_NOTUPDATED on {}",
                        device_name
                    );
                    Ok(())
                }
                other => Err(disp_change_error(other)),
            }
        })();

        let _ = windows::Win32::Foundation::FreeLibrary(user32);
        result
    }
}

/// 将屏幕回滚到切换前捕获的原始 DEVMODEW（仅动态生效，不写注册表）。
/// 若带 DM_POSITION 还原被驱动拒绝，自动去掉 DM_POSITION 重试一次，提升多屏回滚成功率。
fn restore_devmode_win32(device_name: &str, previous: &DEVMODEW) -> Result<(), String> {
    let with_pos = sanitize_restore_devmode(previous, true);
    match apply_devmode_win32(device_name, &with_pos, false, false) {
        Ok(()) => Ok(()),
        Err(first_err) if (previous.dmFields & DM_POSITION) != 0 => {
            eprintln!(
                "[resolution] restore with DM_POSITION failed on {}: {}, retrying without DM_POSITION",
                device_name, first_err
            );
            let without_pos = sanitize_restore_devmode(previous, false);
            apply_devmode_win32(device_name, &without_pos, false, false)
        }
        Err(err) => Err(err),
    }
}

#[derive(Clone, Copy)]
struct AppliedDisplaySwitch {
    previous: DEVMODEW,
    target: DEVMODEW,
}

/// 枚举指定显示器支持的安全显示模式，按分辨率去重（同分辨率聚合全部刷新率），
/// 面积降序排列，并携带当前正在使用的分辨率与刷新率。
#[tauri::command]
pub fn get_display_modes(device_id: Option<String>) -> Result<DisplayModeList, String> {
    let device_name = resolve_display_device_name(device_id)?;
    let (current, candidates) = enumerate_raw_display_modes(&device_name)?;
    Ok(build_display_mode_list(&candidates, current.as_ref()))
}

/// 仅动态切换指定显示器分辨率（`dwFlags = 0`，绝不写入注册表），返回切换前后的完整 DEVMODEW。
/// 调用方必须已持颜色写门闩。
fn switch_display_mode_dynamic_unlocked(
    device_name: &str,
    width: u32,
    height: u32,
    refresh_rate: Option<u32>,
) -> Result<AppliedDisplaySwitch, String> {
    let (current, candidates) = enumerate_raw_display_modes(device_name)?;
    let target = select_target_devmode(&candidates, current.as_ref(), width, height, refresh_rate)?;
    apply_devmode_win32(device_name, &target, false, true)?;
    let previous = current.unwrap_or(target);
    let prev_summary = CurrentDisplayMode::from_devmode(&previous).label();
    let target_summary = CurrentDisplayMode::from_devmode(&target).label();
    crate::debug_recorder::log(
        "resolution",
        format!(
            "动态切换分辨率 device={} {} -> {} bpp={} flags=0x{:x} fixed={}（未写注册表）",
            device_name,
            prev_summary,
            target_summary,
            target.dmBitsPerPel,
            target.dmDisplayFlags,
            target.dmDisplayFixedOutput,
        ),
    );
    Ok(AppliedDisplaySwitch { previous, target })
}

// ---------- 后端驱动的 15 秒分辨率确认与自动回滚守卫 ----------

#[derive(Clone)]
struct PendingGuardEntry {
    token: u64,
    device_name: String,
    previous_mode: DEVMODEW,
    target_mode: DEVMODEW,
    previous_summary: CurrentDisplayMode,
    target_summary: CurrentDisplayMode,
    undo_before: Option<(String, u32, u32, u32)>,
    persist_on_confirm: bool,
    deadline: std::time::Instant,
    timeout_secs: u64,
}

impl PendingGuardEntry {
    fn to_public(&self, now: std::time::Instant) -> PendingResolutionConfirmation {
        PendingResolutionConfirmation {
            token: self.token,
            device_id: self.device_name.clone(),
            previous: self.previous_summary.clone(),
            target: self.target_summary.clone(),
            remaining_ms: self.deadline.saturating_duration_since(now).as_millis() as u64,
            timeout_secs: self.timeout_secs,
            persist_on_confirm: self.persist_on_confirm,
        }
    }
}

/// 纯逻辑守卫状态机（无 Win32 与线程依赖，供单元测试直接驱动）。
struct ResolutionGuardCore {
    pending: Option<PendingGuardEntry>,
    next_token: u64,
}

enum ArmOutcome {
    /// 已挂接新的待确认切换；若此前在另一块屏上有未确认切换，一并返回以便立刻回滚。
    Armed {
        confirmation: PendingResolutionConfirmation,
        displaced: Option<PendingGuardEntry>,
    },
    /// 用户在确认前手动切回了原已确认模式，清除待确认状态。
    ReturnedToConfirmed,
}

impl ResolutionGuardCore {
    const fn new() -> Self {
        Self {
            pending: None,
            next_token: 1,
        }
    }

    fn alloc_token(&mut self) -> u64 {
        let token = self.next_token;
        self.next_token = self.next_token.wrapping_add(1).max(1);
        token
    }

    #[allow(clippy::too_many_arguments)]
    fn arm(
        &mut self,
        now: std::time::Instant,
        device_name: String,
        previous_mode: DEVMODEW,
        target_mode: DEVMODEW,
        undo_before: Option<(String, u32, u32, u32)>,
        persist_on_confirm: bool,
        timeout: std::time::Duration,
    ) -> ArmOutcome {
        let target_summary = CurrentDisplayMode::from_devmode(&target_mode);
        let timeout_secs = timeout.as_secs().max(1);

        if let Some(existing) = self.pending.take() {
            if existing.device_name == device_name {
                // 在未确认期间手动切回了最初已确认的模式：无需再弹确认框
                if target_summary == existing.previous_summary {
                    return ArmOutcome::ReturnedToConfirmed;
                }
                // 连续切换（A -> B -> C）：回滚基线必须始终保留最初已确认的 A 与原始 undo 快照
                let token = self.alloc_token();
                let entry = PendingGuardEntry {
                    token,
                    device_name,
                    previous_mode: existing.previous_mode,
                    target_mode,
                    previous_summary: existing.previous_summary,
                    target_summary,
                    undo_before: existing.undo_before,
                    persist_on_confirm: existing.persist_on_confirm || persist_on_confirm,
                    deadline: now + timeout,
                    timeout_secs,
                };
                let confirmation = entry.to_public(now);
                self.pending = Some(entry);
                return ArmOutcome::Armed {
                    confirmation,
                    displaced: None,
                };
            }
            // 另一块屏上还挂着未确认切换：先顶出由调用方立即回滚，绝不遗留无人看管的临时模式
            let token = self.alloc_token();
            let entry = PendingGuardEntry {
                token,
                device_name,
                previous_mode,
                target_mode,
                previous_summary: CurrentDisplayMode::from_devmode(&previous_mode),
                target_summary,
                undo_before,
                persist_on_confirm,
                deadline: now + timeout,
                timeout_secs,
            };
            let confirmation = entry.to_public(now);
            self.pending = Some(entry);
            return ArmOutcome::Armed {
                confirmation,
                displaced: Some(existing),
            };
        }

        let token = self.alloc_token();
        let entry = PendingGuardEntry {
            token,
            device_name,
            previous_mode,
            target_mode,
            previous_summary: CurrentDisplayMode::from_devmode(&previous_mode),
            target_summary,
            undo_before,
            persist_on_confirm,
            deadline: now + timeout,
            timeout_secs,
        };
        let confirmation = entry.to_public(now);
        self.pending = Some(entry);
        ArmOutcome::Armed {
            confirmation,
            displaced: None,
        }
    }

    fn take_matching(&mut self, token: u64) -> Option<PendingGuardEntry> {
        let matches = self
            .pending
            .as_ref()
            .is_some_and(|e| token == 0 || e.token == token);
        if matches {
            self.pending.take()
        } else {
            None
        }
    }

    fn take_for_device(&mut self, device_name: &str) -> Option<PendingGuardEntry> {
        let matches = self
            .pending
            .as_ref()
            .is_some_and(|e| e.device_name == device_name);
        if matches {
            self.pending.take()
        } else {
            None
        }
    }

    fn take_if_expired(&mut self, now: std::time::Instant) -> Option<PendingGuardEntry> {
        let expired = self.pending.as_ref().is_some_and(|e| now >= e.deadline);
        if expired {
            self.pending.take()
        } else {
            None
        }
    }

    fn next_deadline(&self) -> Option<std::time::Instant> {
        self.pending.as_ref().map(|e| e.deadline)
    }

    fn snapshot(&self, now: std::time::Instant) -> Option<PendingResolutionConfirmation> {
        self.pending.as_ref().map(|e| e.to_public(now))
    }
}

struct ResolutionGuardRuntime {
    core: ResolutionGuardCore,
    app_handle: Option<tauri::AppHandle>,
    worker_started: bool,
    shutting_down: bool,
}

impl ResolutionGuardRuntime {
    const fn new() -> Self {
        Self {
            core: ResolutionGuardCore::new(),
            app_handle: None,
            worker_started: false,
            shutting_down: false,
        }
    }
}

static RESOLUTION_GUARD_MTX: std::sync::Mutex<ResolutionGuardRuntime> =
    std::sync::Mutex::new(ResolutionGuardRuntime::new());
static RESOLUTION_GUARD_CV: std::sync::Condvar = std::sync::Condvar::new();

fn emit_resolution_confirm_event(app: Option<&tauri::AppHandle>, event: &ResolutionConfirmationEvent) {
    if let Some(handle) = app {
        if let Err(err) = handle.emit(RESOLUTION_CONFIRM_EVENT, event) {
            eprintln!("[resolution-guard] emit failed: {err}");
        }
    }
}

fn ensure_guard_worker_locked(guard: &mut ResolutionGuardRuntime) {
    if guard.worker_started || guard.shutting_down {
        return;
    }
    guard.worker_started = true;
    if let Err(err) = std::thread::Builder::new()
        .name("resolution-guard".into())
        .spawn(resolution_guard_watchdog_loop)
    {
        guard.worker_started = false;
        eprintln!("[resolution-guard] failed to spawn watchdog thread: {err}");
    }
}

/// 独立于前端/WebView 的后端看门狗线程：即使画面花屏或 WebView 卡死，
/// 15 秒未确认仍会强制恢复原 DEVMODEW。
fn resolution_guard_watchdog_loop() {
    loop {
        let expired_action: Option<(PendingGuardEntry, Option<tauri::AppHandle>)> = {
            let mut guard = RESOLUTION_GUARD_MTX
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            loop {
                if guard.shutting_down {
                    return;
                }
                let now = std::time::Instant::now();
                if let Some(entry) = guard.core.take_if_expired(now) {
                    break Some((entry, guard.app_handle.clone()));
                }
                match guard.core.next_deadline() {
                    Some(deadline) => {
                        let wait = deadline.saturating_duration_since(now);
                        let (next_guard, _) = RESOLUTION_GUARD_CV
                            .wait_timeout(guard, wait)
                            .unwrap_or_else(|e| e.into_inner());
                        guard = next_guard;
                    }
                    None => {
                        guard = RESOLUTION_GUARD_CV
                            .wait(guard)
                            .unwrap_or_else(|e| e.into_inner());
                    }
                }
            }
        };

        if let Some((entry, app_handle)) = expired_action {
            let _latch = crate::nvidia::begin_external_write();
            match restore_devmode_win32(&entry.device_name, &entry.previous_mode) {
                Ok(()) => {
                    *RESOLUTION_UNDO.lock().unwrap() = entry.undo_before;
                    let msg = format!(
                        "确认超时（{}s），已自动还原 {} 分辨率：{} -> {}",
                        entry.timeout_secs,
                        entry.device_name,
                        entry.target_summary.label(),
                        entry.previous_summary.label()
                    );
                    eprintln!("[resolution-guard] {msg}");
                    crate::debug_recorder::log("resolution", msg);
                    emit_resolution_confirm_event(
                        app_handle.as_ref(),
                        &ResolutionConfirmationEvent::RevertedTimeout {
                            token: entry.token,
                            device_id: entry.device_name,
                            previous: entry.previous_summary,
                        },
                    );
                }
                Err(err) => {
                    let msg = format!(
                        "确认超时自动还原 {} ({}) 失败：{err}",
                        entry.device_name,
                        entry.previous_summary.label()
                    );
                    eprintln!("[resolution-guard] {msg}");
                    crate::debug_recorder::log("resolution", msg);
                    emit_resolution_confirm_event(
                        app_handle.as_ref(),
                        &ResolutionConfirmationEvent::Cleared,
                    );
                }
            }
        }
    }
}

/// 应用 setup 阶段注册 AppHandle 并拉起分辨率自动回滚看门狗线程。
pub fn init_resolution_guard(app: &tauri::AppHandle) {
    let mut guard = RESOLUTION_GUARD_MTX
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    guard.app_handle = Some(app.clone());
    guard.shutting_down = false;
    ensure_guard_worker_locked(&mut guard);
}

/// 应用退出前清理：停看门狗线程；若仍有未确认的临时分辨率切换，立即还原为原模式。
pub fn shutdown_resolution_guard() {
    let pending = {
        let mut guard = RESOLUTION_GUARD_MTX
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.shutting_down = true;
        let entry = guard.core.pending.take();
        RESOLUTION_GUARD_CV.notify_all();
        entry
    };

    if let Some(entry) = pending {
        eprintln!(
            "[resolution-guard] app exiting with unconfirmed switch on {}, reverting to {}",
            entry.device_name,
            entry.previous_summary.label()
        );
        if let Err(err) = restore_devmode_win32(&entry.device_name, &entry.previous_mode) {
            eprintln!("[resolution-guard] revert on exit failed: {err}");
        }
    }
}

fn arm_resolution_guard(
    app: Option<&tauri::AppHandle>,
    device_name: String,
    sw: AppliedDisplaySwitch,
    undo_before: Option<(String, u32, u32, u32)>,
    persist_on_confirm: bool,
) -> Option<PendingResolutionConfirmation> {
    let (outcome, handle) = {
        let mut guard = RESOLUTION_GUARD_MTX
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(h) = app {
            if guard.app_handle.is_none() {
                guard.app_handle = Some(h.clone());
            }
        }
        ensure_guard_worker_locked(&mut guard);
        let outcome = guard.core.arm(
            std::time::Instant::now(),
            device_name,
            sw.previous,
            sw.target,
            undo_before,
            persist_on_confirm,
            std::time::Duration::from_secs(RESOLUTION_CONFIRM_TIMEOUT_SECS),
        );
        RESOLUTION_GUARD_CV.notify_all();
        (outcome, app.cloned().or_else(|| guard.app_handle.clone()))
    };

    match outcome {
        ArmOutcome::Armed {
            confirmation,
            displaced,
        } => {
            if let Some(old) = displaced {
                eprintln!(
                    "[resolution-guard] reverting displaced unconfirmed mode on {} -> {}",
                    old.device_name,
                    old.previous_summary.label()
                );
                if let Err(err) = restore_devmode_win32(&old.device_name, &old.previous_mode) {
                    eprintln!("[resolution-guard] displaced revert failed: {err}");
                }
            }
            emit_resolution_confirm_event(
                handle.as_ref(),
                &ResolutionConfirmationEvent::Pending {
                    confirmation: confirmation.clone(),
                },
            );
            Some(confirmation)
        }
        ArmOutcome::ReturnedToConfirmed => {
            emit_resolution_confirm_event(handle.as_ref(), &ResolutionConfirmationEvent::Cleared);
            None
        }
    }
}

fn clear_pending_guard_for_device(device_name: &str) {
    let (cleared, handle) = {
        let mut guard = RESOLUTION_GUARD_MTX
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let cleared = guard.core.take_for_device(device_name).is_some();
        if cleared {
            RESOLUTION_GUARD_CV.notify_all();
        }
        (cleared, guard.app_handle.clone())
    };
    if cleared {
        emit_resolution_confirm_event(handle.as_ref(), &ResolutionConfirmationEvent::Cleared);
    }
}

/// 查询当前待确认的分辨率切换（前端挂载后补同步，避免错过初始 emit）。
#[tauri::command]
pub fn get_pending_resolution_confirmation() -> Option<PendingResolutionConfirmation> {
    let guard = RESOLUTION_GUARD_MTX
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    guard.core.snapshot(std::time::Instant::now())
}

/// 用户明确点击「保留当前设置」：取消 15 秒自动回滚，并在手动切分辨率路径下将已确认模式写入注册表。
#[tauri::command]
pub async fn confirm_resolution_change(
    app: tauri::AppHandle,
    token: u64,
) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _latch = crate::nvidia::begin_external_write();
        let entry = {
            let mut guard = RESOLUTION_GUARD_MTX
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let entry = guard.core.take_matching(token);
            if entry.is_some() {
                RESOLUTION_GUARD_CV.notify_all();
            }
            entry
        };
        let Some(entry) = entry else {
            return Ok(false);
        };

        if entry.persist_on_confirm {
            if let Err(err) = apply_devmode_win32(&entry.device_name, &entry.target_mode, true, false) {
                // 模式本身已动态生效且用户已确认，先通知前端关闭倒计时弹窗再回报落盘失败
                emit_resolution_confirm_event(Some(&app), &ResolutionConfirmationEvent::Cleared);
                return Err(err);
            }
        }

        let msg = format!(
            "用户确认保留 {} 分辨率 {}（persist={}）",
            entry.device_name,
            entry.target_summary.label(),
            entry.persist_on_confirm
        );
        eprintln!("[resolution-guard] {msg}");
        crate::debug_recorder::log("resolution", msg);

        emit_resolution_confirm_event(
            Some(&app),
            &ResolutionConfirmationEvent::Confirmed {
                token: entry.token,
                device_id: entry.device_name,
                target: entry.target_summary,
                persisted: entry.persist_on_confirm,
            },
        );
        Ok(true)
    })
    .await
    .map_err(|e| format!("Confirm resolution task failed: {e}"))?
}

/// 用户点击「立即还原」或按 Esc：取消倒计时并立刻恢复切换前的原始 DEVMODEW。
#[tauri::command]
pub async fn revert_resolution_change(
    app: tauri::AppHandle,
    token: u64,
) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _latch = crate::nvidia::begin_external_write();
        let entry = {
            let mut guard = RESOLUTION_GUARD_MTX
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let entry = guard.core.take_matching(token);
            if entry.is_some() {
                RESOLUTION_GUARD_CV.notify_all();
            }
            entry
        };
        let Some(entry) = entry else {
            return Ok(false);
        };

        if let Err(err) = restore_devmode_win32(&entry.device_name, &entry.previous_mode) {
            // 还原失败时将条目放回守卫（若期间无新切换），允许用户重试或由看门狗兜底
            let mut guard = RESOLUTION_GUARD_MTX
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if guard.core.pending.is_none() {
                guard.core.pending = Some(entry);
                RESOLUTION_GUARD_CV.notify_all();
            }
            return Err(err);
        }
        *RESOLUTION_UNDO.lock().unwrap() = entry.undo_before;

        let msg = format!(
            "用户手动还原 {} 分辨率：{} -> {}",
            entry.device_name,
            entry.target_summary.label(),
            entry.previous_summary.label()
        );
        eprintln!("[resolution-guard] {msg}");
        crate::debug_recorder::log("resolution", msg);

        emit_resolution_confirm_event(
            Some(&app),
            &ResolutionConfirmationEvent::RevertedManual {
                token: entry.token,
                device_id: entry.device_name,
                previous: entry.previous_summary,
            },
        );
        Ok(true)
    })
    .await
    .map_err(|e| format!("Revert resolution task failed: {e}"))?
}

/// 手动显示模式命令：异步后台线程执行，进入颜色写门闩并走两段式动态切换 + 15 秒自动回滚保护。
#[tauri::command]
pub async fn set_display_mode(
    app: tauri::AppHandle,
    device_id: Option<String>,
    width: u32,
    height: u32,
    refresh_rate: Option<u32>,
) -> Result<Option<PendingResolutionConfirmation>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _latch = crate::nvidia::begin_external_write();
        let device_name = resolve_display_device_name(device_id)?;
        let undo_before = RESOLUTION_UNDO.lock().unwrap().clone();
        let sw = switch_display_mode_dynamic_unlocked(&device_name, width, height, refresh_rate)?;
        Ok(arm_resolution_guard(
            Some(&app),
            device_name,
            sw,
            undo_before,
            true,
        ))
    })
    .await
    .map_err(|e| format!("Set display mode task failed: {e}"))?
}

/// 全局唯一的「分辨率还原点」：本应用把某台显示器从原始模式切走时记录
/// (设备名, 宽, 高, 刷新率)，只在第一次真正切换成功时提交（切换失败不写入，
/// 避免污染既有还原点）；应用不带分辨率的方案时自动还原，恢复失败保留以便
/// 重试。Mutex 保并发安全——托盘/快捷键/进程监听/前端可能同时走应用路径，
/// 锁在切换期间保持持有，与旧实现的串行化行为一致。
static RESOLUTION_UNDO: std::sync::Mutex<Option<(String, u32, u32, u32)>> = std::sync::Mutex::new(None);

/// 解析方案里的 "宽x高" 或 "宽x高@刷新率" 字符串，容忍空格、大写 X 和 ×
fn parse_resolution(s: &str) -> Option<(u32, u32, Option<u32>)> {
    let mut parts = s.split(['x', 'X', '×']);
    let w: u32 = parts.next()?.trim().parse().ok()?;
    let rest = parts.next()?;
    let (h_str, hz_str) = match rest.split_once('@') {
        Some((h, r)) => (h, Some(r)),
        None => (rest, None),
    };
    let h: u32 = h_str.trim().parse().ok()?;
    let hz: Option<u32> = match hz_str {
        Some(r) => Some(r.trim().parse().ok()?),
        None => None,
    };
    (w > 0 && h > 0 && hz.is_none_or(|v| v > 0)).then_some((w, h, hz))
}

/// 方案应用路径的结构化结果：把「跳过」从错误里拆出来，调用方能准确区分
/// 「部分成功（颜色继续应用、分辨率保留）」与「真实失败」。
#[derive(Debug, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum PresetResolutionResult {
    /// 目标与当前模式一致，未做任何切换
    Unchanged,
    /// 目标模式切换成功
    Applied,
    /// `resolution: null` 时把此前的还原点恢复成功
    Restored,
    /// 显示器不支持方案请求的模式：整次切换跳过，保留当前模式与既有还原点
    SkippedUnsupported { requested: String, reason: String },
    /// 方案里的分辨率字段格式非法：忽略本次分辨率调节
    SkippedInvalid { requested: String },
}

/// 判断方案请求的模式是否被当前显示器支持：当前模式本身算数（枚举缺失时
/// 仍可判定「已在目标模式」），显式指定的刷新率必须命中该分辨率下的某个
/// 可用值——不支持就跳过整次切换，不擅自降级分辨率或刷新率。
fn preset_mode_supported(
    list: &DisplayModeList,
    width: u32,
    height: u32,
    refresh_rate: Option<u32>,
) -> bool {
    let matches = |w, h, hz| {
        w == width && h == height && refresh_rate.is_none_or(|target| target == hz)
    };
    list.current.as_ref().is_some_and(|c| matches(c.width, c.height, c.refresh_rate))
        || list.modes.iter().any(|m| {
            m.width == width && m.height == height
                && m.refresh_rates.iter().any(|hz| *hz > 0 && matches(m.width, m.height, *hz))
        })
}

/// 与 set_display_mode 一致的不支持文案：手动入口把 skipped_unsupported 映射
/// 回 Err 时沿用，保证两个入口对外暴露的错误信息相同。
fn preset_unsupported_reason(
    modes: &DisplayModeList,
    width: u32,
    height: u32,
    refresh_rate: Option<u32>,
) -> String {
    let resolution_known = modes
        .modes
        .iter()
        .any(|m| m.width == width && m.height == height);
    match refresh_rate {
        Some(hz) if resolution_known => {
            format!("Refresh rate {} Hz not supported at {}x{}", hz, width, height)
        }
        _ => format!("Display mode {}x{} not supported", width, height),
    }
}

/// 把目标模式格式化成人可读的请求描述（结构化结果里的 requested 字段）
fn format_requested_mode(width: u32, height: u32, refresh_rate: Option<u32>) -> String {
    match refresh_rate {
        Some(hz) => format!("{}x{}@{}Hz", width, height, hz),
        None => format!("{}x{}", width, height),
    }
}

/// 还原点事务：执行一次真正的模式切换。
///
/// 首次真正切换成功后才把切换前的模式提交为还原点；切换失败（`Err`）时既有
/// 还原点原样保留——旧实现在切换前登记，失败会留下指向污染模式的还原点。
/// `switch` 注入以便离屏测试；锁在切换期间保持持有，串行化并发应用路径。
fn commit_resolution_switch(
    device_name: &str,
    current: (u32, u32, u32),
    target: (u32, u32, Option<u32>),
    switch: &mut dyn FnMut(u32, u32, Option<u32>) -> Result<(), String>,
) -> Result<PresetResolutionResult, String> {
    let mut undo = RESOLUTION_UNDO.lock().unwrap();
    let had_undo = undo.is_some();
    switch(target.0, target.1, target.2)?;
    if !had_undo {
        *undo = Some((device_name.to_string(), current.0, current.1, current.2));
    }
    // 还原点恰为目标模式（本次切换等于归位）时清除；Hz 缺省按切换前值比对
    if *undo
        == Some((
            device_name.to_string(),
            target.0,
            target.1,
            target.2.unwrap_or(current.2),
        ))
    {
        *undo = None;
    }
    Ok(PresetResolutionResult::Applied)
}

/// 还原点事务：应用不带分辨率的方案时，把本应用此前改走的模式还原回去。
///
/// 恢复失败时保留还原点（下一次应用无分辨率方案时可重试）并返回 `Err`；
/// 已在还原点模式（例如目标方案本身把模式带了回去）则直接清除。
fn commit_resolution_restore(
    device_name: &str,
    current: (u32, u32, u32),
    switch: &mut dyn FnMut(u32, u32, Option<u32>) -> Result<(), String>,
) -> Result<PresetResolutionResult, String> {
    let mut undo = RESOLUTION_UNDO.lock().unwrap();
    match undo.clone() {
        Some((dev, uw, uh, uhz)) if dev == device_name && (uw, uh, uhz) != current => {
            switch(uw, uh, Some(uhz))?;
            *undo = None;
            Ok(PresetResolutionResult::Restored)
        }
        Some((dev, _, _, _)) if dev == device_name => {
            // 已归位：无需切换，仅清除还原点
            *undo = None;
            Ok(PresetResolutionResult::Unchanged)
        }
        _ => Ok(PresetResolutionResult::Unchanged),
    }
}

/// 方案分辨率的核心状态机：设备名、模式枚举结果、目标模式与切换函数全部
/// 注入，纯逻辑、可离屏测试。判定顺序：
///
/// 1. 无目标（`None`）→ 还原事务；
/// 2. 目标与当前一致 → `Unchanged`（还原点已归位时顺手清除）；
/// 3. 目标不被支持 → `SkippedUnsupported`（跳过整次切换，不降级分辨率或
///    刷新率，不动还原点）；
/// 4. 否则执行切换事务 → `Applied` / 真实错误。
fn apply_preset_resolution_core(
    device_name: &str,
    modes: &DisplayModeList,
    target: Option<(u32, u32, Option<u32>)>,
    switch: &mut dyn FnMut(u32, u32, Option<u32>) -> Result<(), String>,
) -> Result<PresetResolutionResult, String> {
    let current = modes
        .current
        .as_ref()
        .map(|c| (c.width, c.height, c.refresh_rate))
        .ok_or_else(|| "Cannot determine current display mode".to_string())?;

    match target {
        None => commit_resolution_restore(device_name, current, switch),
        Some((w, h, hz)) => {
            // 与当前模式一致（Hz 缺省视为不关心）则不动，仅在已归位时清还原点
            if w == current.0 && h == current.1 && hz.is_none_or(|v| v == current.2) {
                let mut undo = RESOLUTION_UNDO.lock().unwrap();
                if *undo == Some((device_name.to_string(), current.0, current.1, current.2)) {
                    *undo = None;
                }
                return Ok(PresetResolutionResult::Unchanged);
            }
            if !preset_mode_supported(modes, w, h, hz) {
                let reason = preset_unsupported_reason(modes, w, h, hz);
                eprintln!(
                    "[apply] preset resolution skipped (unsupported): {} on {}: {}",
                    format_requested_mode(w, h, hz),
                    device_name,
                    reason
                );
                return Ok(PresetResolutionResult::SkippedUnsupported {
                    requested: format_requested_mode(w, h, hz),
                    reason,
                });
            }
            commit_resolution_switch(device_name, current, (w, h, hz), switch)
        }
    }
}

/// 方案应用路径的分辨率落地（前端加载方案与后端托盘/快捷键/进程监听共用），
/// 统一走动态切换（`dwFlags = 0`，绝不直接写注册表），并按策略决定是否启动 15 秒确认守卫。
pub(crate) fn apply_preset_resolution_state_with_guard(
    app: Option<&tauri::AppHandle>,
    device_id: Option<String>,
    resolution: Option<&str>,
    guard_policy: ResolutionGuardPolicy,
) -> Result<(PresetResolutionResult, Option<PendingResolutionConfirmation>), String> {
    let device_name = resolve_display_device_name(device_id)?;
    let target = match resolution {
        None => None,
        Some(s) => match parse_resolution(s) {
            Some(t) => Some(t),
            None => {
                eprintln!("[apply] invalid resolution in config: '{}'", s);
                return Ok((
                    PresetResolutionResult::SkippedInvalid {
                        requested: s.to_string(),
                    },
                    None,
                ));
            }
        },
    };

    let modes = get_display_modes(Some(device_name.clone()))?;
    let undo_before = RESOLUTION_UNDO.lock().unwrap().clone();
    let mut applied_switch: Option<AppliedDisplaySwitch> = None;
    let result = apply_preset_resolution_core(&device_name, &modes, target, &mut |w, h, hz| {
        let sw = switch_display_mode_dynamic_unlocked(&device_name, w, h, hz)?;
        applied_switch = Some(sw);
        Ok(())
    })?;

    let confirmation = match (&result, applied_switch, guard_policy) {
        (
            PresetResolutionResult::Applied,
            Some(sw),
            ResolutionGuardPolicy::Confirm { persist_on_confirm },
        ) => arm_resolution_guard(app, device_name, sw, undo_before, persist_on_confirm),
        (PresetResolutionResult::Applied | PresetResolutionResult::Restored, _, _) => {
            clear_pending_guard_for_device(&device_name);
            None
        }
        _ => None,
    };

    Ok((result, confirmation))
}

/// 后台方案应用路径的分辨率落地（托盘/快捷键/进程监听/启动恢复共用）：
/// 动态生效不写注册表，避免异常分辨率持久化锁死系统。
pub fn apply_preset_resolution_state(
    device_id: Option<String>,
    resolution: Option<&str>,
) -> Result<PresetResolutionResult, String> {
    let (result, _) = apply_preset_resolution_state_with_guard(
        None,
        device_id,
        resolution,
        ResolutionGuardPolicy::None,
    )?;
    Ok(result)
}

/// Tauri 命令：方案加载的兼容分辨率入口（异步后台线程执行）。
/// 动态切换并挂接 15 秒自动回滚确认守卫（不写注册表）。
#[tauri::command]
pub async fn apply_preset_resolution(
    app: tauri::AppHandle,
    device_id: Option<String>,
    resolution: Option<String>,
) -> Result<PresetResolutionResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _latch = crate::nvidia::begin_external_write();
        let (result, _) = apply_preset_resolution_state_with_guard(
            Some(&app),
            device_id,
            resolution.as_deref(),
            ResolutionGuardPolicy::Confirm {
                persist_on_confirm: false,
            },
        )?;
        Ok(result)
    })
    .await
    .map_err(|e| format!("Preset resolution task failed: {e}"))?
}

/// Tauri 命令：手动分辨率/刷新率切换入口（异步后台线程执行）。
/// 切换先动态生效并挂接 15 秒自动回滚保护，用户确认保留后才持久化写入注册表。
#[tauri::command]
pub async fn apply_config_resolution(
    app: tauri::AppHandle,
    device_id: Option<String>,
    resolution: Option<String>,
) -> Result<Option<PendingResolutionConfirmation>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _latch = crate::nvidia::begin_external_write();
        let (result, confirmation) = apply_preset_resolution_state_with_guard(
            Some(&app),
            device_id,
            resolution.as_deref(),
            ResolutionGuardPolicy::Confirm {
                persist_on_confirm: true,
            },
        )?;
        match result {
            // 旧行为保持：格式非法按忽略处理（已在状态函数里留痕）
            PresetResolutionResult::SkippedUnsupported { reason, .. } => Err(reason),
            _ => Ok(confirmation),
        }
    })
    .await
    .map_err(|e| format!("Config resolution task failed: {e}"))?
}

/// 方案分辨率兼容策略的纯逻辑回归测试（不接触模式切换 API）
#[cfg(test)]
mod preset_resolution_tests {
    use super::*;

    #[test]
    fn unsupported_resolution_or_explicit_refresh_is_rejected() {
        let list = DisplayModeList {
            modes: vec![DisplayModeInfo {
                width: 1920, height: 1080,
                refresh_rates: vec![240, 144, 60], is_current: true,
            }],
            current: Some(CurrentDisplayMode {
                width: 1920, height: 1080, refresh_rate: 240,
            }),
        };
        assert!(!preset_mode_supported(&list, 2560, 1440, None));
        assert!(!preset_mode_supported(&list, 1920, 1080, Some(280)));
        assert!(preset_mode_supported(&list, 1920, 1080, Some(144)));
        assert!(preset_mode_supported(&list, 1920, 1080, None));
    }

    #[test]
    fn current_mode_is_valid_even_if_missing_from_enumeration() {
        let list = DisplayModeList {
            modes: vec![],
            current: Some(CurrentDisplayMode {
                width: 1920, height: 1080, refresh_rate: 240,
            }),
        };
        assert!(preset_mode_supported(&list, 1920, 1080, Some(240)));
        assert!(!preset_mode_supported(&list, 1920, 1080, Some(144)));
    }
}

/// 还原点事务回归测试：注入假切换函数，不接触真实屏幕。
/// 全局还原点是进程级单例，用例间以串行锁互斥，避免并行测试互相踩状态。
#[cfg(test)]
mod resolution_transaction_tests {
    use super::*;

    /// 测试间串行化（还原点是全局状态）
    fn undo_test_guard() -> std::sync::MutexGuard<'static, ()> {
        static UNDO_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        UNDO_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn set_undo(value: Option<(String, u32, u32, u32)>) {
        *RESOLUTION_UNDO.lock().unwrap() = value;
    }

    fn undo_snapshot() -> Option<(String, u32, u32, u32)> {
        RESOLUTION_UNDO.lock().unwrap().clone()
    }

    fn undo_of(device: &str, w: u32, h: u32, hz: u32) -> Option<(String, u32, u32, u32)> {
        Some((device.to_string(), w, h, hz))
    }

    /// 首次切换失败：不得创建还原点（旧实现在切换前登记，失败会留下污染）
    #[test]
    fn first_failed_switch_does_not_create_undo_point() {
        let _guard = undo_test_guard();
        set_undo(None);

        let mut switch = |_w: u32, _h: u32, _hz: Option<u32>| -> Result<(), String> {
            Err("Display mode 2560x1440 not supported".to_string())
        };
        let result = commit_resolution_switch(
            "\\\\.\\DISPLAY1",
            (1920, 1080, 240),
            (2560, 1440, None),
            &mut switch,
        );
        assert!(result.is_err());
        assert_eq!(undo_snapshot(), None, "切换失败不得留下还原点");
    }

    /// 已有还原点时切换失败：既有还原点必须原样保留
    #[test]
    fn existing_undo_point_survives_failed_switch() {
        let _guard = undo_test_guard();
        set_undo(undo_of("\\\\.\\DISPLAY1", 1920, 1080, 240));

        let mut switch = |_w: u32, _h: u32, _hz: Option<u32>| -> Result<(), String> {
            Err("Display mode 3840x2160 not supported".to_string())
        };
        let result = commit_resolution_switch(
            "\\\\.\\DISPLAY1",
            (1024, 768, 60), // 此前已被本应用切到 4:3
            (3840, 2160, None),
            &mut switch,
        );
        assert!(result.is_err());
        assert_eq!(
            undo_snapshot(),
            undo_of("\\\\.\\DISPLAY1", 1920, 1080, 240),
            "既有还原点不得被失败的切换覆盖或清除"
        );
    }

    /// 切换成功：首次真正成功后才提交原模式为还原点；随后恢复成功并清除还原点
    #[test]
    fn successful_switch_commits_undo_and_restore_clears_it() {
        let _guard = undo_test_guard();
        set_undo(None);

        let mut switch = |_w: u32, _h: u32, _hz: Option<u32>| -> Result<(), String> { Ok(()) };
        let applied = commit_resolution_switch(
            "\\\\.\\DISPLAY1",
            (1920, 1080, 240),
            (1024, 768, None),
            &mut switch,
        )
        .expect("switch should succeed");
        assert!(matches!(applied, PresetResolutionResult::Applied));
        assert_eq!(
            undo_snapshot(),
            undo_of("\\\\.\\DISPLAY1", 1920, 1080, 240),
            "切换成功后还原点应记录切换前的完整模式"
        );

        // 注入的恢复切换：记录调用参数，验证恢复走的是还原点里的完整模式
        let restore_calls = std::cell::RefCell::new(Vec::new());
        let mut restore = |w: u32, h: u32, hz: Option<u32>| -> Result<(), String> {
            restore_calls.borrow_mut().push((w, h, hz));
            Ok(())
        };
        let restored =
            commit_resolution_restore("\\\\.\\DISPLAY1", (1024, 768, 60), &mut restore)
                .expect("restore should succeed");
        assert!(matches!(restored, PresetResolutionResult::Restored));
        assert_eq!(undo_snapshot(), None, "恢复成功后还原点应被清除");
        assert_eq!(restore_calls.into_inner(), vec![(1920, 1080, Some(240))]);
    }

    /// 恢复失败：还原点保留，重试可成功
    #[test]
    fn failed_restore_keeps_undo_point_for_retry() {
        let _guard = undo_test_guard();
        set_undo(undo_of("\\\\.\\DISPLAY1", 1920, 1080, 240));

        let mut failing = |_w: u32, _h: u32, _hz: Option<u32>| -> Result<(), String> {
            Err("Display driver failed the specified graphics mode".to_string())
        };
        assert!(
            commit_resolution_restore("\\\\.\\DISPLAY1", (1024, 768, 60), &mut failing).is_err()
        );
        assert_eq!(
            undo_snapshot(),
            undo_of("\\\\.\\DISPLAY1", 1920, 1080, 240),
            "恢复失败时还原点必须保留以便重试"
        );

        let mut retry = |_w: u32, _h: u32, _hz: Option<u32>| -> Result<(), String> { Ok(()) };
        let result =
            commit_resolution_restore("\\\\.\\DISPLAY1", (1024, 768, 60), &mut retry)
                .expect("retry should succeed");
        assert!(matches!(result, PresetResolutionResult::Restored));
        assert_eq!(undo_snapshot(), None);
    }

    /// 已成功切换后（还原点存在），应用不支持的方案：不清除既有还原点、不发起切换
    #[test]
    fn unsupported_request_keeps_existing_undo_point() {
        let _guard = undo_test_guard();
        set_undo(undo_of("\\\\.\\DISPLAY1", 1920, 1080, 240));

        // 当前已在本应用切换后的 2560x1440@144，方案请求 3840x2160（枚举里不存在）
        let modes = DisplayModeList {
            modes: vec![DisplayModeInfo {
                width: 2560,
                height: 1440,
                refresh_rates: vec![144, 60],
                is_current: true,
            }],
            current: Some(CurrentDisplayMode {
                width: 2560,
                height: 1440,
                refresh_rate: 144,
            }),
        };
        let calls = std::cell::RefCell::new(Vec::new());
        let mut switch = |w: u32, h: u32, hz: Option<u32>| -> Result<(), String> {
            calls.borrow_mut().push((w, h, hz));
            Ok(())
        };
        let result = apply_preset_resolution_core(
            "\\\\.\\DISPLAY1",
            &modes,
            Some((3840, 2160, None)),
            &mut switch,
        )
        .expect("unsupported preset must be reported, not an error");
        match result {
            PresetResolutionResult::SkippedUnsupported { requested, reason } => {
                assert_eq!(requested, "3840x2160");
                assert!(reason.contains("3840x2160"), "reason 应包含请求的模式：{reason}");
            }
            other => panic!("expected skipped_unsupported, got {other:?}"),
        }
        assert_eq!(
            undo_snapshot(),
            undo_of("\\\\.\\DISPLAY1", 1920, 1080, 240),
            "跳过不支持方案不得清除既有还原点"
        );
        assert!(calls.into_inner().is_empty(), "不支持时不得发起切换");
    }

    /// 目标与当前一致：Unchanged；还原点已归位时清除，否则保留
    #[test]
    fn unchanged_target_clears_undo_only_when_restored() {
        let _guard = undo_test_guard();
        let modes = DisplayModeList {
            modes: vec![DisplayModeInfo {
                width: 1920,
                height: 1080,
                refresh_rates: vec![240],
                is_current: true,
            }],
            current: Some(CurrentDisplayMode {
                width: 1920,
                height: 1080,
                refresh_rate: 240,
            }),
        };
        let mut switch = |_w: u32, _h: u32, _hz: Option<u32>| -> Result<(), String> { Ok(()) };

        // 还原点与当前模式一致（已归位）→ 应用相同模式应清除还原点
        set_undo(undo_of("\\\\.\\DISPLAY1", 1920, 1080, 240));
        let result = apply_preset_resolution_core(
            "\\\\.\\DISPLAY1",
            &modes,
            Some((1920, 1080, None)),
            &mut switch,
        )
        .expect("same mode should not fail");
        assert!(matches!(result, PresetResolutionResult::Unchanged));
        assert_eq!(undo_snapshot(), None, "已归位时应清除还原点");

        // 还原点与当前模式不一致（还停在 4:3）→ 应用当前模式不得清除还原点
        let modes_43 = DisplayModeList {
            modes: vec![DisplayModeInfo {
                width: 1024,
                height: 768,
                refresh_rates: vec![60],
                is_current: true,
            }],
            current: Some(CurrentDisplayMode {
                width: 1024,
                height: 768,
                refresh_rate: 60,
            }),
        };
        set_undo(undo_of("\\\\.\\DISPLAY1", 1920, 1080, 240));
        let result = apply_preset_resolution_core(
            "\\\\.\\DISPLAY1",
            &modes_43,
            Some((1024, 768, None)),
            &mut switch,
        )
        .expect("same mode should not fail");
        assert!(matches!(result, PresetResolutionResult::Unchanged));
        assert_eq!(
            undo_snapshot(),
            undo_of("\\\\.\\DISPLAY1", 1920, 1080, 240),
            "未归位时还原点必须保留"
        );
    }
}

/// 只读集成测试：枚举主显示器的可用模式，不改动任何系统状态。
#[cfg(test)]
mod display_mode_tests {
    use super::*;

    #[test]
    fn enumerate_primary_display_modes() {
        let list = get_display_modes(None).expect("enumerate display modes");
        assert!(!list.modes.is_empty(), "primary display should expose at least one mode");
        assert!(
            list.modes.iter().any(|m| m.is_current),
            "the current mode should be flagged"
        );
        assert!(
            list.modes
                .iter()
                .all(|m| m.width > 0 && m.height > 0 && !m.refresh_rates.is_empty()),
            "all modes should carry valid dimensions and refresh rates"
        );
        assert!(
            list.modes
                .iter()
                .all(|m| m.refresh_rates.iter().all(|&r| r > 0)),
            "refresh rates should be positive"
        );
        for pair in list.modes.windows(2) {
            assert!(
                pair[0].width as u64 * pair[0].height as u64
                    >= pair[1].width as u64 * pair[1].height as u64,
                "modes should be sorted by area, descending"
            );
        }
        // 刷新率列表降序
        for m in &list.modes {
            for pair in m.refresh_rates.windows(2) {
                assert!(pair[0] > pair[1], "refresh rates should be sorted descending");
            }
        }
        // 当前模式信息应与标记 is_current 的条目一致
        let current = list.current.expect("current mode should be present");
        assert!(
            list.modes
                .iter()
                .any(|m| m.is_current && m.width == current.width && m.height == current.height),
            "current entry should match the flagged mode"
        );
        assert!(
            list.modes
                .iter()
                .find(|m| m.is_current)
                .map(|m| m.refresh_rates.contains(&current.refresh_rate))
                .unwrap_or(false),
            "current refresh rate should be among the current resolution's rates"
        );
    }

    #[test]
    fn parse_resolution_formats() {
        assert_eq!(parse_resolution("1024x768"), Some((1024, 768, None)));
        assert_eq!(parse_resolution("2560X1440"), Some((2560, 1440, None)));
        assert_eq!(parse_resolution(" 1920 × 1080 "), Some((1920, 1080, None)));
        assert_eq!(parse_resolution("1024x768@60"), Some((1024, 768, Some(60))));
        assert_eq!(parse_resolution("2560x1440@ 280"), Some((2560, 1440, Some(280))));
        assert_eq!(parse_resolution("0x1080"), None);
        assert_eq!(parse_resolution("1080"), None);
        assert_eq!(parse_resolution("axb"), None);
        assert_eq!(parse_resolution("1024x768@0"), None);
    }

    fn make_mode(
        w: u32,
        h: u32,
        hz: u32,
        bpp: u32,
        flags: u32,
        fixed: u32,
        orient: u32,
    ) -> DEVMODEW {
        let mut dm_fields = DM_DISPLAYORIENTATION
            | DM_BITSPERPEL
            | DM_PELSWIDTH
            | DM_PELSHEIGHT
            | DM_DISPLAYFLAGS
            | DM_DISPLAYFREQUENCY;
        if fixed != DMDFO_DEFAULT {
            dm_fields |= DM_DISPLAYFIXEDOUTPUT;
        }
        DEVMODEW {
            dmSpecVersion: 0x0401,
            dmDriverVersion: 0x0401,
            dmFields: dm_fields,
            dmDisplayOrientation: orient,
            dmDisplayFixedOutput: fixed,
            dmBitsPerPel: bpp,
            dmPelsWidth: w,
            dmPelsHeight: h,
            dmDisplayFlags: flags,
            dmDisplayFrequency: hz,
            ..Default::default()
        }
    }

    #[test]
    fn devmodew_matches_win32_sdk_layout() {
        assert_eq!(std::mem::size_of::<DEVMODEW>(), 220);
        assert_eq!(std::mem::offset_of!(DEVMODEW, dmFields), 72);
        assert_eq!(std::mem::offset_of!(DEVMODEW, dmPosition), 76);
        assert_eq!(std::mem::offset_of!(DEVMODEW, dmDisplayOrientation), 84);
        assert_eq!(std::mem::offset_of!(DEVMODEW, dmDisplayFixedOutput), 88);
        assert_eq!(std::mem::offset_of!(DEVMODEW, dmBitsPerPel), 168);
        assert_eq!(std::mem::offset_of!(DEVMODEW, dmPelsWidth), 172);
        assert_eq!(std::mem::offset_of!(DEVMODEW, dmPelsHeight), 176);
        assert_eq!(std::mem::offset_of!(DEVMODEW, dmDisplayFlags), 180);
        assert_eq!(std::mem::offset_of!(DEVMODEW, dmDisplayFrequency), 184);
    }

    #[test]
    fn mode_filter_excludes_interlaced_grayscale_low_bpp_and_wrong_orientation() {
        let current = make_mode(2560, 1440, 240, 32, 0, 0, 0);
        let candidates = vec![
            make_mode(2560, 1440, 240, 32, 0, 0, 0),
            // 隔行扫描（AMD/HDMI 常见花屏诱因）必须被过滤
            make_mode(1920, 1080, 60, 32, DM_INTERLACED, 0, 0),
            make_mode(1920, 1080, 30, 32, DM_INTERLACED, 0, 0),
            // 灰度标志必须被过滤
            make_mode(1920, 1080, 60, 32, DM_GRAYSCALE, 0, 0),
            // 8/16-bit 低色深兼容模式必须被过滤
            make_mode(1920, 1080, 144, 16, 0, 0, 0),
            make_mode(1280, 960, 240, 8, 0, 0, 0),
            // 竖屏旋转方向不一致必须被过滤
            make_mode(1080, 1920, 144, 32, 0, 0, 1),
            // 合法 32-bit 逐行模式（含不同 fixed output 去重）
            make_mode(1920, 1080, 144, 32, 0, 0, 0),
            make_mode(1920, 1080, 144, 32, 0, 1, 0),
            make_mode(1920, 1080, 120, 32, 0, 2, 0),
        ];

        let list = build_display_mode_list(&candidates, Some(&current));
        assert_eq!(list.modes.len(), 2);
        assert_eq!(list.modes[0].width, 2560);
        assert_eq!(list.modes[0].height, 1440);
        assert_eq!(list.modes[0].refresh_rates, vec![240]);
        assert!(list.modes[0].is_current);
        assert_eq!(list.modes[1].width, 1920);
        assert_eq!(list.modes[1].height, 1080);
        assert_eq!(list.modes[1].refresh_rates, vec![144, 120]);
    }

    #[test]
    fn refresh_rate_selection_never_blindly_jumps_above_current() {
        // 精确命中当前刷新率
        assert_eq!(
            select_target_refresh_rate(&[240, 144, 60], 144, None, 1280, 960).unwrap(),
            144
        );
        // 目标不含当前 144Hz：取 <=144 的最高值 120Hz，不跳升到 240Hz
        assert_eq!(
            select_target_refresh_rate(&[240, 120, 60], 144, None, 1280, 960).unwrap(),
            120
        );
        // 目标不含当前 60Hz（仅 59Hz/144Hz）：取 59Hz，不跳升到 144Hz
        assert_eq!(
            select_target_refresh_rate(&[144, 75, 59], 60, None, 1920, 1080).unwrap(),
            59
        );
        // 全部高于当前 59Hz（如 [144, 60]）：取最接近的 60Hz，不跳到 144Hz
        assert_eq!(
            select_target_refresh_rate(&[144, 60], 59, None, 1920, 1080).unwrap(),
            60
        );
        // 显式指定 @Hz 必须精确匹配
        assert_eq!(
            select_target_refresh_rate(&[240, 144, 60], 60, Some(240), 1920, 1080).unwrap(),
            240
        );
        assert!(select_target_refresh_rate(&[144, 60], 60, Some(240), 1920, 1080).is_err());
    }

    #[test]
    fn select_target_devmode_reuses_driver_fields_prefers_fixed_output_and_sanitizes() {
        let mut current = make_mode(2560, 1440, 240, 32, 0, 1, 0);
        current.dmFields |= DM_POSITION;
        current.dmPosition = windows::Win32::Foundation::POINTL { x: 1920, y: 0 };

        let mut stretch_mode = make_mode(1280, 960, 240, 32, 0, 1, 0);
        stretch_mode.dmDriverExtra = 64; // 模拟异常驱动返回非零 extra
        stretch_mode.dmFields |= DM_POSITION;
        let default_mode = make_mode(1280, 960, 240, 32, 0, 0, 0);
        let interlaced_mode = make_mode(1280, 960, 240, 32, DM_INTERLACED, 1, 0);

        let chosen = select_target_devmode(
            &[interlaced_mode, default_mode, stretch_mode],
            Some(&current),
            1280,
            960,
            None,
        )
        .expect("should pick matching progressive stretch mode");

        assert_eq!(chosen.dmPelsWidth, 1280);
        assert_eq!(chosen.dmPelsHeight, 960);
        assert_eq!(chosen.dmDisplayFrequency, 240);
        assert_eq!(chosen.dmBitsPerPel, 32);
        assert_eq!(chosen.dmDisplayFlags, 0);
        assert_eq!(chosen.dmDisplayFixedOutput, 1);
        assert_eq!(chosen.dmSpecVersion, 0x0401);
        assert_eq!(chosen.dmSize, 220);
        assert_eq!(chosen.dmDriverExtra, 0, "必须清零 dmDriverExtra 防止越界读取");
        assert_eq!(chosen.dmFields & DM_POSITION, 0, "不得携带 DM_POSITION 破坏多屏坐标");
        assert_ne!(chosen.dmFields & DM_BITSPERPEL, 0);
        assert_ne!(chosen.dmFields & DM_DISPLAYFLAGS, 0);
    }

    #[test]
    fn resolution_guard_core_timeout_confirm_chained_and_displace() {
        let mut guard = ResolutionGuardCore::new();
        let t0 = std::time::Instant::now();
        let timeout = std::time::Duration::from_secs(15);

        let mode_a = make_mode(2560, 1440, 240, 32, 0, 0, 0);
        let mode_b = make_mode(1920, 1080, 240, 32, 0, 0, 0);
        let mode_c = make_mode(1280, 960, 240, 32, 0, 0, 0);

        // 1. 首次切换 A -> B：挂接守卫
        let token1 = match guard.arm(
            t0,
            "\\\\.\\DISPLAY1".into(),
            mode_a,
            mode_b,
            None,
            true,
            timeout,
        ) {
            ArmOutcome::Armed {
                confirmation,
                displaced,
            } => {
                assert!(displaced.is_none());
                assert_eq!(confirmation.previous, CurrentDisplayMode::from_devmode(&mode_a));
                assert_eq!(confirmation.target, CurrentDisplayMode::from_devmode(&mode_b));
                assert!(confirmation.persist_on_confirm);
                confirmation.token
            }
            ArmOutcome::ReturnedToConfirmed => panic!("expected Armed"),
        };

        // 未到超时时刻不触发自动回滚
        assert!(guard.take_if_expired(t0 + std::time::Duration::from_secs(14)).is_none());
        // 过期 token 不能误消掉当前守卫
        assert!(guard.take_matching(token1 + 99).is_none());

        // 2. 未确认时继续切 B -> C：回滚基线必须仍为 A（而非未确认的 B），并重置超时
        let t1 = t0 + std::time::Duration::from_secs(5);
        let token2 = match guard.arm(
            t1,
            "\\\\.\\DISPLAY1".into(),
            mode_b,
            mode_c,
            Some(("\\\\.\\DISPLAY1".into(), 2560, 1440, 240)),
            false,
            timeout,
        ) {
            ArmOutcome::Armed {
                confirmation,
                displaced,
            } => {
                assert!(displaced.is_none());
                assert_ne!(confirmation.token, token1);
                assert_eq!(
                    confirmation.previous,
                    CurrentDisplayMode::from_devmode(&mode_a),
                    "连续未确认切换必须保留最初已确认的 A 作为回滚基线"
                );
                assert_eq!(confirmation.target, CurrentDisplayMode::from_devmode(&mode_c));
                assert!(confirmation.persist_on_confirm);
                confirmation.token
            }
            ArmOutcome::ReturnedToConfirmed => panic!("expected Armed"),
        };

        // 旧 token1 已失效
        assert!(guard.take_matching(token1).is_none());
        // t1 + 15s 到期后自动取出并还原到 A 与原始 undo_before (None)
        let expired = guard
            .take_if_expired(t1 + timeout)
            .expect("should expire at t1 + 15s");
        assert_eq!(expired.token, token2);
        assert_eq!(expired.previous_summary, CurrentDisplayMode::from_devmode(&mode_a));
        assert_eq!(expired.undo_before, None);
        assert!(guard.snapshot(t1 + timeout).is_none());

        // 3. 在未确认期间手动切回原模式 A -> 自动清除守卫
        assert!(matches!(
            guard.arm(t1, "\\\\.\\DISPLAY1".into(), mode_a, mode_b, None, true, timeout),
            ArmOutcome::Armed { .. }
        ));
        assert!(matches!(
            guard.arm(t1, "\\\\.\\DISPLAY1".into(), mode_b, mode_a, None, true, timeout),
            ArmOutcome::ReturnedToConfirmed
        ));
        assert!(guard.snapshot(t1).is_none());

        // 4. 在另一块显示器切换时，顶出第一块屏的未确认条目以便立即回滚
        assert!(matches!(
            guard.arm(t1, "\\\\.\\DISPLAY1".into(), mode_a, mode_b, None, true, timeout),
            ArmOutcome::Armed { .. }
        ));
        match guard.arm(t1, "\\\\.\\DISPLAY2".into(), mode_a, mode_c, None, true, timeout) {
            ArmOutcome::Armed {
                confirmation,
                displaced,
            } => {
                assert_eq!(confirmation.device_id, "\\\\.\\DISPLAY2");
                let old = displaced.expect("DISPLAY1 pending entry should be displaced");
                assert_eq!(old.device_name, "\\\\.\\DISPLAY1");
                assert_eq!(old.previous_summary, CurrentDisplayMode::from_devmode(&mode_a));
            }
            ArmOutcome::ReturnedToConfirmed => panic!("expected Armed"),
        }
    }
}

#[tauri::command]
pub fn get_icc_profiles() -> Result<Vec<IccProfile>, String> {
    let color_dir = color_dir();

    if !color_dir.exists() {
        return Err("ICC profile directory not found".to_string());
    }

    let mut profiles = Vec::new();

    if let Ok(entries) = fs::read_dir(color_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if is_icc_ext(&path) {
                let name = path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("Unknown")
                    .to_string();

                let is_protected = is_protected_system_icc(&name);
                profiles.push(IccProfile {
                    name,
                    path: path.to_string_lossy().to_string(),
                    is_active: false,
                    is_protected,
                });
            }
        }
    }

    Ok(profiles)
}

fn read_u16_be(data: &[u8], offset: usize) -> u16 {
    // 越界返回 0，避免解析损坏/截断的 ICC 时直接 panic（这些数据来自用户导入的文件）
    match data.get(offset..offset + 2) {
        Some(b) => u16::from_be_bytes([b[0], b[1]]),
        None => 0,
    }
}

fn read_u32_be(data: &[u8], offset: usize) -> u32 {
    match data.get(offset..offset + 4) {
        Some(b) => u32::from_be_bytes([b[0], b[1], b[2], b[3]]),
        None => 0,
    }
}

/// 从 ICC 文件解析 vcgt 标签，返回 [R256, G256, B256] 的 gamma ramp（每个值 0..=65535）
pub(crate) fn parse_vcgt(icc_data: &[u8]) -> Option<[[u16; 256]; 3]> {
    if icc_data.len() < 132 { return None; }

    // ICC header: tag count at offset 128
    let tag_count = read_u32_be(icc_data, 128) as usize;
    let tag_table_start = 132;

    // 查找 vcgt 标签 (0x76636774)
    let vcgt_sig: u32 = 0x76636774;
    let mut vcgt_offset = 0usize;
    let mut vcgt_size = 0usize;

    for i in 0..tag_count {
        let base = tag_table_start + i * 12;
        if base + 12 > icc_data.len() { break; }
        let sig = read_u32_be(icc_data, base);
        if sig == vcgt_sig {
            vcgt_offset = read_u32_be(icc_data, base + 4) as usize;
            vcgt_size = read_u32_be(icc_data, base + 8) as usize;
            break;
        }
    }

    if vcgt_offset == 0 || vcgt_offset + 12 > icc_data.len() {
        eprintln!("ICC: No vcgt tag found");
        return None;
    }

    let vcgt_end = vcgt_offset.checked_add(vcgt_size)?;
    if vcgt_size < 12 || vcgt_end > icc_data.len() { return None; }
    let vcgt = &icc_data[vcgt_offset..vcgt_end];
    let gamma_type = read_u32_be(vcgt, 8);

    let mut ramp = [[0u16; 256]; 3];

    if gamma_type == 0 {
        // Table type
        if vcgt.len() < 18 { return None; }
        let channels = read_u16_be(vcgt, 12) as usize;
        let entry_count = read_u16_be(vcgt, 14) as usize;
        let entry_size = read_u16_be(vcgt, 16) as usize;

        eprintln!("ICC: vcgt table: channels={} entries={} entry_size={}", channels, entry_count, entry_size);

        if channels < 3 || entry_count == 0 || entry_size == 0 { return None; }
        if entry_size != 1 && entry_size != 2 { return None; }
        // 用 checked 运算算总长，避免超大 entry_count/entry_size 相乘溢出后绕过边界检查
        let need = channels
            .checked_mul(entry_count)
            .and_then(|v| v.checked_mul(entry_size))
            .and_then(|v| v.checked_add(18));
        match need {
            Some(n) if vcgt.len() >= n => {}
            _ => return None,
        }

        for ch in 0..3 {
            for i in 0..256 {
                // 插值到 256 个条目
                let src_idx = i * (entry_count - 1) / 255;
                let src_idx = src_idx.min(entry_count - 1);
                let data_offset = 18 + ch * entry_count * entry_size + src_idx * entry_size;
                let val = if entry_size == 2 {
                    read_u16_be(vcgt, data_offset)
                } else {
                    (vcgt[data_offset] as u16) << 8
                };
                ramp[ch][i] = val;
            }
        }
    } else if gamma_type == 1 {
        // Formula type：每通道 3 个 s15Fixed16 值（各 4 字节，= raw_i32 / 65536），
        // 顺序为 R{gamma,min,max} G{gamma,min,max} B{gamma,min,max}，标签体至少 12 + 9*4 = 48 字节
        if vcgt.len() < 12 + 9 * 4 { return None; }
        eprintln!("ICC: vcgt formula type");
        let read_s15f16 = |off: usize| read_u32_be(vcgt, off) as i32 as f64 / 65536.0;
        for ch in 0..3 {
            let base = 12 + ch * 12;
            let gamma = read_s15f16(base);
            let min = read_s15f16(base + 4);
            let max = read_s15f16(base + 8);
            // 非法参数（gamma<=0 或 max<=min）会算出无意义/全 0 曲线，直接放弃这个 ICC
            if !(gamma > 0.0) || max <= min {
                return None;
            }
            for i in 0..256 {
                let x = i as f64 / 255.0;
                let y = (min + (max - min) * x.powf(gamma)).clamp(0.0, 1.0);
                ramp[ch][i] = (y * 65535.0).round() as u16;
            }
        }
    } else {
        eprintln!("ICC: Unknown vcgt type: {}", gamma_type);
        return None;
    }

    Some(ramp)
}

/// Read the same local/system ICC used by the existing loader, without WCS or
/// display PnP dependency. Absence of VCGT differs from an invalid ICC file.
pub(crate) fn read_profile_curve(profile_path: &str) -> Result<Option<[[u16; 256]; 3]>, String> {
    let source = PathBuf::from(profile_path);
    let name = source.file_name().ok_or("Invalid ICC path")?;
    let installed = color_dir().join(name);
    let path = if installed.exists() { installed } else { source };
    let bytes = fs::read(&path).map_err(|e| format!("Failed to read ICC '{}': {e}", path.display()))?;
    let has_vcgt = crate::icc_validation::validate_profile_tags(&bytes)
        .map_err(|error| format!("Invalid ICC '{}': {error}", path.display()))?;
    let declared = read_u32_be(&bytes, 0) as usize;
    let tags = read_u32_be(&bytes, 128) as usize;
    if declared < 132 || declared > bytes.len()
        || tags.checked_mul(12).and_then(|n| n.checked_add(132)).is_none_or(|n| n > declared) {
        return Err(format!("Truncated ICC profile: {}", path.display()));
    }
    let curve = parse_vcgt(&bytes[..declared]);
    if has_vcgt && curve.is_none() {
        return Err(format!("ICC VCGT cannot be parsed: {}", path.display()));
    }
    Ok(curve)
}

#[cfg(test)]
mod vcgt_extent_tests {
    use super::*;

    fn table_profile(tag_size: u32) -> Vec<u8> {
        let mut bytes = vec![0u8; 144 + 18 + 3 * 256 * 2];
        let size = bytes.len() as u32;
        bytes[0..4].copy_from_slice(&size.to_be_bytes());
        bytes[36..40].copy_from_slice(b"acsp");
        bytes[128..132].copy_from_slice(&1u32.to_be_bytes());
        bytes[132..136].copy_from_slice(b"vcgt");
        bytes[136..140].copy_from_slice(&144u32.to_be_bytes());
        bytes[140..144].copy_from_slice(&tag_size.to_be_bytes());
        bytes[144..148].copy_from_slice(b"vcgt");
        bytes[156..158].copy_from_slice(&3u16.to_be_bytes());
        bytes[158..160].copy_from_slice(&256u16.to_be_bytes());
        bytes[160..162].copy_from_slice(&2u16.to_be_bytes());
        for channel in 0..3 {
            for i in 0..256 {
                let offset = 162 + channel * 512 + i * 2;
                bytes[offset..offset + 2].copy_from_slice(&((i * 257) as u16).to_be_bytes());
            }
        }
        bytes
    }

    #[test]
    fn table_parser_cannot_consume_data_outside_declared_tag() {
        let truncated = table_profile(18);
        assert!(parse_vcgt(&truncated).is_none());
        assert!(crate::icc_validation::validate_profile_tags(&truncated).is_err());
        let valid = table_profile(18 + 3 * 256 * 2);
        let ramp = parse_vcgt(&valid).unwrap();
        assert_eq!(ramp[0][128], 32896);
        assert_eq!(ramp[2][255], 65535);
        assert_eq!(crate::icc_validation::validate_profile_tags(&valid), Ok(true));
    }

    #[test]
    fn invalid_tag_extent_never_panics_or_reads_neighbor_bytes() {
        assert!(parse_vcgt(&table_profile(u32::MAX)).is_none());
        assert!(parse_vcgt(&table_profile(11)).is_none());
    }
}

/// 应用 ICC 配置（WCS 注册 + vcgt 直写 LUT）。**调用方必须已持颜色写门闩**
/// （set_icc_profile 命令 / apply_color_config_from / restore_default_icc 都在
/// 闩内调用）；外部写入的代号递增由门闩统一完成。
pub(crate) fn apply_icc_profile(profile_path: &str, device_id: Option<String>) -> Result<(), String> {
    let target = crate::nvidia::resolve_display_id(device_id.clone());
    if crate::color_backend::active_backend(&target) == crate::color_backend::Backend::Nvidia {
        return crate::color_backend::apply_icc_locked(&target, profile_path);
    }
    apply_icc_profile_standard(profile_path, device_id)
}

/// Query the effective legacy ICC association on every application. Never use
/// an in-process cache: Windows color settings can be changed outside this app.
struct ProfileAssociation {
    per_user: bool,
    name: String,
}

fn same_profile_name(left: &str, right: &str) -> bool {
    // WCS may return a full Windows path or just a filename.
    let basename = |name: &str| {
        name.rsplit(['\\', '/'])
            .next()
            .unwrap_or(name)
            .to_lowercase()
    };
    !left.is_empty() && basename(left) == basename(right)
}

fn ensure_profile_association(
    desired: &str,
    query: impl FnOnce() -> Result<ProfileAssociation, String>,
    update: impl FnOnce(bool) -> Result<(), String>,
) -> Result<bool, String> {
    let state = query();
    if let Ok(current) = &state {
        if same_profile_name(&current.name, desired) {
            return Ok(false);
        }
    }
    let enable_per_user = state.as_ref().map_or(true, |s| !s.per_user);
    if let Err(error) = state {
        crate::debug_recorder::log(
            "icc",
            format!("WCS 当前关联查询失败，按原路径设置：{error}"),
        );
    }
    update(enable_per_user)?;
    Ok(true)
}

/// An absent explicit WCS default is not proof that the display has no ICC.
/// Read the current output profile from a fresh DC before deciding to register.
fn profile_association_with_fallback(
    per_user: bool,
    legacy: impl FnOnce() -> Result<String, String>,
    output: impl FnOnce() -> Result<String, String>,
) -> Result<ProfileAssociation, String> {
    let name = match legacy() {
        Ok(name) => name,
        Err(legacy_error) => match output() {
            Ok(name) => {
                crate::debug_recorder::log(
                    "icc",
                    format!(
                        "WCS 默认记录查询失败：{legacy_error}；改用 GDI 当前输出 ICC：'{name}'"
                    ),
                );
                name
            }
            Err(output_error) => {
                return Err(format!(
                    "WCS: {legacy_error} | 当前输出 ICC: {output_error}"
                ))
            }
        },
    };
    if name.is_empty() {
        return Err("Empty current ICC profile name".into());
    }
    Ok(ProfileAssociation { per_user, name })
}

/// WCS device-default ICC subtypes in preference order:
/// - `CPST_STANDARD_DISPLAY_COLOR_MODE` (Windows 10 1709+ / Win11 24H2) reads
///   and writes the display's standard `ICMProfile` association even when ACM
///   (WCG) or HDR is active, where legacy `CPST_NONE` queries return
///   `ERROR_FILE_NOT_FOUND` and writes under HDR target `ICMProfileAC`.
/// - `CPST_NONE` remains as a fallback for older Windows builds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DisplayProfileSubtype {
    StandardDisplayColorMode,
    None,
}

impl DisplayProfileSubtype {
    fn label(self) -> &'static str {
        match self {
            Self::StandardDisplayColorMode => "CPST_STANDARD_DISPLAY_COLOR_MODE",
            Self::None => "CPST_NONE",
        }
    }

    fn to_win32(self) -> windows::Win32::UI::ColorSystem::COLORPROFILESUBTYPE {
        use windows::Win32::UI::ColorSystem::{CPST_NONE, CPST_STANDARD_DISPLAY_COLOR_MODE};
        match self {
            Self::StandardDisplayColorMode => CPST_STANDARD_DISPLAY_COLOR_MODE,
            Self::None => CPST_NONE,
        }
    }
}

fn try_display_profile_subtypes<T>(
    mut attempt: impl FnMut(DisplayProfileSubtype) -> Result<T, String>,
) -> Result<T, String> {
    match attempt(DisplayProfileSubtype::StandardDisplayColorMode) {
        Ok(value) => Ok(value),
        Err(standard_error) => attempt(DisplayProfileSubtype::None).map_err(|legacy_error| {
            format!(
                "{}: {standard_error} | {}: {legacy_error}",
                DisplayProfileSubtype::StandardDisplayColorMode.label(),
                DisplayProfileSubtype::None.label(),
            )
        }),
    }
}

fn query_wcs_default_subtype(
    scope: windows::Win32::UI::ColorSystem::WCS_PROFILE_MANAGEMENT_SCOPE,
    device: windows::core::PCWSTR,
    subtype: DisplayProfileSubtype,
) -> Result<String, String> {
    use windows::core::PWSTR;
    use windows::Win32::UI::ColorSystem::*;
    let mut bytes = 0u32;
    unsafe {
        if !WcsGetDefaultColorProfileSize(scope, device, CPT_ICC, subtype.to_win32(), 0, &mut bytes)
            .as_bool()
        {
            return Err(format!(
                "WcsGetDefaultColorProfileSize(scope={} subtype={}): {}",
                scope.0,
                subtype.label(),
                windows::core::Error::from_win32()
            ));
        }
        if bytes < 2 || bytes % 2 != 0 || bytes > 65536 {
            return Err(format!("WCS returned invalid profile buffer size: {bytes}"));
        }
        let mut name = vec![0u16; bytes as usize / 2];
        if !WcsGetDefaultColorProfile(
            scope,
            device,
            CPT_ICC,
            subtype.to_win32(),
            0,
            bytes,
            PWSTR(name.as_mut_ptr()),
        )
        .as_bool()
        {
            return Err(format!(
                "WcsGetDefaultColorProfile(scope={} subtype={}): {}",
                scope.0,
                subtype.label(),
                windows::core::Error::from_win32()
            ));
        }
        let end = name
            .iter()
            .position(|v| *v == 0)
            .ok_or("WCS returned an unterminated profile name")?;
        if end == 0 {
            return Err("WCS returned an empty profile name".into());
        }
        Ok(String::from_utf16_lossy(&name[..end]))
    }
}

fn query_profile_association(pnp: &str, device_id: &str) -> Result<ProfileAssociation, String> {
    use windows::core::PCWSTR;
    use windows::Win32::{Foundation::BOOL, UI::ColorSystem::*};
    let device: Vec<u16> = pnp.encode_utf16().chain(Some(0)).collect();
    let device = PCWSTR(device.as_ptr());
    let mut per_user = BOOL(0);
    let scope_query = unsafe { WcsGetUsePerUserProfiles(device, CLASS_MONITOR, &mut per_user) };
    if !scope_query.as_bool() {
        return Err(format!(
            "WcsGetUsePerUserProfiles: {}",
            windows::core::Error::from_win32()
        ));
    }
    let per_user = per_user.as_bool();
    let scope = if per_user {
        WCS_PROFILE_MANAGEMENT_SCOPE_CURRENT_USER
    } else {
        WCS_PROFILE_MANAGEMENT_SCOPE_SYSTEM_WIDE
    };
    profile_association_with_fallback(
        per_user,
        || try_display_profile_subtypes(|subtype| query_wcs_default_subtype(scope, device, subtype)),
        || read_output_icc_profile(device_id),
    )
}

pub(crate) fn read_output_icc_profile(device_id: &str) -> Result<String, String> {
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Graphics::Gdi::{CreateDCW, DeleteDC};
    use windows::Win32::UI::ColorSystem::GetICMProfileW;
    let device: Vec<u16> = device_id.encode_utf16().chain(Some(0)).collect();
    let hdc = unsafe { CreateDCW(PCWSTR(device.as_ptr()), None, None, None) };
    if hdc.is_invalid() {
        return Err(format!("CreateDCW failed for {device_id}"));
    }
    let result = (|| {
        // Start with a real buffer. Some Windows versions return FALSE/122 for
        // the documented NULL size probe even when they provide the length.
        let mut buffer = vec![0u16; 260];
        for _ in 0..2 {
            let mut chars = buffer.len() as u32;
            if unsafe { GetICMProfileW(hdc, &mut chars, PWSTR(buffer.as_mut_ptr())) }.as_bool() {
                let end = buffer
                    .iter()
                    .position(|v| *v == 0)
                    .ok_or("GDI returned an unterminated ICC profile name")?;
                if end == 0 {
                    return Err("GDI returned an empty ICC profile name".into());
                }
                return Ok(String::from_utf16_lossy(&buffer[..end]));
            }
            let error = unsafe { windows::Win32::Foundation::GetLastError() };
            if error == windows::Win32::Foundation::ERROR_INSUFFICIENT_BUFFER
                && chars as usize > buffer.len()
                && chars <= 32768
            {
                buffer.resize(chars as usize, 0);
                continue;
            }
            return Err(format!(
                "GetICMProfileW failed for {device_id}: win32={}",
                error.0
            ));
        }
        Err("GDI ICC profile name exceeded the query buffer".into())
    })();
    unsafe {
        let _ = DeleteDC(hdc);
    }
    result
}

/// Validate the installed bytes and prepare the association, without writing a
/// gamma curve or resetting DVC. A preset writes its final composed curve later.
fn prepare_icc_profile_standard(
    profile_path: &str,
    device_id: Option<String>,
) -> Result<Vec<u8>, String> {
    let _files = lock_icc_files()?;
    use windows::core::PCWSTR;
    use windows::Win32::UI::ColorSystem::*;
    let file_name = PathBuf::from(profile_path)
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or("Invalid profile path")?
        .to_string();
    let target = crate::nvidia::resolve_display_id(device_id.clone());
    crate::debug_recorder::log("icc", format!("准备 ICC：'{file_name}' device={target}"));
    let dest_path = color_dir().join(&file_name);
    if !dest_path.exists() {
        fs::copy(profile_path, &dest_path)
            .map_err(|e| format!("Failed to copy ICC profile: {e}"))?;
    }
    let icc_data = fs::read(&dest_path).map_err(|e| format!("Failed to read ICC file: {e}"))?;
    crate::icc_validation::validate_profile_tags(&icc_data)
        .map_err(|e| format!("Invalid ICC profile '{file_name}': {e}"))?;
    let pnp_id = resolve_device_pnp(device_id)?;
    let outcome = ensure_profile_association(
        &file_name,
        || query_profile_association(&pnp_id, &target),
        |enable_per_user| {
            let device: Vec<u16> = pnp_id.encode_utf16().chain(Some(0)).collect();
            let name: Vec<u16> = file_name.encode_utf16().chain(Some(0)).collect();
            let path: Vec<u16> = dest_path
                .to_string_lossy()
                .encode_utf16()
                .chain(Some(0))
                .collect();
            let device = PCWSTR(device.as_ptr());
            let name = PCWSTR(name.as_ptr());
            // Keep the old best-effort association behavior, but report every failure.
            let mut failures = Vec::new();
            let mut check = |step: &str, success: bool| {
                if !success {
                    failures.push(format!("{step}: {}", windows::core::Error::from_win32()));
                }
            };
            unsafe {
                check(
                    "InstallColorProfileW",
                    InstallColorProfileW(None, PCWSTR(path.as_ptr())).as_bool(),
                );
                if enable_per_user {
                    check(
                        "WcsSetUsePerUserProfiles",
                        WcsSetUsePerUserProfiles(device, CLASS_MONITOR, true).as_bool(),
                    );
                }
                check(
                    "WcsAssociateColorProfileWithDevice",
                    WcsAssociateColorProfileWithDevice(
                        WCS_PROFILE_MANAGEMENT_SCOPE_CURRENT_USER,
                        name,
                        device,
                    )
                    .as_bool(),
                );
                if let Err(error) = try_display_profile_subtypes(|subtype| {
                    if WcsSetDefaultColorProfile(
                        WCS_PROFILE_MANAGEMENT_SCOPE_CURRENT_USER,
                        device,
                        CPT_ICC,
                        subtype.to_win32(),
                        0,
                        name,
                    )
                    .as_bool()
                    {
                        Ok(())
                    } else {
                        Err(windows::core::Error::from_win32().to_string())
                    }
                }) {
                    failures.push(format!("WcsSetDefaultColorProfile: {error}"));
                }
            }
            if failures.is_empty() {
                Ok(())
            } else {
                Err(failures.join(" | "))
            }
        },
    );
    match outcome {
        Ok(false) => crate::debug_recorder::log(
            "icc",
            format!("WCS 关联相同，跳过注册/默认配置更新：'{file_name}' pnp={pnp_id}"),
        ),
        Ok(true) => {
            crate::debug_recorder::log("icc", format!("WCS 关联已更新：'{file_name}' pnp={pnp_id}"))
        }
        Err(error) => {
            crate::debug_recorder::log(
                "icc",
                format!("WCS 关联设置失败，继续应用颜色曲线：{error}"),
            );
            crate::color_backend::note_warning(
                &target,
                format!("颜色曲线继续应用，系统 ICC 关联失败：{error}"),
            );
        }
    }
    Ok(icc_data)
}

pub(crate) fn prepare_preset_icc_standard(
    profile_path: Option<&str>,
    device_id: &str,
) -> Result<Option<[[u16; 256]; 3]>, String> {
    let default_path;
    let path = match profile_path {
        Some(path) => path,
        None => {
            default_path = find_system_default_profile()?
                .to_string_lossy()
                .into_owned();
            &default_path
        }
    };
    let data = prepare_icc_profile_standard(path, Some(device_id.into()))?;
    Ok(profile_path.and_then(|_| parse_vcgt(&data)))
}

/// Transition/manual helper: explicitly uses WCS/GDI. Caller holds the latch.
pub(crate) fn apply_icc_profile_standard(profile_path: &str, device_id: Option<String>) -> Result<(), String> {
    let target = crate::nvidia::resolve_display_id(device_id);
    let icc_data = prepare_icc_profile_standard(profile_path, Some(target.clone()))?;
    let previous_base = crate::nvidia::icc_base_for_display(&target);
    use windows::Win32::UI::ColorSystem::*;
    unsafe {
        // 2. 直接用 SetDeviceGammaRamp 写入显卡 LUT（立即生效）
        if let Some(ramp) = parse_vcgt(&icc_data) {
            crate::debug_recorder::log(
                "icc",
                format!(
                    "vcgt 有效：中间调 R={} G={} B={}（高字节 0-255）",
                    ramp[0][128] >> 8,
                    ramp[1][128] >> 8,
                    ramp[2][128] >> 8
                ),
            );
            let adapter_id = &target;

            // 同步给 nvidia 调节层，后续滑块调节将在此基础上叠加
            crate::nvidia::set_icc_base_ramp_for_display(adapter_id, Some(ramp));

            // 用 adapter name 创建 DC
            let adapter_w: Vec<u16> = adapter_id.encode_utf16().chain(std::iter::once(0)).collect();
            let hdc = windows::Win32::Graphics::Gdi::CreateDCW(
                windows::core::PCWSTR(adapter_w.as_ptr()),
                None,
                None,
                None,
            );

            if !hdc.is_invalid() {
                // SetDeviceGammaRamp 需要 3x256 u16 数组，值在高位字节
                let mut gamma_ramp = [0u16; 768]; // R[256] G[256] B[256]
                for i in 0..256 {
                    gamma_ramp[i]       = ramp[0][i]; // R
                    gamma_ramp[256 + i] = ramp[1][i]; // G
                    gamma_ramp[512 + i] = ramp[2][i]; // B
                }
                let result = SetDeviceGammaRamp(
                    hdc,
                    gamma_ramp.as_ptr() as *const _,
                );
                eprintln!("ICC: SetDeviceGammaRamp result: {:?}", result);
                crate::debug_recorder::log(
                    "icc",
                    format!(
                        "SetDeviceGammaRamp device={adapter_id} 返回={}（TRUE≠生效，见 verify 行）",
                        result.as_bool()
                    ),
                );
                crate::debug_recorder::verify_ramp(adapter_id, &gamma_ramp);
                // 写入成功即缓存为该显示器的最终 LUT（恢复调度的期望曲线）。
                // 若随后还有 NVIDIA 滑块叠加，apply_gamma_ramp_locked 会再以
                // 合成结果覆盖缓存，方案应用结束时缓存就是真正的最终曲线。
                if result.as_bool() {
                    crate::nvidia::cache_final_ramp(adapter_id, &gamma_ramp);
                }
                let _ = windows::Win32::Graphics::Gdi::DeleteDC(hdc);
                if !result.as_bool() {
                    crate::nvidia::set_icc_base_ramp_for_display(&target, previous_base);
                    return Err(format!("SetDeviceGammaRamp failed for {adapter_id}"));
                }
            } else {
                eprintln!("ICC: Failed to create DC for adapter: {}", adapter_id);
                crate::debug_recorder::log("icc", format!("CreateDCW 失败：{adapter_id}"));
                crate::nvidia::set_icc_base_ramp_for_display(&target, previous_base);
                return Err(format!("CreateDCW failed for {adapter_id}"));
            }
        } else {
            crate::debug_recorder::log(
                "icc",
                "该 ICC 无 VCGT：同步应用无 ICC 基底的当前滑块曲线，保留系统校准管理开关".to_string(),
            );
            apply_profile_without_vcgt(&target, crate::nvidia::apply_gamma_ramp_locked)?;
        }

        crate::color_backend::note_profile(&target, profile_path);
        Ok(())
    }
}

// No calibration data means a linear ICC base, not an instruction to toggle the
// system-wide calibration loader. Apply synchronously like a slider write and
// retain the existing slider settings; failures restore the previous logical base.
fn apply_profile_without_vcgt(
    device_id: &str,
    write: impl FnOnce(&str) -> Result<(), String>,
) -> Result<(), String> {
    let previous = crate::nvidia::icc_base_for_display(device_id);
    crate::nvidia::set_icc_base_ramp_for_display(device_id, None);
    if let Err(error) = write(device_id) {
        crate::nvidia::set_icc_base_ramp_for_display(device_id, previous);
        return Err(error);
    }
    Ok(())
}

#[cfg(test)]
mod profile_association_tests {
    use super::*;
    use std::cell::Cell;

    #[test]
    fn missing_wcs_record_uses_current_output_and_never_reregisters_same_profile() {
        let reads = Cell::new(0);
        for _ in 0..2 {
            let changed = ensure_profile_association(
                "sRGB Color Space Profile.icm",
                || {
                    profile_association_with_fallback(
                        true,
                        || Err("win32=2".into()),
                        || {
                            reads.set(reads.get() + 1);
                            Ok(
                                r"C:\Windows\System32\spool\drivers\color\sRGB Color Space Profile.icm"
                                    .into(),
                            )
                        },
                    )
                },
                |_| panic!("implicit effective sRGB must not be registered again"),
            )
            .unwrap();
            assert!(!changed);
        }
        assert_eq!(
            reads.get(),
            2,
            "each application reads the current output afresh"
        );
    }

    #[test]
    fn fallback_detects_a_different_profile_and_preserves_user_scope() {
        for per_user in [true, false] {
            let changed = ensure_profile_association(
                "new.icc",
                || {
                    profile_association_with_fallback(
                        per_user,
                        || Err("no WCS default".into()),
                        || Ok("old.icc".into()),
                    )
                },
                |enable| {
                    assert_eq!(enable, !per_user);
                    Ok(())
                },
            )
            .unwrap();
            assert!(changed);
        }
    }

    #[test]
    fn valid_wcs_default_does_not_consult_or_replace_the_selected_scope() {
        let profile = profile_association_with_fallback(
            true,
            || Ok("user.icc".into()),
            || panic!("WCS selected scope is authoritative"),
        )
        .unwrap();
        assert!(profile.per_user);
        assert_eq!(profile.name, "user.icc");
    }

    #[test]
    fn failed_or_empty_fallback_never_invents_a_default_profile() {
        let error = profile_association_with_fallback(
            false,
            || Err("WCS failed".into()),
            || Err("GDI failed".into()),
        )
        .err()
        .unwrap();
        assert!(error.contains("WCS failed") && error.contains("GDI failed"));
        assert!(profile_association_with_fallback(
            false,
            || Err("no WCS default".into()),
            || Ok(String::new())
        )
        .is_err());
    }

    #[test]
    #[ignore = "requires an active primary monitor; only reads ICC association and DC state"]
    fn live_primary_icc_query_probe() {
        let monitor = enumerate_display_monitors()
            .into_iter()
            .find(|m| m.is_primary)
            .expect("active primary monitor");
        let actual = read_output_icc_profile(&monitor.device_id).expect("read current output ICC");
        let association = query_profile_association(&monitor.pnp_id, &monitor.device_id)
            .expect("read effective association");
        println!(
            "device={} GDI ICC={} effective ICC={} per_user={}",
            monitor.device_id, actual, association.name, association.per_user
        );
        assert!(!association.name.is_empty());
        let changed = ensure_profile_association(
            &association.name,
            || query_profile_association(&monitor.pnp_id, &monitor.device_id),
            |_| panic!("read-only probe must never change association"),
        )
        .unwrap();
        assert!(!changed);
    }

    #[test]
    fn same_effective_profile_preserves_both_system_and_user_associations() {
        for per_user in [false, true] {
            let changed = ensure_profile_association(
                "sRGB Color Space Profile.icm",
                || {
                    Ok(ProfileAssociation {
                        per_user,
                        name:
                            r"C:\Windows\System32\spool\drivers\color\SRGB COLOR SPACE PROFILE.ICM"
                                .into(),
                    })
                },
                |_| panic!("same effective association must not call any WCS setters"),
            )
            .unwrap();
            assert!(!changed);
        }
    }

    #[test]
    fn different_profile_changes_association_and_only_enables_user_scope_if_needed() {
        for per_user in [false, true] {
            let changed = ensure_profile_association(
                "new.icc",
                || {
                    Ok(ProfileAssociation {
                        per_user,
                        name: "old.icc".into(),
                    })
                },
                |enable| {
                    assert_eq!(enable, !per_user);
                    Ok(())
                },
            )
            .unwrap();
            assert!(changed);
        }
    }

    #[test]
    fn external_profile_change_is_observed_on_the_next_apply() {
        let external = Cell::new(false);
        let queries = Cell::new(0);
        for expected_change in [false, true] {
            let changed = ensure_profile_association(
                "desired.icc",
                || {
                    queries.set(queries.get() + 1);
                    Ok(ProfileAssociation {
                        per_user: true,
                        name: if external.get() {
                            "external.icc"
                        } else {
                            "desired.icc"
                        }
                        .into(),
                    })
                },
                |_| Ok(()),
            )
            .unwrap();
            assert_eq!(changed, expected_change);
            external.set(true);
        }
        assert_eq!(queries.get(), 2);
    }

    #[test]
    fn unavailable_query_still_applies_and_preserves_setter_errors() {
        let result = ensure_profile_association(
            "desired.icc",
            || Err("query unsupported".into()),
            |enable| {
                assert!(enable);
                Err("association failed".into())
            },
        );
        assert_eq!(result, Err("association failed".into()));
    }

    #[test]
    fn acm_standard_mode_profile_updates_instead_of_skipping_on_gdi_srgb() {
        let mut queried = Vec::new();
        let mut updated = false;
        let changed = ensure_profile_association(
            "sRGB Color Space Profile.icm",
            || {
                profile_association_with_fallback(
                    true,
                    || {
                        try_display_profile_subtypes(|subtype| {
                            queried.push(subtype);
                            match subtype {
                                DisplayProfileSubtype::StandardDisplayColorMode => {
                                    Ok("原色降曝.icc".into())
                                }
                                DisplayProfileSubtype::None => {
                                    Err("ERROR_FILE_NOT_FOUND".into())
                                }
                            }
                        })
                    },
                    || panic!("GDI virtualized sRGB must not mask an ACM WCS default"),
                )
            },
            |enable_per_user| {
                assert!(!enable_per_user);
                updated = true;
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(queried, vec![DisplayProfileSubtype::StandardDisplayColorMode]);
        assert!(changed);
        assert!(updated);
    }

    #[test]
    fn subtype_helper_falls_back_to_cpst_none_and_reports_both_errors() {
        let mut attempted = Vec::new();
        let fallback = try_display_profile_subtypes(|subtype| {
            attempted.push(subtype);
            match subtype {
                DisplayProfileSubtype::StandardDisplayColorMode => Err("win32=87".into()),
                DisplayProfileSubtype::None => Ok("legacy.icc".to_string()),
            }
        })
        .unwrap();
        assert_eq!(fallback, "legacy.icc");
        assert_eq!(
            attempted,
            vec![
                DisplayProfileSubtype::StandardDisplayColorMode,
                DisplayProfileSubtype::None,
            ]
        );

        let err = try_display_profile_subtypes::<()>(|subtype| Err(format!("fail-{subtype:?}")))
            .unwrap_err();
        assert!(err.contains("CPST_STANDARD_DISPLAY_COLOR_MODE"));
        assert!(err.contains("CPST_NONE"));
    }
}

#[cfg(test)]
mod no_vcgt_apply_tests {
    use super::*;
    use crate::nvidia;

    #[test]
    fn removes_previous_icc_curve_and_writes_existing_slider_settings_once() {
        let device = "no-vcgt-apply-test";
        let settings = nvidia::NvidiaSettings {
            brightness: 5, contrast: 36, gamma: 1.6,
            digital_vibrance: 65, rgb_r: 0, rgb_g: 0, rgb_b: 0,
        };
        nvidia::replace_settings(device, settings.clone());
        nvidia::set_icc_base_ramp_for_display(device, Some([[0; 256]; 3]));
        let expected = nvidia::compose_gamma_ramp(&settings, None);
        let mut writes = 0;
        apply_profile_without_vcgt(device, |target| {
            writes += 1;
            assert_eq!(target, device);
            assert_eq!(nvidia::build_gamma_ramp(target), expected);
            assert_eq!(nvidia::get_or_default_settings(target).digital_vibrance, 65);
            Ok(())
        }).unwrap();
        assert_eq!(writes, 1);
        assert!(nvidia::icc_base_for_display(device).is_none());
    }

    #[test]
    fn failed_write_restores_the_previous_icc_base() {
        let device = "no-vcgt-failed-apply-test";
        let previous = [[12345; 256]; 3];
        nvidia::set_icc_base_ramp_for_display(device, Some(previous));
        let result = apply_profile_without_vcgt(device, |_| Err("driver rejected write".into()));
        assert_eq!(result.unwrap_err(), "driver rejected write");
        assert_eq!(nvidia::icc_base_for_display(device), Some(previous));
    }
}

#[tauri::command]
pub async fn set_icc_profile(profile_path: String, device_id: Option<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        // 手动 ICC 应用属于外部写入：持颜色写门闩并递增代号
        let _latch = crate::nvidia::begin_external_write();
        apply_icc_profile(&profile_path, device_id)
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))?
}

#[tauri::command]
pub fn get_current_icc_profile() -> Result<String, String> {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let desktop_key = hkcu
        .open_subkey_with_flags("Control Panel\\Desktop", KEY_READ)
        .map_err(|e| format!("Failed to open Desktop key: {}", e))?;

    let icm_profile: String = desktop_key
        .get_value("ICMProfile")
        .unwrap_or_else(|_| "sRGB IEC61966-2.1".to_string());

    Ok(icm_profile)
}

/// 同步恢复系统默认 sRGB 配置（清除 vcgt ramp），并将 DVC 复位为 50。
/// 供托盘/快捷键等同步上下文直接调用（避免在回调里 block_on 跑 async）。
/// **调用方必须已持颜色写门闩**（apply_default_config_from / 命令包装层负责）。
pub(crate) fn restore_default_icc(device_id: Option<String>) -> Result<(), String> {
    let target = crate::nvidia::resolve_display_id(device_id.clone());
    if crate::color_backend::active_backend(&target) == crate::color_backend::Backend::Nvidia {
        let previous_settings = crate::nvidia::get_or_default_settings(&target);
        let previous_base = crate::nvidia::icc_base_for_display(&target);
        let previous_profile = crate::color_backend::profile_for_display(&target);
        crate::nvidia::replace_settings(&target, crate::nvidia::NvidiaSettings::default());
        crate::nvidia::set_icc_base_ramp_for_display(&target, None);
        if let Err(error) = crate::nvidia::apply_gamma_ramp_locked(&target) {
            crate::nvidia::replace_settings(&target, previous_settings);
            crate::nvidia::set_icc_base_ramp_for_display(&target, previous_base);
            if let Some(path) = previous_profile { crate::color_backend::note_profile(&target, &path); }
            return Err(error);
        }
        crate::color_backend::clear_profile(&target);
        if let Err(error) = crate::nvidia::dvc_set_locked(&target, 50) {
            crate::color_backend::note_warning(&target, format!("默认曲线已写入，数字振动恢复失败：{error}"));
        }
        return Ok(());
    }
    restore_default_icc_standard(device_id)
}

pub(crate) fn find_system_default_profile() -> Result<PathBuf, String> {
    let color_dir = color_dir();

    let default_profile = [
        "sRGB Color Space Profile.icm",
        "sRGB IEC61966-2.1.icc",
    ]
    .iter()
    .map(|name| color_dir.join(name))
    .find(|p| p.exists())
    .ok_or("Default sRGB profile not found".to_string())?;

    Ok(default_profile)
}

pub(crate) fn restore_default_icc_standard(device_id: Option<String>) -> Result<(), String> {
    let profile_path = find_system_default_profile()?.to_string_lossy().to_string();
    eprintln!("ICC: Restoring default = {}", profile_path);

    apply_icc_profile_standard(&profile_path, device_id.clone())?;

    // 恢复数字振动为 NVIDIA 面板默认 50%。仅 NVIDIA 支持，
    // 失败不影响 ICC 本身已经恢复成功这个事实。
    // 门闩已由调用方持有，走已持闩 helper，不得再经公开命令入口取闩。
    let did = crate::nvidia::resolve_display_id(device_id);
    if let Err(e) = crate::nvidia::dvc_set_locked(&did, 50) {
        eprintln!("[ICC] restore default: digital vibrance reset skipped: {}", e);
    }
    Ok(())
}

#[tauri::command]
pub async fn restore_default_icc_profile(device_id: Option<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        // 手动恢复默认属于外部写入：持颜色写门闩并递增代号
        let _latch = crate::nvidia::begin_external_write();
        restore_default_icc(device_id)
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))?
}

/// 用资源管理器打开系统 ICC 目录
#[tauri::command]
pub fn open_icc_directory() -> Result<(), String> {
    std::process::Command::new("explorer")
        .arg(color_dir())
        .spawn()
        .map_err(|e| format!("Failed to open directory: {}", e))?;
    Ok(())
}

/// 导入 ICC 文件到系统目录（支持拖拽/文件选择传入路径）
/// 返回导入后的文件名
#[tauri::command]
pub fn import_icc_profile(src_path: String) -> Result<String, String> {
    let _files = lock_icc_files()?;
    let src = PathBuf::from(&src_path);
    let ext = src.extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
    if ext != "icc" && ext != "icm" {
        return Err("Only .icc or .icm files are supported".to_string());
    }

    let file_name = src
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or("Invalid file name")?
        .to_string();

    let color_dir = color_dir();
    let dest = color_dir.join(&file_name);

    fs::copy(&src, &dest).map_err(|e| format!("Failed to copy ICC profile: {}", e))?;

    eprintln!("ICC: Imported '{}' -> '{}'", src_path, dest.display());
    crate::cloud_sync::notify_local_change();
    Ok(file_name)
}

/// 校验 ICC 字节：大小区间、`acsp` 魔数、头部声明长度与文件长度一致。
/// 市场下载、分享下载、本地读取共用这一份判断，避免各处宽严不一。
fn validate_icc_bytes(bytes: &[u8]) -> Result<(), String> {
    if bytes.len() < 128 || bytes.len() > MAX_ICC_BYTES {
        return Err("配置文件大小异常".to_string());
    }
    if bytes.get(36..40) != Some(b"acsp".as_slice()) {
        return Err("不是有效的 ICC 配置文件".to_string());
    }
    let declared = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize;
    if declared != bytes.len() {
        return Err("ICC 头部长度与文件不一致".to_string());
    }
    Ok(())
}

/// 把 ICC 字节写入系统 ICC 目录，返回最终文件名。
///
/// 同名且内容一致 → 直接复用（不重复写盘）；同名但内容不同 → 自动加序号。
/// `tag` 只用于日志定位来源（market / share）。
fn install_icc_bytes(bytes: &[u8], stem: &str, tag: &str) -> Result<String, String> {
    let _files = lock_icc_files()?;
    let color_dir = color_dir();
    let mut file_name = format!("{}.icc", stem);
    let mut suffix = 2;

    loop {
        let dest = color_dir.join(&file_name);
        if !dest.exists() {
            fs::write(&dest, bytes).map_err(|e| format!("写入 ICC 失败: {}", e))?;
            eprintln!(
                "ICC: Imported {} profile -> '{}'",
                tag,
                dest.display()
            );
            crate::cloud_sync::notify_local_change();
            return Ok(file_name);
        }
        if let Ok(existing) = fs::read(&dest) {
            if existing.as_slice() == bytes {
                return Ok(file_name);
            }
        }
        if suffix > 50 {
            return Err("同名配置文件过多，请先整理 ICC 目录".to_string());
        }
        file_name = format!("{}-{}.icc", stem, suffix);
        suffix += 1;
    }
}

/// 校验方案广场方案 ID（1..=64 位 ASCII 字母/数字/`-`/`_`），防止路径穿越或任意 URL 拼接。
fn validate_plan_id(plan_id: &str) -> Result<(), String> {
    if plan_id.is_empty()
        || plan_id.len() > 64
        || !plan_id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
    {
        return Err("无效的方案标识".to_string());
    }
    Ok(())
}

/// 剥离末尾大小写不敏感的 `.icc`/`.icm` 扩展名（UTF-8 安全）。
fn strip_icc_extension(name: &str) -> &str {
    let trimmed = name.trim();
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 4 {
        let tail = &bytes[bytes.len() - 4..];
        if tail.eq_ignore_ascii_case(b".icc") || tail.eq_ignore_ascii_case(b".icm") {
            return &trimmed[..trimmed.len() - 4];
        }
    }
    trimmed
}

async fn download_plan_icc_bytes_from_base(base: &str, plan_id: &str) -> Result<Vec<u8>, String> {
    validate_plan_id(plan_id)?;

    let url = format!("{base}/api/market/plans/{plan_id}/icc");
    let client = crate::server_env::http_client_builder()
        .connect_timeout(std::time::Duration::from_secs(10))
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|e| format!("下载客户端初始化失败: {}", e))?;

    let mut resp = client
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("下载失败: {}", e))?;
    if !resp.status().is_success() {
        return match resp.status() {
            reqwest::StatusCode::SERVICE_UNAVAILABLE => {
                Err("feature_disabled:方案广场暂未开放".to_string())
            }
            reqwest::StatusCode::NOT_FOUND => Err("not_found:未找到该方案对应的 ICC 文件".to_string()),
            status => Err(format!("下载失败: HTTP {}", status)),
        };
    }
    if let Some(len) = resp.content_length() {
        if len > MAX_ICC_BYTES as u64 {
            return Err("配置文件超过 2 MB".to_string());
        }
    }

    let mut bytes = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("读取配置失败: {}", e))?
    {
        if bytes.len().saturating_add(chunk.len()) > MAX_ICC_BYTES {
            return Err("配置文件超过 2 MB".to_string());
        }
        bytes.extend_from_slice(&chunk);
    }
    if bytes.len() > MAX_ICC_BYTES {
        return Err("配置文件超过 2 MB".to_string());
    }
    validate_icc_bytes(&bytes)?;
    Ok(bytes)
}

async fn download_plan_icc_bytes(plan_id: &str) -> Result<Vec<u8>, String> {
    validate_plan_id(plan_id)?;
    if !crate::features::plan_market_enabled() {
        return Err("feature_disabled:方案广场暂未开放".to_string());
    }
    let hosts = crate::server_env::ordered_market_api_hosts();
    let mut last_err = String::from("下载失败");
    for (idx, host) in hosts.iter().enumerate() {
        match download_plan_icc_bytes_from_base(host, plan_id).await {
            Ok(bytes) => {
                crate::server_env::remember_preferred_market_host(host);
                return Ok(bytes);
            }
            Err(err) => {
                let retryable = err.starts_with("下载失败:")
                    && !err.contains("HTTP 4")
                    && !err.starts_with("feature_disabled:")
                    && !err.starts_with("not_found:");
                if idx + 1 < hosts.len() && retryable {
                    eprintln!("[icc] plan ICC host {host} failed ({err}), trying backup");
                    last_err = err;
                    continue;
                }
                return Err(err);
            }
        }
    }
    Err(last_err)
}

/// 从方案广场下载并安装方案关联的 ICC 配置文件到系统色彩目录。
///
/// 只接受合法 `plan_id`（不接受任意 URL），下载后校验大小与 `acsp` 魔数，
/// 复用 `install_icc_bytes` 完成文件锁保护、同内容去重、同名加序号并触发云同步通知。
#[tauri::command]
pub async fn import_market_plan_icc(
    plan_id: String,
    file_name: String,
) -> Result<String, String> {
    let bytes = download_plan_icc_bytes(&plan_id).await?;
    let stem = sanitize_icc_file_stem(strip_icc_extension(&file_name), &plan_id);
    install_icc_bytes(&bytes, &stem, "plan-market")
}

/// 从方案广场按 `plan_id` 下载并校验 ICC 字节，返回标准 Base64 供详情页模拟预览渲染（不落盘）。
#[tauri::command]
pub async fn fetch_market_plan_icc_base64(plan_id: String) -> Result<String, String> {
    let bytes = download_plan_icc_bytes(&plan_id).await?;
    Ok(base64::engine::general_purpose::STANDARD.encode(&bytes))
}

/// 读取系统 ICC 目录里的一份配置，供分享流程计算 sha256 并上传。
///
/// 只接受纯文件名：分享 payload 来自本地方案，但仍是外部输入，拒绝任何
/// 路径分隔符以免变成任意文件读取器。返回 base64（前端已有 sha256 与上传
/// 实现，无需在 Rust 侧再引一个哈希依赖）。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IccFileContent {
    pub name: String,
    pub size_bytes: usize,
    pub base64: String,
}

#[tauri::command]
pub fn read_icc_file(name: String) -> Result<IccFileContent, String> {
    if name.is_empty()
        || name.len() > 255
        || name.contains('/')
        || name.contains('\\')
        || name == "."
        || name == ".."
    {
        return Err("无效的 ICC 文件名".to_string());
    }

    let path = color_dir().join(&name);
    if !path.exists() {
        return Err(format!("ICC 文件不存在: {}", name));
    }
    let meta = fs::metadata(&path).map_err(|e| format!("读取 ICC 信息失败: {}", e))?;
    if meta.len() as usize > MAX_ICC_BYTES {
        return Err("配置文件超过 2 MB".to_string());
    }
    let bytes = fs::read(&path).map_err(|e| format!("读取 ICC 失败: {}", e))?;
    // 分享前就校验一次：坏文件不该被上传到库里
    validate_icc_bytes(&bytes)?;

    Ok(IccFileContent {
        name,
        size_bytes: bytes.len(),
        base64: base64::engine::general_purpose::STANDARD.encode(&bytes),
    })
}

/// 按分享 slug 下载并安装 ICC。
///
/// 与服务端的分享接口对齐：只接受 slug（不含路径），下载地址由后端拼接。
/// 服务端会 302 到 R2 公网地址，reqwest 默认跟随重定向。
#[tauri::command]
pub async fn import_shared_icc(
    slug: String,
    file_name: String,
    title: String,
) -> Result<String, String> {
    let hosts = crate::server_env::ordered_market_api_hosts();

    if slug.is_empty()
        || slug.len() > 64
        || !slug
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("无效的分享标识".to_string());
    }

    let client = crate::server_env::http_client_builder()
        .connect_timeout(std::time::Duration::from_secs(10))
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|e| format!("下载客户端初始化失败: {}", e))?;

    let mut resp_opt: Option<reqwest::Response> = None;
    let mut last_err = String::from("下载失败");
    for (idx, host) in hosts.iter().enumerate() {
        let url = format!("{host}/api/market/shares/{slug}/icc");
        let has_next = idx + 1 < hosts.len();
        match client.get(&url).send().await {
            Ok(resp) => {
                let code = resp.status().as_u16();
                if has_next && matches!(code, 520 | 521 | 522 | 523 | 524 | 525 | 526 | 530) {
                    eprintln!("[icc] share ICC host {host} returned HTTP {code}, trying backup");
                    last_err = format!("下载失败: HTTP {}", resp.status());
                    continue;
                }
                crate::server_env::remember_preferred_market_host(host);
                resp_opt = Some(resp);
                break;
            }
            Err(e) => {
                last_err = format!("下载失败: {}", e);
                if has_next {
                    eprintln!("[icc] share ICC host {host} failed ({e}), trying backup");
                    continue;
                }
                return Err(last_err);
            }
        }
    }
    let resp = resp_opt.ok_or(last_err)?;
    if !resp.status().is_success() {
        return Err(format!("下载失败: HTTP {}", resp.status()));
    }
    if let Some(len) = resp.content_length() {
        if len as usize > MAX_ICC_BYTES {
            return Err("配置文件超过 2 MB".to_string());
        }
    }

    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("读取配置失败: {}", e))?;
    validate_icc_bytes(&bytes)?;

    // 文件名优先用分享里记录的 ICC 原名（去掉 .icc/.icm 后缀），
    // 缺失或清洗后为空才退回标题。
    let stem_source = if file_name.trim().is_empty() {
        title
    } else {
        let lower = file_name.to_ascii_lowercase();
        let stripped = lower
            .strip_suffix(".icc")
            .or_else(|| lower.strip_suffix(".icm"))
            .map(|_| &file_name[..file_name.len() - 4])
            .unwrap_or(&file_name);
        stripped.to_string()
    };
    let stem = sanitize_icc_file_stem(&stem_source, &slug);
    install_icc_bytes(&bytes, &stem, "share")
}

/// 把市场标题转成安全的 Windows 文件名（不含扩展名）。
fn sanitize_icc_file_stem(title: &str, id: &str) -> String {
    let mut out = String::new();
    let mut count = 0;
    for ch in title.chars() {
        if count >= 80 {
            break;
        }
        if ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
            continue;
        }
        out.push(ch);
        count += 1;
    }
    let trimmed = out.trim().trim_matches('.').trim();
    if trimmed.is_empty() {
        format!("market-{}", &id[..id.len().min(8)])
    } else {
        trimmed.to_string()
    }
}

fn validate_deletable_icc_name(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains("..")
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains(':')
        || trimmed.chars().any(|c| c.is_control())
    {
        return Err("ICC 文件名无效".to_string());
    }
    let path = std::path::Path::new(trimmed);
    let mut components = path.components();
    match (components.next(), components.next()) {
        (Some(std::path::Component::Normal(_)), None) => {}
        _ => return Err("ICC 文件名无效".to_string()),
    }
    if !is_icc_ext(path) {
        return Err("仅支持删除 .icc 或 .icm 配置文件".to_string());
    }
    if is_protected_system_icc(trimmed) {
        return Err("系统默认色彩配置文件不允许删除".to_string());
    }
    Ok(trimmed.to_string())
}

fn preset_matches_icc(icc_value: Option<&str>, target_name: &str) -> bool {
    let Some(raw) = icc_value else {
        return false;
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return false;
    }
    let file_name = std::path::Path::new(trimmed)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(trimmed);
    file_name.eq_ignore_ascii_case(target_name)
}

fn delete_icc_in_dir(
    dir: &std::path::Path,
    profile_name: &str,
    store: &mut crate::config::AppStore,
) -> Result<DeleteIccResult, String> {
    let clean_name = validate_deletable_icc_name(profile_name)?;
    let target = dir.join(&clean_name);
    let meta = fs::symlink_metadata(&target).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            format!("找不到 ICC 文件「{}」", clean_name)
        } else {
            format!("无法读取 ICC 文件信息：{}", e)
        }
    })?;
    if !meta.file_type().is_file() {
        return Err("不支持删除目录或符号链接".to_string());
    }
    fs::remove_file(&target).map_err(|e| {
        if e.kind() == std::io::ErrorKind::PermissionDenied {
            format!("删除失败，文件「{}」可能正被系统或其他程序占用", clean_name)
        } else {
            format!("删除 ICC 文件失败：{}", e)
        }
    })?;

    let mut detached_presets = Vec::new();
    for preset in &mut store.presets {
        if preset_matches_icc(preset.icc_profile.as_deref(), &clean_name) {
            preset.icc_profile = None;
            if preset.name == "__default__" {
                detached_presets.push("默认配置".to_string());
            } else {
                detached_presets.push(preset.name.clone());
            }
        }
    }

    Ok(DeleteIccResult {
        deleted_name: clean_name,
        detached_presets,
    })
}

/// 删除系统 ICC 目录中的指定配置文件，并自动解除引用该 ICC 的本地方案关联。
/// 禁止删除 Windows 系统关键默认配置，且调用前遵循 store -> icc 锁序避免与云恢复死锁。
#[tauri::command]
pub fn delete_icc_profile(profile_name: String) -> Result<DeleteIccResult, String> {
    let _store_guard = crate::config::lock_store()?;
    let _files_guard = lock_icc_files()?;
    let mut store = crate::config::read_store()?;
    let result = delete_icc_in_dir(&color_dir(), &profile_name, &mut store)?;
    if !result.detached_presets.is_empty() {
        crate::config::write_store(&store)?;
    }
    eprintln!(
        "ICC: Deleted '{}' (detached {} preset(s))",
        result.deleted_name,
        result.detached_presets.len()
    );
    crate::cloud_sync::notify_local_change();
    Ok(result)
}

/// 导出 ICC 文件到指定目录
/// profile_name: ICC 文件名（不含路径），dest_dir: 目标目录路径
#[tauri::command]
pub fn export_icc_profile(profile_name: String, dest_dir: String) -> Result<String, String> {
    let color_dir = color_dir();
    let src = color_dir.join(&profile_name);

    if !src.exists() {
        return Err(format!("Profile '{}' not found", profile_name));
    }

    let dest_path = PathBuf::from(&dest_dir).join(&profile_name);
    fs::copy(&src, &dest_path).map_err(|e| format!("Failed to export ICC profile: {}", e))?;

    eprintln!("ICC: Exported '{}' -> '{}'", profile_name, dest_path.display());
    Ok(dest_path.to_string_lossy().to_string())
}

/// 按名称关键字搜索 ICC 配置文件（大小写不敏感）
#[tauri::command]
pub fn search_icc_profiles(query: String) -> Result<Vec<IccProfile>, String> {
    let all = get_icc_profiles()?;
    let q = query.to_lowercase();
    Ok(all.into_iter().filter(|p| p.name.to_lowercase().contains(&q)).collect())
}

/// 设置预览图片路径（前端传入本地绝对路径，后端验证文件存在后返回）
#[tauri::command]
pub fn set_preview_image(image_path: String) -> Result<String, String> {
    let path = PathBuf::from(&image_path);
    if !path.exists() {
        return Err(format!("File not found: {}", image_path));
    }
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
    if !["jpg", "jpeg", "png", "webp", "bmp", "gif"].contains(&ext.as_str()) {
        return Err("Unsupported image format".to_string());
    }
    Ok(image_path)
}

#[tauri::command]
pub async fn capture_icc_effect_preview(
    app: tauri::AppHandle,
    profile_name: Option<String>,
    settings: PreviewColorSettings,
) -> Result<String, String> {
    let ramp = if let Some(name) = profile_name {
        let path = PathBuf::from(&name);
        if path.file_name().and_then(|value| value.to_str()) != Some(name.as_str())
            || !is_icc_ext(&path)
        {
            return Err("ICC 配置文件名称无效".to_string());
        }
        let profile_path = color_dir().join(path);
        let bytes = fs::read(&profile_path)
            .map_err(|error| format!("读取 ICC 配置文件失败：{error}"))?;
        parse_vcgt(&bytes)
    } else {
        None
    };
    let window = app.get_webview_window("main");

    tauri::async_runtime::spawn_blocking(move || {
        if let Some(window) = &window {
            window.hide().map_err(|e| format!("隐藏主窗口失败：{e}"))?;
            std::thread::sleep(std::time::Duration::from_millis(350));
        }

        let result = capture_primary_display_with_ramp(ramp.as_ref(), settings);

        if let Some(window) = window {
            if let Err(error) = window.show() {
                eprintln!("ICC: 恢复主窗口显示失败：{error}");
            }
            if let Err(error) = window.set_focus() {
                eprintln!("ICC: 恢复主窗口焦点失败：{error}");
            }
        }

        result
    })
    .await
    .map_err(|e| format!("截图任务失败：{e}"))?
}

#[tauri::command]
pub fn save_icc_effect_preview(
    app: tauri::AppHandle,
    png_base64: String,
) -> Result<String, String> {
    use base64::Engine;

    let bytes = base64::engine::general_purpose::STANDARD
        .decode(png_base64)
        .map_err(|_| "效果图编码无效".to_string())?;
    if bytes.len() < 8 || !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err("效果图不是有效的 PNG 文件".to_string());
    }

    let directory = app.path().app_local_data_dir()
        .map_err(|error| format!("获取效果图保存目录失败：{error}"))?
        .join("icc-effect-previews");
    fs::create_dir_all(&directory)
        .map_err(|error| format!("创建效果图目录失败：{error}"))?;
    let timestamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|error| format!("读取系统时间失败：{error}"))?
        .as_millis();
    let path = directory.join(format!("icc-effect-{timestamp}.png"));
    fs::write(&path, bytes).map_err(|error| format!("保存效果图失败：{error}"))?;
    Ok(path.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn open_icc_effect_preview_directory(app: tauri::AppHandle) -> Result<(), String> {
    let directory = app.path().app_local_data_dir()
        .map_err(|error| format!("获取效果图保存目录失败：{error}"))?
        .join("icc-effect-previews");
    fs::create_dir_all(&directory)
        .map_err(|error| format!("创建效果图目录失败：{error}"))?;
    std::process::Command::new("explorer")
        .arg(directory)
        .spawn()
        .map_err(|error| format!("打开效果图目录失败：{error}"))?;
    Ok(())
}

#[derive(Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewColorSettings {
    brightness: i32,
    contrast: i32,
    gamma: f64,
    digital_vibrance: i32,
    rgb_r: i32,
    rgb_g: i32,
    rgb_b: i32,
}

fn capture_primary_display_with_ramp(
    icc_ramp: Option<&[[u16; 256]; 3]>,
    settings: PreviewColorSettings,
) -> Result<String, String> {
    use base64::Engine;
    use std::ffi::c_void;
    use windows::Win32::Graphics::Gdi::{
        BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC,
        GetDIBits, ReleaseDC, SelectObject, BITMAPINFO, BI_RGB, CAPTUREBLT, DIB_RGB_COLORS,
        HGDIOBJ, SRCCOPY,
    };
    use windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSCREEN, SM_CYSCREEN};

    let width = unsafe { GetSystemMetrics(SM_CXSCREEN) };
    let height = unsafe { GetSystemMetrics(SM_CYSCREEN) };
    if width <= 0 || height <= 0 {
        return Err("无法读取主显示器尺寸".to_string());
    }
    let pixel_count = (width as usize)
        .checked_mul(height as usize)
        .filter(|count| *count <= 100_000_000)
        .ok_or_else(|| "主显示器分辨率超出截图限制".to_string())?;

    unsafe {
        let screen_dc = GetDC(None);
        if screen_dc.is_invalid() {
            return Err("无法访问桌面画面".to_string());
        }
        let memory_dc = CreateCompatibleDC(screen_dc);
        if memory_dc.is_invalid() {
            ReleaseDC(None, screen_dc);
            return Err("无法创建截图缓冲区".to_string());
        }
        let bitmap = CreateCompatibleBitmap(screen_dc, width, height);
        if bitmap.is_invalid() {
            let _ = DeleteDC(memory_dc);
            ReleaseDC(None, screen_dc);
            return Err("无法分配截图图像".to_string());
        }

        let previous = SelectObject(memory_dc, HGDIOBJ(bitmap.0));
        let capture_result = (|| {
            BitBlt(
                memory_dc,
                0,
                0,
                width,
                height,
                screen_dc,
                0,
                0,
                SRCCOPY | CAPTUREBLT,
            )
            .map_err(|e| format!("读取桌面画面失败：{e}"))?;

            SelectObject(memory_dc, previous);
            let mut info: BITMAPINFO = std::mem::zeroed();
            info.bmiHeader.biSize = std::mem::size_of_val(&info.bmiHeader) as u32;
            info.bmiHeader.biWidth = width;
            info.bmiHeader.biHeight = -height;
            info.bmiHeader.biPlanes = 1;
            info.bmiHeader.biBitCount = 32;
            info.bmiHeader.biCompression = BI_RGB.0;
            let mut bgra = vec![0u8; pixel_count * 4];
            let lines = GetDIBits(
                screen_dc,
                bitmap,
                0,
                height as u32,
                Some(bgra.as_mut_ptr().cast::<c_void>()),
                &mut info,
                DIB_RGB_COLORS,
            );
            if lines != height {
                return Err("读取截图像素失败".to_string());
            }

            let brightness = (settings.brightness.clamp(-125, 125) as f64 + 125.0) / 250.0;
            let contrast = (settings.contrast.clamp(-82, 82) as f64 + 82.0) / 164.0;
            let gamma = settings.gamma.clamp(0.4, 2.8);
            let contrast = (contrast - 0.5) * 2.0;
            let brightness = (brightness - 0.5) * 2.0;
            let offset = if contrast > 0.0 { contrast * -25.4 } else { contrast * -32.0 };
            let range = 255.0 + offset * 2.0;
            let offset = offset + brightness * (range / 5.0);
            let gains = [settings.rgb_r, settings.rgb_g, settings.rgb_b]
                .map(|gain| 1.0 + (gain.clamp(-100, 100) as f64 / 100.0) * 0.48);
            let saturation = settings.digital_vibrance.clamp(0, 100) as f64 / 50.0;
            let mut rgb = Vec::with_capacity(pixel_count * 3);
            for pixel in bgra.chunks_exact(4) {
                let input = [pixel[2], pixel[1], pixel[0]];
                let mut output = [0.0; 3];
                for (channel, input_value) in input.iter().enumerate() {
                    let linear = ((*input_value as f64 + offset) / range).clamp(0.0, 1.0);
                    let adjusted = if (gamma - 1.0).abs() < 1e-6 {
                        linear
                    } else {
                        linear.powf(1.0 / gamma)
                    };
                    let lut_value = (adjusted * 65535.0).round() as u16;
                    let index = (lut_value as usize * 255 / 65535).min(255);
                    let base = icc_ramp
                        .map(|ramp| ramp[channel][index])
                        .unwrap_or(lut_value);
                    output[channel] = (base as f64 / 257.0 * gains[channel]).clamp(0.0, 255.0);
                }
                let luminance = output[0] * 0.2126 + output[1] * 0.7152 + output[2] * 0.0722;
                for out in output.iter() {
                    rgb.push((luminance + (out - luminance) * saturation)
                        .round()
                        .clamp(0.0, 255.0) as u8);
                }
            }

            let mut png_data = Vec::new();
            {
                let mut encoder = png::Encoder::new(&mut png_data, width as u32, height as u32);
                encoder.set_color(png::ColorType::Rgb);
                encoder.set_depth(png::BitDepth::Eight);
                let mut writer = encoder
                    .write_header()
                    .map_err(|e| format!("创建 PNG 失败：{e}"))?;
                writer
                    .write_image_data(&rgb)
                    .map_err(|e| format!("编码 PNG 失败：{e}"))?;
            }
            Ok(base64::engine::general_purpose::STANDARD.encode(png_data))
        })();

        SelectObject(memory_dc, previous);
        let _ = DeleteObject(HGDIOBJ(bitmap.0));
        let _ = DeleteDC(memory_dc);
        ReleaseDC(None, screen_dc);
        capture_result
    }
}


#[cfg(test)]
mod delete_icc_tests {
    use super::*;
    use crate::config::{AppStore, ColorConfig};

    fn sample_preset(name: &str, icc: Option<&str>) -> ColorConfig {
        ColorConfig {
            name: name.to_string(),
            icon: None,
            brightness: 50,
            contrast: 50,
            gamma: 1.0,
            digital_vibrance: 50,
            rgb_r: 0,
            rgb_g: 0,
            rgb_b: 0,
            resolution: None,
            icc_profile: icc.map(str::to_string),
        }
    }

    #[test]
    fn rejects_protected_system_and_invalid_icc_names() {
        for protected in [
            "sRGB Color Space Profile.icm",
            "srgb color space profile.ICM",
            "sRGB IEC61966-2.1.icc",
            "RSWOP.icm",
        ] {
            assert!(is_protected_system_icc(protected));
            assert!(validate_deletable_icc_name(protected).is_err());
        }
        for invalid in [
            "",
            "   ",
            "../evil.icc",
            "sub/evil.icc",
            r"sub\evil.icc",
            r"C:\evil.icc",
            "notes.txt",
            "bad\0.icc",
        ] {
            assert!(validate_deletable_icc_name(invalid).is_err(), "accepted {invalid:?}");
        }
        assert_eq!(
            validate_deletable_icc_name("  CS2-Pro.icc  ").unwrap(),
            "CS2-Pro.icc"
        );
    }

    #[test]
    fn deletes_user_icc_and_detaches_referencing_presets_case_insensitively() {
        let dir = std::env::temp_dir().join(format!("fm-del-icc-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("FPS-Bright.icc");
        fs::write(&file, b"synthetic-icc-bytes").unwrap();

        let mut store = AppStore::default();
        store.presets.push(sample_preset("CS2", Some("fps-bright.ICC")));
        store.presets.push(sample_preset("日常", Some("other.icc")));
        store.presets.push(sample_preset("__default__", Some(r"C:\Windows\System32\spool\drivers\color\FPS-Bright.icc")));

        let res = delete_icc_in_dir(&dir, "FPS-Bright.icc", &mut store).unwrap();
        assert_eq!(res.deleted_name, "FPS-Bright.icc");
        assert_eq!(res.detached_presets, vec!["CS2".to_string(), "默认配置".to_string()]);
        assert!(!file.exists());
        assert_eq!(store.presets[0].icc_profile, None);
        assert_eq!(store.presets[1].icc_profile.as_deref(), Some("other.icc"));
        assert_eq!(store.presets[2].icc_profile, None);

        // Second delete returns not-found cleanly
        assert!(delete_icc_in_dir(&dir, "FPS-Bright.icc", &mut store).is_err());
        let _ = fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod plan_market_icc_tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    fn minimal_valid_icc() -> Vec<u8> {
        let mut bytes = vec![0u8; 128];
        bytes[0..4].copy_from_slice(&(128u32).to_be_bytes());
        bytes[36..40].copy_from_slice(b"acsp");
        bytes
    }

    #[test]
    fn validate_plan_id_rejects_traversal_and_empty() {
        assert!(validate_plan_id("550e8400-e29b-41d4-a716-446655440000").is_ok());
        assert!(validate_plan_id("plan_ABC-09").is_ok());
        assert!(validate_plan_id(&"a".repeat(64)).is_ok());

        for bad in [
            "",
            "../secret",
            "a/b",
            r"a\b",
            "plan?x=1",
            "plan#frag",
            "bad.id",
            "中文id",
        ] {
            assert!(validate_plan_id(bad).is_err(), "accepted invalid id {bad:?}");
        }
        assert!(validate_plan_id(&"a".repeat(65)).is_err());
    }

    #[test]
    fn strip_icc_extension_handles_ascii_and_utf8_names() {
        assert_eq!(strip_icc_extension("CS2-Pro.icc"), "CS2-Pro");
        assert_eq!(strip_icc_extension("CS2-Pro.ICM"), "CS2-Pro");
        assert_eq!(strip_icc_extension("  中文方案.ICC  "), "中文方案");
        assert_eq!(strip_icc_extension("中文"), "中文");
        assert_eq!(strip_icc_extension(".icc"), "");
        assert_eq!(strip_icc_extension("no-ext"), "no-ext");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn download_plan_icc_bytes_validates_payload_and_maps_errors() {
        let valid_icc = minimal_valid_icc();
        let bad_icc = vec![0u8; 128];
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());

        let valid_clone = valid_icc.clone();
        let server = std::thread::spawn(move || {
            let responses: Vec<(u16, Option<usize>, Vec<u8>)> = vec![
                (200, Some(valid_clone.len()), valid_clone),
                (200, Some(bad_icc.len()), bad_icc),
                (503, Some(0), Vec::new()),
                (200, Some(MAX_ICC_BYTES + 1), Vec::new()),
            ];
            let mut paths = Vec::new();
            for (status, declared_len, body) in responses {
                let (mut stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(std::time::Duration::from_secs(3)))
                    .unwrap();
                let mut buf = [0u8; 2048];
                let n = stream.read(&mut buf).unwrap();
                let head = String::from_utf8_lossy(&buf[..n]);
                paths.push(head.lines().next().unwrap_or("").to_string());
                let len_header = declared_len.unwrap_or(body.len());
                let _ = stream.write_all(
                    format!(
                        "HTTP/1.1 {status} test\r\nContent-Type: application/octet-stream\r\nContent-Length: {len_header}\r\nConnection: close\r\n\r\n"
                    )
                    .as_bytes(),
                );
                if !body.is_empty() {
                    let _ = stream.write_all(&body);
                }
            }
            paths
        });

        let downloaded = download_plan_icc_bytes_from_base(&base, "plan-01")
            .await
            .unwrap();
        assert_eq!(downloaded, valid_icc);

        let bad_err = download_plan_icc_bytes_from_base(&base, "plan-02")
            .await
            .unwrap_err();
        assert!(bad_err.contains("不是有效的 ICC"));

        let disabled_err = download_plan_icc_bytes_from_base(&base, "plan-03")
            .await
            .unwrap_err();
        assert_eq!(disabled_err, "feature_disabled:方案广场暂未开放");

        let oversize_err = download_plan_icc_bytes_from_base(&base, "plan-04")
            .await
            .unwrap_err();
        assert!(oversize_err.contains("2 MB"));

        let paths = server.join().unwrap();
        assert_eq!(paths[0], "GET /api/market/plans/plan-01/icc HTTP/1.1");
        assert_eq!(paths[1], "GET /api/market/plans/plan-02/icc HTTP/1.1");
        assert_eq!(paths[2], "GET /api/market/plans/plan-03/icc HTTP/1.1");
        assert_eq!(paths[3], "GET /api/market/plans/plan-04/icc HTTP/1.1");
    }
}
