use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::config::get_config_dir;
use crate::server_env;

/// 远程功能开关（feature flags）。
///
/// 后台在 feature_flags 表里维护开关，客户端拉 GET /api/feature-flags
/// 决定显示哪些入口（分享按钮、ICC 市场等）。
///
/// 加载与降级语义（fail-closed，服务不可达时受控入口一律隐藏）：
/// 1. 先读本地缓存 feature-flags.json 立即渲染（不发起网络，首屏快）；
/// 2. 再请求接口：成功 → 覆盖缓存并按最新配置重渲染；
/// 3. 请求失败 → 前端清空 flags：受控入口全部隐藏。单服务端部署，
///    开关接口挂了其他接口大概率也挂了，藏起不可用的入口是对的，
///    即使缓存里是 true 也隐藏。
///
/// 缓存按接口环境隔离（记录 env 字段）：预发/线上的开关互不串用。

#[derive(Serialize, Deserialize, Clone)]
pub struct FeatureFlagsPayload {
    #[serde(default)]
    pub version: i64,
    /// key → enabled。前端判断规则为「仅显式 true 才展示」（缺省/未知 key = 隐藏）。
    #[serde(default)]
    pub flags: HashMap<String, bool>,
    /// 写缓存时记录来源环境；读取时不匹配视为无缓存（预发/线上互不覆盖）。
    #[serde(default)]
    pub env: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FeatureFlagsResult {
    pub version: i64,
    pub flags: HashMap<String, bool>,
    /// remote | cache | none | unavailable，便于调试日志定位数据来源
    pub source: String,
}

const CACHE_FILE: &str = "feature-flags.json";

const NVIDIA_BACKEND_FLAG: &str = "nvidia_color_backend";
const CLIENT_LOGIN_FLAG: &str = "client_login";
const CLOUD_SYNC_FLAG: &str = "cloud_sync";
const PLAN_MARKET_FLAG: &str = "plan_market";
const PLAN_MARKET_PUBLISH_FLAG: &str = "plan_market_publish";

#[derive(Default)]
struct NvidiaBackendGate {
    env: String,
    generation: u64,
    enabled: bool,
}

impl NvidiaBackendGate {
    fn commit(
        &mut self,
        requested_env: &str,
        current_env: &str,
        generation: u64,
        enabled: bool,
    ) -> bool {
        if self.generation != generation || requested_env != current_env {
            return false;
        }
        self.env = requested_env.into();
        self.enabled = enabled;
        true
    }
}

#[derive(Default)]
struct ClientFeatureGate {
    env: String,
    generation: u64,
    client_login_enabled: Option<bool>,
    cloud_sync_enabled: Option<bool>,
}

#[derive(Debug, PartialEq, Eq)]
struct ClientFeatureTransition {
    committed: bool,
    cloud_sync_enabled: bool,
    cloud_sync_opened: bool,
}

impl ClientFeatureGate {
    fn is_login_pending(&self, current_env: &str) -> bool {
        self.env != current_env || self.client_login_enabled.is_none()
    }

    fn resolve_login(&self, current_env: &str, default_when_absent: bool) -> bool {
        if self.env == current_env {
            if let Some(enabled) = self.client_login_enabled {
                return enabled;
            }
        }
        default_when_absent
    }

    fn resolve_cloud_sync(&self, current_env: &str, default_when_absent: bool) -> bool {
        if !self.resolve_login(current_env, default_when_absent) {
            return false;
        }
        if self.env == current_env {
            if let Some(enabled) = self.cloud_sync_enabled {
                return enabled;
            }
        }
        default_when_absent
    }

    fn commit(
        &mut self,
        requested_env: &str,
        current_env: &str,
        generation: u64,
        client_login_enabled: Option<bool>,
        cloud_sync_enabled: Option<bool>,
        default_when_absent: bool,
    ) -> ClientFeatureTransition {
        if self.generation != generation || requested_env != current_env {
            return ClientFeatureTransition {
                committed: false,
                cloud_sync_enabled: self.resolve_cloud_sync(current_env, default_when_absent),
                cloud_sync_opened: false,
            };
        }
        let was_sync_enabled = self.resolve_cloud_sync(current_env, default_when_absent);
        // cloud_sync is a child of client_login: disabling client_login disables cloud_sync too.
        let effective_sync = if client_login_enabled == Some(false) {
            Some(false)
        } else {
            cloud_sync_enabled
        };
        self.env = requested_env.into();
        self.client_login_enabled = client_login_enabled;
        self.cloud_sync_enabled = effective_sync;
        let now_sync_enabled = self.resolve_cloud_sync(current_env, default_when_absent);
        ClientFeatureTransition {
            committed: true,
            cloud_sync_enabled: now_sync_enabled,
            cloud_sync_opened: !was_sync_enabled && now_sync_enabled,
        }
    }
}

#[derive(Default)]
struct PlanMarketGate {
    env: String,
    generation: u64,
    market_enabled: bool,
    publish_enabled: bool,
}

impl PlanMarketGate {
    fn is_market_enabled(&self, current_env: &str) -> bool {
        self.market_enabled && self.env == current_env
    }

    fn is_publish_enabled(&self, current_env: &str) -> bool {
        self.market_enabled && self.publish_enabled && self.env == current_env
    }

    fn commit(
        &mut self,
        requested_env: &str,
        current_env: &str,
        generation: u64,
        market_enabled: bool,
        publish_enabled: bool,
    ) -> bool {
        if self.generation != generation || requested_env != current_env {
            return false;
        }
        self.env = requested_env.into();
        self.market_enabled = market_enabled;
        // plan_market_publish is a child of plan_market: disabling parent cascades publish off.
        self.publish_enabled = market_enabled && publish_enabled;
        true
    }
}

// Cached flags may paint the UI, but only a fresh, current-environment remote
// result may authorize the experimental driver path. Late fetches cannot reopen
// a gate closed by a newer result or a server-environment change.
static NVIDIA_GATE: Mutex<NvidiaBackendGate> = Mutex::new(NvidiaBackendGate {
    env: String::new(),
    generation: 0,
    enabled: false,
});

static CLIENT_FEATURE_GATE: Mutex<ClientFeatureGate> = Mutex::new(ClientFeatureGate {
    env: String::new(),
    generation: 0,
    client_login_enabled: None,
    cloud_sync_enabled: None,
});

static PLAN_MARKET_GATE: Mutex<PlanMarketGate> = Mutex::new(PlanMarketGate {
    env: String::new(),
    generation: 0,
    market_enabled: false,
    publish_enabled: false,
});

pub(crate) fn nvidia_color_backend_enabled() -> bool {
    let gate = NVIDIA_GATE.lock().unwrap_or_else(|e| e.into_inner());
    gate.enabled && gate.env == current_env()
}

pub(crate) fn client_login_enabled() -> bool {
    let gate = CLIENT_FEATURE_GATE
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    gate.resolve_login(&current_env(), cfg!(debug_assertions))
}

/// 首次远程开关尚未为当前环境落定时返回 true（避免冷启动时前端按缓存展示了登录按钮，
/// 用户立即点发送验证码却因后端尚未拿到首包开关而被误拒）。
pub(crate) fn client_login_gate_pending() -> bool {
    let gate = CLIENT_FEATURE_GATE
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    gate.is_login_pending(&current_env())
}

pub(crate) fn cloud_sync_enabled() -> bool {
    let gate = CLIENT_FEATURE_GATE
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    gate.resolve_cloud_sync(&current_env(), cfg!(debug_assertions))
}

pub(crate) fn plan_market_enabled() -> bool {
    let gate = PLAN_MARKET_GATE
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    gate.is_market_enabled(&current_env())
}

pub(crate) fn plan_market_publish_enabled() -> bool {
    let gate = PLAN_MARKET_GATE
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    gate.is_publish_enabled(&current_env())
}

fn publish_plan_market_gate(
    env: &str,
    generation: u64,
    market_enabled: bool,
    publish_enabled: bool,
) -> bool {
    let mut gate = PLAN_MARKET_GATE
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    gate.commit(env, &current_env(), generation, market_enabled, publish_enabled)
}

fn publish_client_feature_gate(
    env: &str,
    generation: u64,
    client_login_enabled: Option<bool>,
    cloud_sync_enabled: Option<bool>,
) -> bool {
    let transition = {
        let mut gate = CLIENT_FEATURE_GATE
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        gate.commit(
            env,
            &current_env(),
            generation,
            client_login_enabled,
            cloud_sync_enabled,
            cfg!(debug_assertions),
        )
    };
    if !transition.committed {
        return false;
    }
    if !transition.cloud_sync_enabled {
        crate::cloud_sync::cancel_auto_sync();
    } else if transition.cloud_sync_opened {
        crate::cloud_sync::notify_session_ready();
    }
    true
}

async fn publish_nvidia_gate(
    env: &str,
    generation: u64,
    enabled: bool,
    color_generation: u64,
) -> bool {
    {
        let mut gate = NVIDIA_GATE.lock().unwrap_or_else(|e| e.into_inner());
        if !gate.commit(env, &current_env(), generation, enabled) {
            return false;
        }
    }
    // Driver cleanup/activation can block. The feature fetch must not write
    // colors on a Tokio worker or call the coordinator with the gate locked.
    if let Err(error) = tauri::async_runtime::spawn_blocking(move || {
        crate::color_backend::on_feature_flag_changed(enabled, color_generation);
    })
    .await
    {
        eprintln!("[color-backend] feature gate callback failed: {error}");
    }
    true
}

fn current_env() -> String {
    server_env::get_runtime_env().api_env
}

fn read_cache() -> Option<FeatureFlagsPayload> {
    let path = get_config_dir().ok()?.join(CACHE_FILE);
    let json = std::fs::read_to_string(path).ok()?;
    let payload = serde_json::from_str::<FeatureFlagsPayload>(&json).ok()?;
    if payload.env != current_env() {
        return None;
    }
    Some(payload)
}

fn write_cache(payload: &FeatureFlagsPayload) {
    let Ok(dir) = get_config_dir() else {
        return;
    };
    let mut tagged = payload.clone();
    tagged.env = current_env();
    let Ok(json) = serde_json::to_string(&tagged) else {
        return;
    };
    // 缓存写失败不影响本次结果，下次成功会重新覆盖
    let _ = std::fs::write(dir.join(CACHE_FILE), json);
}

/// 双域名竞速拉取开关（语义同 get_announcements）：
/// 首个成功者赢、失败者等另一个；两者都失败返回 None。
async fn fetch_remote() -> Option<FeatureFlagsPayload> {
    let hosts = server_env::update_api_hosts();

    let client = server_env::http_client_builder()
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(10))
        .build()
        .ok()?;

    let fetch = |host: &str| {
        let client = client.clone();
        let url = format!("{host}/api/feature-flags");
        async move {
            let resp = client.get(&url).send().await.ok()?;
            if !resp.status().is_success() {
                return None;
            }
            resp.json::<FeatureFlagsPayload>().await.ok()
        }
    };

    // 单域名（预发）直接请求；双域名竞速：首个成功者赢，失败者等另一个。
    if hosts.len() < 2 {
        return match hosts.first() {
            Some(host) => fetch(host).await,
            None => None,
        };
    }

    let mut fut_a = tokio::spawn(fetch(hosts[0]));
    let mut fut_b = tokio::spawn(fetch(hosts[1]));

    tokio::select! {
        a = &mut fut_a => {
            match a.ok().flatten() {
                Some(v) => { fut_b.abort(); Some(v) }
                None => fut_b.await.ok().flatten(),
            }
        }
        b = &mut fut_b => {
            match b.ok().flatten() {
                Some(v) => { fut_a.abort(); Some(v) }
                None => fut_a.await.ok().flatten(),
            }
        }
    }
}

/// 读取本地缓存的功能开关（首屏用，毫秒级返回，不发起网络请求）。
/// 无缓存或缓存环境不匹配时返回空 flags，前端按 fail-closed 先隐藏受控入口。
#[tauri::command]
pub fn get_cached_feature_flags() -> FeatureFlagsResult {
    match read_cache() {
        Some(cached) => FeatureFlagsResult {
            version: cached.version,
            flags: cached.flags,
            source: "cache".into(),
        },
        None => FeatureFlagsResult {
            version: 0,
            flags: HashMap::new(),
            source: "none".into(),
        },
    }
}

/// 请求最新开关配置（双域名竞速）。成功则覆盖缓存并返回；
/// 失败返回 Err，由前端按 fail-closed 清空 flags、隐藏全部受控入口。
#[tauri::command]
pub async fn fetch_feature_flags() -> Result<FeatureFlagsResult, String> {
    let requested_env = current_env();
    let color_generation = crate::process_watcher::apply_generation();
    let generation = {
        let mut gate = NVIDIA_GATE.lock().unwrap_or_else(|e| e.into_inner());
        gate.generation = gate.generation.wrapping_add(1);
        gate.generation
    };
    let client_generation = {
        let mut gate = CLIENT_FEATURE_GATE
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        gate.generation = gate.generation.wrapping_add(1);
        gate.generation
    };
    let plan_market_generation = {
        let mut gate = PLAN_MARKET_GATE
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        gate.generation = gate.generation.wrapping_add(1);
        gate.generation
    };
    let fallback_on_unavailable = if cfg!(debug_assertions) {
        None
    } else {
        Some(false)
    };
    let Some(payload) = fetch_remote().await else {
        publish_nvidia_gate(&requested_env, generation, false, color_generation).await;
        publish_client_feature_gate(
            &requested_env,
            client_generation,
            fallback_on_unavailable,
            fallback_on_unavailable,
        );
        publish_plan_market_gate(&requested_env, plan_market_generation, false, false);
        return Err("feature flags 服务不可达".into());
    };
    // 响应结构可疑（flags 为空）按失败处理：宁可让前端隐藏入口
    if payload.flags.is_empty() {
        publish_nvidia_gate(&requested_env, generation, false, color_generation).await;
        publish_client_feature_gate(
            &requested_env,
            client_generation,
            fallback_on_unavailable,
            fallback_on_unavailable,
        );
        publish_plan_market_gate(&requested_env, plan_market_generation, false, false);
        return Err("feature flags 响应为空".into());
    }
    let enabled = payload
        .flags
        .get(NVIDIA_BACKEND_FLAG)
        .copied()
        .unwrap_or(false);
    let login_enabled = payload.flags.get(CLIENT_LOGIN_FLAG).copied();
    let sync_enabled = payload.flags.get(CLOUD_SYNC_FLAG).copied();
    let plan_market_open = payload
        .flags
        .get(PLAN_MARKET_FLAG)
        .copied()
        .unwrap_or(false);
    let plan_market_publish_open = payload
        .flags
        .get(PLAN_MARKET_PUBLISH_FLAG)
        .copied()
        .unwrap_or(false);
    if !publish_nvidia_gate(&requested_env, generation, enabled, color_generation).await {
        return Err("feature flags 查询已被更新的请求或环境切换替代".into());
    }
    if !publish_client_feature_gate(
        &requested_env,
        client_generation,
        login_enabled,
        sync_enabled,
    ) {
        return Err("feature flags 查询已被更新的请求或环境切换替代".into());
    }
    if !publish_plan_market_gate(
        &requested_env,
        plan_market_generation,
        plan_market_open,
        plan_market_publish_open,
    ) {
        return Err("feature flags 查询已被更新的请求或环境切换替代".into());
    }
    write_cache(&payload);
    Ok(FeatureFlagsResult {
        version: payload.version,
        flags: payload.flags,
        source: "remote".into(),
    })
}

#[cfg(test)]
mod nvidia_gate_tests {
    use super::*;

    #[test]
    fn stale_success_cannot_reopen_a_newer_closed_gate() {
        let mut gate = NvidiaBackendGate {
            env: "production".into(),
            generation: 2,
            enabled: true,
        };
        assert!(gate.commit("production", "production", 2, false));
        assert!(!gate.commit("production", "production", 1, true));
        assert!(!gate.enabled);
    }

    #[test]
    fn cross_environment_success_never_authorizes_the_new_environment() {
        let mut gate = NvidiaBackendGate {
            env: "production".into(),
            generation: 3,
            enabled: false,
        };
        assert!(!gate.commit("production", "staging", 3, true));
        assert!(!gate.enabled);
        assert_eq!(gate.env, "production");
    }

    #[test]
    fn client_feature_gate_enforces_parent_child_and_generation_isolation() {
        let mut gate = ClientFeatureGate {
            env: "production".into(),
            generation: 1,
            client_login_enabled: None,
            cloud_sync_enabled: None,
        };
        assert!(gate.is_login_pending("production"));
        // Parent off forces child cloud_sync off even in dev mode (default_when_absent=true).
        let t1 = gate.commit("production", "production", 1, Some(false), Some(true), true);
        assert!(t1.committed);
        assert!(!gate.is_login_pending("production"));
        assert!(gate.is_login_pending("staging"));
        assert!(!t1.cloud_sync_enabled);
        assert!(!gate.resolve_login("production", true));
        assert!(!gate.resolve_cloud_sync("production", true));

        // Explicit child false in dev mode disables cloud_sync while keeping login open.
        gate.generation = 2;
        let t2 = gate.commit("production", "production", 2, Some(true), Some(false), true);
        assert!(t2.committed);
        assert!(gate.resolve_login("production", true));
        assert!(!gate.resolve_cloud_sync("production", true));

        // Both on opens cloud_sync.
        gate.generation = 3;
        let t3 = gate.commit("production", "production", 3, Some(true), Some(true), false);
        assert!(t3.committed);
        assert!(t3.cloud_sync_enabled);
        assert!(t3.cloud_sync_opened);

        // Stale generation cannot mutate gate.
        let stale = gate.commit("production", "production", 1, Some(false), Some(false), false);
        assert!(!stale.committed);
        assert!(gate.resolve_cloud_sync("production", false));

        // Cross-environment result cannot authorize the new environment.
        let cross = gate.commit("production", "staging", 3, Some(true), Some(true), false);
        assert!(!cross.committed);
    }

    #[test]
    fn plan_market_gate_requires_explicit_true_and_cascades_publish() {
        let mut gate = PlanMarketGate::default();
        assert!(!gate.is_market_enabled("production"));
        assert!(!gate.is_publish_enabled("production"));
        assert!(!gate.is_market_enabled("staging"));
        assert!(!gate.is_publish_enabled("staging"));

        // Market enabled, publish disabled.
        assert!(gate.commit("production", "production", 0, true, false));
        assert!(gate.is_market_enabled("production"));
        assert!(!gate.is_publish_enabled("production"));
        // Other environment stays closed.
        assert!(!gate.is_market_enabled("staging"));
        assert!(!gate.is_publish_enabled("staging"));

        // Both enabled opens publish for the committed environment only.
        gate.generation = 1;
        assert!(gate.commit("production", "production", 1, true, true));
        assert!(gate.is_market_enabled("production"));
        assert!(gate.is_publish_enabled("production"));
        assert!(!gate.is_publish_enabled("staging"));

        // Parent false cascades publish false even when publish=true is passed.
        gate.generation = 2;
        assert!(gate.commit("production", "production", 2, false, true));
        assert!(!gate.is_market_enabled("production"));
        assert!(!gate.is_publish_enabled("production"));

        // Stale generation cannot reopen a newer closed gate.
        assert!(!gate.commit("production", "production", 1, true, true));
        assert!(!gate.is_market_enabled("production"));
        assert!(!gate.is_publish_enabled("production"));

        // Cross-env commit is rejected.
        assert!(!gate.commit("staging", "production", 2, true, true));
        assert!(!gate.is_market_enabled("production"));
        assert!(!gate.is_market_enabled("staging"));
    }
}
