//! 接口环境（线上 / 预发）的统一解析。
//!
//! 环境判定用 `cfg!(debug_assertions)`：`tauri dev` 与 debug 构建为开发环境，
//! `tauri build` 正式产物恒为 false——所以 `AppSettings.api_env` 设置只可能
//! 在开发构建里生效，正式版即使配置残留也强制走线上接口。
//!
//! 各请求方（更新检查 / 公告 / 功能开关 / 市场下载）在发起请求时调用
//! `update_api_hosts()` / `market_api_base()`，无缓存，切换即刻生效。

use serde::Serialize;
use std::sync::atomic::{AtomicUsize, Ordering};

pub const ENV_PRODUCTION: &str = "production";
pub const ENV_STAGING: &str = "staging";

/// 线上 API 双域名（更新检查 / 公告 / 功能开关共用，竞速取先成功者）
pub const PROD_API_HOSTS: &[&str] = &[
    "https://filter-manage-api.xyls.us.kg",
    "https://filter-manage-api.6ya.kdns.fr",
];

/// 线上市场/后台主域名（OpenResty 按 /api/market、/api/internal/icc 分流到 market 服务；
/// 第三方 OAuth 浏览器跳转与回调地址固定使用主域名）
pub const PROD_MARKET_API: &str = "https://filter-manage-admin.xyls.us.kg";

/// 线上市场/后台备用域名（与主域名指向同一 OpenResty 与 market 服务，用于连接不可达时容灾）
pub const PROD_MARKET_BACKUP_API: &str = "https://filter-manage-admin.6ya.kdns.fr";

/// 线上市场/账号/云同步双域名（主域名在前，备域名在后）
pub const PROD_MARKET_HOSTS: &[&str] = &[PROD_MARKET_API, PROD_MARKET_BACKUP_API];

/// 预发：openresty 同域分流（/api/ → api-staging，/api/market/ → market-staging）
pub const STAGING_API: &str = "https://filter-manage-admin-staging.xyls.us.kg";

/// 进程内粘性首选线上市场域名索引（仅当主/备切通后更新，避免后续 POST 每次先踩不可达域名）
static PREFERRED_PROD_MARKET_HOST: AtomicUsize = AtomicUsize::new(0);

/// 开发构建 = `tauri dev` / cargo debug；正式发布（tauri build）恒为 false。
pub fn is_dev() -> bool {
    cfg!(debug_assertions)
}

/// 纯函数便于单测：返回 (API 主机列表, 市场主机列表)。
fn resolve(api_env: &str, dev: bool) -> (Vec<&'static str>, Vec<&'static str>) {
    if dev && api_env == ENV_STAGING {
        (vec![STAGING_API], vec![STAGING_API])
    } else {
        (PROD_API_HOSTS.to_vec(), PROD_MARKET_HOSTS.to_vec())
    }
}

fn order_hosts_with_preferred(hosts: Vec<&'static str>, preferred_idx: usize) -> Vec<&'static str> {
    if hosts.len() <= 1 || preferred_idx == 0 || preferred_idx >= hosts.len() {
        return hosts;
    }
    let mut ordered = Vec::with_capacity(hosts.len());
    ordered.push(hosts[preferred_idx]);
    for (idx, host) in hosts.into_iter().enumerate() {
        if idx != preferred_idx {
            ordered.push(host);
        }
    }
    ordered
}

fn stored_api_env() -> String {
    crate::config::read_store()
        .map(|store| store.settings.api_env)
        .unwrap_or_default()
}

/// 请求发起时解析当前 API 主机列表（预发只有单域名，调用方需兼容 len==1）。
pub fn update_api_hosts() -> Vec<&'static str> {
    resolve(&stored_api_env(), is_dev()).0
}

/// 市场主域名（规范地址；OAuth 浏览器跳转入口与预发环境固定使用此地址）。
pub fn market_api_base() -> &'static str {
    resolve(&stored_api_env(), is_dev())
        .1
        .first()
        .copied()
        .unwrap_or(PROD_MARKET_API)
}

/// 当前环境可用市场主机列表（按静态优先级：线上双域名、预发单域名）。
pub fn market_api_hosts() -> Vec<&'static str> {
    resolve(&stored_api_env(), is_dev()).1
}

/// 按当前进程粘性首选顺序返回市场主机列表（最近成功的主机排第一，其余作容灾备选）。
pub fn ordered_market_api_hosts() -> Vec<&'static str> {
    let hosts = market_api_hosts();
    let preferred = PREFERRED_PROD_MARKET_HOST.load(Ordering::Relaxed);
    order_hosts_with_preferred(hosts, preferred)
}

/// 记住本次成功的线上市场主机，供后续请求（含非幂等 POST）优先直连。
pub fn remember_preferred_market_host(host: &str) {
    if let Some(idx) = PROD_MARKET_HOSTS.iter().position(|candidate| *candidate == host) {
        let prev = PREFERRED_PROD_MARKET_HOST.swap(idx, Ordering::Relaxed);
        if prev != idx {
            eprintln!("[server-env] preferred market host switched -> {host}");
        }
    }
}

fn normalize_http_proxy_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("socks") {
        // reqwest 未启用 socks 特性，跳过纯 SOCKS 条目避免 Client::build 失败
        return None;
    }
    if lower.starts_with("http://") || lower.starts_with("https://") {
        return Some(trimmed.to_string());
    }
    if trimmed.contains("://") {
        return None;
    }
    Some(format!("http://{trimmed}"))
}

fn parse_windows_proxy_server(raw: &str) -> (Option<String>, Option<String>) {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return (None, None);
    }
    if trimmed.contains('=') {
        let mut http_proxy = None;
        let mut https_proxy = None;
        for entry in trimmed.split(';') {
            let Some((scheme, value)) = entry.split_once('=') else {
                continue;
            };
            match scheme.trim().to_ascii_lowercase().as_str() {
                "http" => {
                    if http_proxy.is_none() {
                        http_proxy = normalize_http_proxy_url(value);
                    }
                }
                "https" => {
                    if https_proxy.is_none() {
                        https_proxy = normalize_http_proxy_url(value);
                    }
                }
                _ => {}
            }
        }
        return (http_proxy, https_proxy);
    }
    let unified = normalize_http_proxy_url(trimmed);
    (unified.clone(), unified)
}

fn build_no_proxy_string(override_raw: Option<&str>) -> String {
    let mut items = vec![
        "localhost".to_string(),
        "127.0.0.1".to_string(),
        "[::1]".to_string(),
    ];
    if let Some(raw) = override_raw {
        for part in raw.split(|c| c == ';' || c == ',') {
            let entry = part.trim();
            if entry.is_empty() || entry.eq_ignore_ascii_case("<local>") {
                continue;
            }
            if !items.iter().any(|existing| existing.eq_ignore_ascii_case(entry)) {
                items.push(entry.to_string());
            }
        }
    }
    items.join(",")
}

#[cfg(windows)]
fn read_windows_system_proxy() -> (Option<String>, Option<String>, Option<String>) {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let Ok(settings) = hkcu.open_subkey("Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings") else {
        return (None, None, None);
    };
    let enabled: u32 = settings.get_value("ProxyEnable").unwrap_or(0);
    if enabled == 0 {
        return (None, None, None);
    }
    let server: String = settings.get_value("ProxyServer").unwrap_or_default();
    let bypass: Option<String> = settings.get_value("ProxyOverride").ok();
    let (http_proxy, https_proxy) = parse_windows_proxy_server(&server);
    (http_proxy, https_proxy, bypass)
}

#[cfg(not(windows))]
fn read_windows_system_proxy() -> (Option<String>, Option<String>, Option<String>) {
    (None, None, None)
}

fn env_proxy_var(upper: &str, lower: &str) -> Option<String> {
    std::env::var(upper)
        .ok()
        .or_else(|| std::env::var(lower).ok())
        .and_then(|v| normalize_http_proxy_url(&v))
}

/// 统一构建支持系统代理（环境变量优先，其次 Windows 系统代理注册表）的 reqwest ClientBuilder。
/// 始终绕过 `127.0.0.1` / `localhost` / `[::1]`，确保本地回环与单元测试不受代理影响；
/// 若系统代理配置畸形则静默回退直连，不阻断正常请求。
pub fn http_client_builder() -> reqwest::ClientBuilder {
    let mut builder = reqwest::Client::builder();
    let env_http = env_proxy_var("HTTP_PROXY", "http_proxy");
    let env_https = env_proxy_var("HTTPS_PROXY", "https_proxy");
    let env_no_proxy = std::env::var("NO_PROXY")
        .ok()
        .or_else(|| std::env::var("no_proxy").ok());

    let (http_proxy, https_proxy, bypass) = if env_http.is_some() || env_https.is_some() {
        (env_http, env_https, env_no_proxy)
    } else {
        read_windows_system_proxy()
    };

    let no_proxy_str = build_no_proxy_string(bypass.as_deref());
    if let Some(url) = http_proxy {
        if let Ok(proxy) = reqwest::Proxy::http(&url) {
            builder = builder.proxy(proxy.no_proxy(reqwest::NoProxy::from_string(&no_proxy_str)));
        }
    }
    if let Some(url) = https_proxy {
        if let Ok(proxy) = reqwest::Proxy::https(&url) {
            builder = builder.proxy(proxy.no_proxy(reqwest::NoProxy::from_string(&no_proxy_str)));
        }
    }
    builder
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeEnv {
    pub is_dev: bool,
    pub api_env: String,
    pub api_hosts: Vec<String>,
    pub market_api_base: String,
    pub market_api_hosts: Vec<String>,
}

#[tauri::command]
pub fn get_runtime_env() -> RuntimeEnv {
    let dev = is_dev();
    let stored = stored_api_env();
    runtime_env(&stored, dev)
}

fn runtime_env(stored: &str, dev: bool) -> RuntimeEnv {
    let (hosts, market_hosts) = resolve(stored, dev);
    let market_primary = market_hosts.first().copied().unwrap_or(PROD_MARKET_API);
    RuntimeEnv {
        is_dev: dev,
        api_env: if dev && stored == ENV_STAGING {
            ENV_STAGING
        } else {
            ENV_PRODUCTION
        }
        .to_string(),
        api_hosts: hosts.into_iter().map(String::from).collect(),
        market_api_base: market_primary.to_string(),
        market_api_hosts: market_hosts.into_iter().map(String::from).collect(),
    }
}

/// 切换接口环境并持久化到 app.json。仅开发构建可用；正式版直接拒绝。
/// 返回切换后的运行时环境，前端据此刷新 UI。
#[tauri::command]
pub fn set_api_env(app: tauri::AppHandle, env: String) -> Result<RuntimeEnv, String> {
    if !is_dev() {
        return Err("接口环境切换仅在开发构建（tauri dev）中可用".into());
    }
    let env = env.trim().to_string();
    if env != ENV_PRODUCTION && env != ENV_STAGING {
        return Err(format!("未知环境：{env}"));
    }
    let previous = get_runtime_env();
    let transaction = crate::config::lock_store()?;
    let mut store = crate::config::read_store()?;
    // 线上持久化为空串（缺省值），避免正式版残留预发地址
    store.settings.api_env = if env == ENV_PRODUCTION {
        String::new()
    } else {
        env
    };
    crate::config::write_store(&store)?;
    drop(transaction);
    let next = get_runtime_env();
    if previous.api_env != next.api_env {
        crate::auth::environment_changed(&app)?;
    }
    Ok(next)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn release_build_always_uses_production() {
        // dev=false：无论存了什么设置都强制线上
        let (hosts, market) = resolve(ENV_STAGING, false);
        assert_eq!(hosts, PROD_API_HOSTS.to_vec());
        assert_eq!(market, PROD_MARKET_HOSTS.to_vec());
    }

    #[test]
    fn dev_staging_points_to_staging() {
        let (hosts, market) = resolve(ENV_STAGING, true);
        assert_eq!(hosts, vec![STAGING_API]);
        assert_eq!(market, vec![STAGING_API]);
    }

    #[test]
    fn dev_default_is_production() {
        let (hosts, market) = resolve("", true);
        assert_eq!(hosts, PROD_API_HOSTS.to_vec());
        assert_eq!(market, PROD_MARKET_HOSTS.to_vec());
    }

    #[test]
    fn reported_environment_matches_the_resolved_endpoint() {
        for (stored, dev, expected) in [
            (ENV_STAGING, false, ENV_PRODUCTION),
            ("invalid", true, ENV_PRODUCTION),
            (ENV_STAGING, true, ENV_STAGING),
            ("", true, ENV_PRODUCTION),
        ] {
            let runtime = runtime_env(stored, dev);
            assert_eq!(runtime.api_env, expected);
            assert_eq!(
                runtime.market_api_base,
                if expected == ENV_STAGING {
                    STAGING_API
                } else {
                    PROD_MARKET_API
                }
            );
            assert_eq!(
                runtime.market_api_hosts,
                if expected == ENV_STAGING {
                    vec![STAGING_API.to_string()]
                } else {
                    PROD_MARKET_HOSTS
                        .iter()
                        .map(|host| (*host).to_string())
                        .collect::<Vec<_>>()
                }
            );
        }
    }

    #[test]
    fn preferred_market_host_moves_to_front_while_keeping_backup() {
        let ordered = order_hosts_with_preferred(PROD_MARKET_HOSTS.to_vec(), 1);
        assert_eq!(ordered, vec![PROD_MARKET_BACKUP_API, PROD_MARKET_API]);
        assert_eq!(
            order_hosts_with_preferred(vec![STAGING_API], 1),
            vec![STAGING_API]
        );
    }

    #[test]
    fn parses_windows_system_proxy_formats_and_skips_socks() {
        assert_eq!(
            parse_windows_proxy_server("127.0.0.1:10808"),
            (
                Some("http://127.0.0.1:10808".into()),
                Some("http://127.0.0.1:10808".into()),
            )
        );
        assert_eq!(
            parse_windows_proxy_server("http=127.0.0.1:8080;https=127.0.0.1:8443;socks=127.0.0.1:1080"),
            (
                Some("http://127.0.0.1:8080".into()),
                Some("http://127.0.0.1:8443".into()),
            )
        );
        assert_eq!(parse_windows_proxy_server("socks5://127.0.0.1:1080"), (None, None));
        assert_eq!(
            build_no_proxy_string(Some("localhost;*.local;<local>;10.*")),
            "localhost,127.0.0.1,[::1],*.local,10.*"
        );
    }
}
