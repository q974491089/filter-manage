// Client account credentials remain in Windows Credential Manager. Public IPC
// snapshots and events never contain the bearer token. Each request captures its
// environment before any await, and account mutations run under one async lock.

use crate::{config::get_config_dir, server_env};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::{Duration, Instant};
use tauri::Emitter;
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

const KEYRING_SERVICE: &str = "filter-manage";
const LEGACY_CACHE: &str = "auth-session.json";
const LISTEN_TIMEOUT: Duration = Duration::from_secs(300);
static AUTH_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
static OAUTH: Mutex<Option<Arc<OAuthAttempt>>> = Mutex::new(None);
static LEGACY_CLEANED: AtomicBool = AtomicBool::new(false);
struct AuthIntent {
    generation: u64,
    operation_id: Option<String>,
}
static INTENT: Mutex<AuthIntent> = Mutex::new(AuthIntent {
    generation: 0,
    operation_id: None,
});

fn begin_intent(operation_id: String) -> Result<u64, String> {
    let mut intent = INTENT.lock().map_err(|_| "登录状态锁不可用".to_string())?;
    intent.generation = intent.generation.wrapping_add(1);
    intent.operation_id = Some(operation_id);
    Ok(intent.generation)
}
fn intent_generation() -> Result<u64, String> {
    INTENT
        .lock()
        .map(|i| i.generation)
        .map_err(|_| "登录状态锁不可用".into())
}
fn with_current_intent<T>(
    scope: &Scope,
    generation: u64,
    f: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    let intent = INTENT.lock().map_err(|_| "登录状态锁不可用".to_string())?;
    if intent.generation != generation || Scope::current().env != scope.env {
        return Err("cancelled:登录请求已取消或接口环境已切换".into());
    }
    f()
}
#[tauri::command]
pub async fn auth_cancel_email(operation_id: String) -> Result<(), String> {
    let mut intent = INTENT.lock().map_err(|_| "登录状态锁不可用".to_string())?;
    if intent.operation_id.as_deref() == Some(&operation_id) {
        intent.generation = intent.generation.wrapping_add(1);
        intent.operation_id = None;
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    pub id: String,
    pub display_name: String,
    #[serde(default)]
    pub email: String,
    pub status: String,
    pub created_at: String,
    pub updated_at: String,
}

// Deliberately not Serialize/Debug: this is the private server wire response.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Session {
    token: String,
    expires_at: String,
    account: Account,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicSession {
    pub api_env: String,
    pub expires_at: String,
    pub account: Account,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredSession {
    api_env: String,
    token: String,
    expires_at: String,
    account: Account,
    contributor_id: String,
    contributor_bound: bool,
}

impl StoredSession {
    fn public(&self) -> PublicSession {
        PublicSession {
            api_env: self.api_env.clone(),
            expires_at: self.expires_at.clone(),
            account: self.account.clone(),
        }
    }
    fn usable(&self) -> bool {
        self.account.status == "ACTIVE"
            && valid_token(&self.token)
            && OffsetDateTime::parse(&self.expires_at, &Rfc3339)
                .map(|expires| expires > OffsetDateTime::now_utc())
                .unwrap_or(false)
            && uuid::Uuid::parse_str(&self.contributor_id).is_ok()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthProvider {
    pub id: String,
    #[serde(default)]
    pub start_url: String,
}
#[derive(Deserialize)]
struct ProviderPayload {
    providers: Vec<AuthProvider>,
}

#[derive(Clone, PartialEq, Eq)]
struct Scope {
    env: String,
    base: String,
    service: String,
}
impl Scope {
    fn current() -> Self {
        let base = server_env::market_api_base().to_string();
        let env = if base == server_env::STAGING_API {
            "staging"
        } else {
            "production"
        };
        Self {
            env: env.into(),
            base,
            service: KEYRING_SERVICE.into(),
        }
    }
    fn auth_url(&self, route: &str) -> String {
        format!("{}/api/market/auth/{route}", self.base)
    }
    fn entry(&self) -> Result<keyring::Entry, String> {
        keyring::Entry::new(&self.service, &format!("auth_session:{}", self.env))
            .map_err(|_| "Windows 凭据管理器不可用，请检查当前用户登录状态".into())
    }
}

fn cleanup_legacy() -> Result<(), String> {
    if LEGACY_CLEANED.load(Ordering::Acquire) {
        return Ok(());
    }
    remove_legacy_cache(&get_config_dir()?.join(LEGACY_CACHE))?;
    // The old entry has no reliable environment label, so never migrate it.
    let legacy = keyring::Entry::new(KEYRING_SERVICE, "auth_token")
        .map_err(|_| "Windows 凭据管理器不可用".to_string())?;
    match legacy.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => (),
        Err(_) => return Err("清理旧登录凭据失败，请检查 Windows 凭据管理器".into()),
    }
    LEGACY_CLEANED.store(true, Ordering::Release);
    Ok(())
}
fn remove_legacy_cache(path: &std::path::Path) -> Result<(), String> {
    match std::fs::remove_file(path) {
        Ok(()) => (),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
        Err(_) => return Err("清理旧登录缓存失败，请检查应用配置目录权限".into()),
    }
    Ok(())
}

fn load_stored_strict(scope: &Scope) -> Result<Option<StoredSession>, String> {
    let bytes = match scope.entry()?.get_secret() {
        Ok(bytes) => bytes,
        Err(keyring::Error::NoEntry) => return Ok(None),
        Err(_) => return Err("读取登录凭据失败，请检查 Windows 凭据管理器".into()),
    };
    let stored: StoredSession = match serde_json::from_slice(&bytes) {
        Ok(stored) => stored,
        Err(_) => {
            clear_stored(scope)?;
            eprintln!("[auth] discarded malformed credential record");
            return Err("unauthorized:登录凭据已损坏，请重新登录".into());
        }
    };
    if stored.api_env != scope.env {
        clear_stored(scope)?;
        eprintln!("[auth] discarded mismatched credential record");
        return Err("unauthorized:登录凭据环境不匹配，请重新登录".into());
    }
    Ok(Some(stored))
}
// A successful sign-in may replace a malformed record after it was cleared;
// native credential I/O failures still propagate and never become plaintext.
fn load_stored(scope: &Scope) -> Result<Option<StoredSession>, String> {
    match load_stored_strict(scope) {
        Err(err) if err.starts_with("unauthorized:") => Ok(None),
        result => result,
    }
}
fn save_stored(scope: &Scope, stored: &StoredSession) -> Result<(), String> {
    if stored.api_env != scope.env || !stored.usable() {
        return Err("登录响应无效，请重新登录".into());
    }
    let bytes = serde_json::to_vec(stored).map_err(|_| "无法保存登录信息".to_string())?;
    scope
        .entry()?
        .set_secret(&bytes)
        .map_err(|_| "保存登录凭据失败，请检查 Windows 凭据管理器；未写入明文缓存".into())
}
fn clear_stored(scope: &Scope) -> Result<(), String> {
    match scope.entry()?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(_) => Err("清除登录凭据失败，请检查 Windows 凭据管理器".into()),
    }
}
fn invalidate(scope: &Scope, message: &str) -> String {
    match clear_stored(scope) {
        Ok(()) => format!("unauthorized:{message}"),
        Err(err) => format!("unauthorized:{message}；{err}"),
    }
}
fn usable_stored(scope: &Scope) -> Result<Option<StoredSession>, String> {
    match load_stored(scope)? {
        Some(stored) if stored.usable() => Ok(Some(stored)),
        Some(_) => {
            clear_stored(scope)?;
            Ok(None)
        }
        None => Ok(None),
    }
}
fn store_wire(scope: &Scope, wire: Session) -> Result<PublicSession, String> {
    let previous = load_stored(scope)?;
    let same_account = previous
        .as_ref()
        .filter(|s| s.account.id == wire.account.id);
    let stored = StoredSession {
        api_env: scope.env.clone(),
        token: wire.token,
        expires_at: wire.expires_at,
        account: wire.account,
        contributor_id: same_account
            .map(|s| s.contributor_id.clone())
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
        contributor_bound: same_account.map(|s| s.contributor_bound).unwrap_or(false),
    };
    save_stored(scope, &stored)?;
    Ok(stored.public())
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionEvent {
    api_env: String,
    session: Option<PublicSession>,
}
fn emit_session(app: &tauri::AppHandle, scope: &Scope, session: Option<PublicSession>) {
    if app
        .emit(
            "auth://session",
            SessionEvent {
                api_env: scope.env.clone(),
                session,
            },
        )
        .is_err()
    {
        eprintln!("[auth] failed to emit session state");
    }
}
fn emit_invalidation(app: &tauri::AppHandle, scope: &Scope, err: &str) {
    if err.starts_with("unauthorized:") {
        emit_session(app, scope, None);
    }
}

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "无法创建登录网络连接".into())
}
fn valid_token(value: &str) -> bool {
    value.len() == 43
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}
async fn api_error(resp: reqwest::Response) -> String {
    let status = resp.status().as_u16();
    let body: Value = resp.json().await.unwrap_or(Value::Null);
    let default = if status == 401 {
        "登录已失效，请重新登录"
    } else {
        "请求失败，请稍后再试"
    };
    let message = body
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or(default);
    match status {
        401 => format!("unauthorized:{message}"),
        409 => format!("conflict:{message}"),
        _ => message.into(),
    }
}
async fn post_json(scope: &Scope, route: &str, body: &Value) -> Result<reqwest::Response, String> {
    client()?
        .post(scope.auth_url(route))
        .json(body)
        .send()
        .await
        .map_err(|_| "网络请求失败，请检查网络后重试".into())
}
async fn authenticated_response(
    scope: &Scope,
    response: reqwest::Response,
) -> Result<reqwest::Response, String> {
    if response.status().is_success() {
        return Ok(response);
    }
    let err = api_error(response).await;
    if err.starts_with("unauthorized:") {
        return Err(invalidate(scope, err.trim_start_matches("unauthorized:")));
    }
    Err(err)
}
async fn providers(scope: &Scope) -> Result<Vec<AuthProvider>, String> {
    let response = client()?
        .get(scope.auth_url("providers"))
        .send()
        .await
        .map_err(|_| "网络请求失败，请检查网络后重试".to_string())?;
    if !response.status().is_success() {
        return Err(api_error(response).await);
    }
    response
        .json::<ProviderPayload>()
        .await
        .map(|p| p.providers)
        .map_err(|_| "无法解析登录方式".into())
}

#[tauri::command]
pub async fn auth_get_providers() -> Result<Vec<AuthProvider>, String> {
    providers(&Scope::current()).await
}
#[tauri::command]
pub async fn auth_send_email_code(email: String) -> Result<Value, String> {
    let scope = Scope::current();
    let response = post_json(&scope, "email/send-code", &json!({"email":email})).await?;
    if !response.status().is_success() {
        return Err(api_error(response).await);
    }
    response
        .json()
        .await
        .map_err(|_| "无法解析验证码发送结果".into())
}
async fn email_auth(
    app: &tauri::AppHandle,
    scope: &Scope,
    route: &str,
    body: Value,
    generation: u64,
) -> Result<PublicSession, String> {
    let response = post_json(scope, route, &body).await?;
    if !response.status().is_success() {
        return Err(api_error(response).await);
    }
    let wire = response
        .json::<Session>()
        .await
        .map_err(|_| "无法解析登录结果".to_string())?;
    let stale_token = wire.token.clone();
    let result = with_current_intent(scope, generation, || {
        let public = store_wire(scope, wire)?;
        emit_session(app, scope, Some(public.clone()));
        Ok(public)
    });
    if result.is_err() {
        revoke_unstored_session(scope.clone(), stale_token);
    }
    result
}
fn revoke_unstored_session(scope: Scope, token: String) {
    tauri::async_runtime::spawn(async move {
        if let Ok(client) = client() {
            match client
                .post(scope.auth_url("logout"))
                .bearer_auth(token)
                .send()
                .await
            {
                Ok(response)
                    if response.status().is_success()
                        || response.status() == reqwest::StatusCode::UNAUTHORIZED =>
                {
                    ()
                }
                _ => eprintln!("[auth] unused-session revocation unavailable"),
            }
        }
    });
}
#[tauri::command]
pub async fn auth_email_register(
    app: tauri::AppHandle,
    email: String,
    password: String,
    display_name: String,
    code: String,
    operation_id: Option<String>,
) -> Result<PublicSession, String> {
    let scope = Scope::current();
    let generation =
        begin_intent(operation_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string()))?;
    cancel_any_oauth(&app)?;
    let _guard = AUTH_LOCK.lock().await;
    cleanup_legacy()?;
    with_current_intent(&scope, generation, || Ok(()))?;
    email_auth(
        &app,
        &scope,
        "email/register",
        json!({"email":email,"password":password,"displayName":display_name,"code":code}),
        generation,
    )
    .await
}
#[tauri::command]
pub async fn auth_email_login(
    app: tauri::AppHandle,
    email: String,
    password: String,
    operation_id: Option<String>,
) -> Result<PublicSession, String> {
    let scope = Scope::current();
    let generation =
        begin_intent(operation_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string()))?;
    cancel_any_oauth(&app)?;
    let _guard = AUTH_LOCK.lock().await;
    cleanup_legacy()?;
    with_current_intent(&scope, generation, || Ok(()))?;
    email_auth(
        &app,
        &scope,
        "email/login",
        json!({"email":email,"password":password}),
        generation,
    )
    .await
}

#[tauri::command]
pub async fn auth_get_session(app: tauri::AppHandle) -> Result<Option<PublicSession>, String> {
    let scope = Scope::current();
    let generation = intent_generation()?;
    let _guard = AUTH_LOCK.lock().await;
    cleanup_legacy()?;
    with_current_intent(&scope, generation, || Ok(()))?;
    let Some(mut stored) = usable_stored(&scope)? else {
        emit_session(&app, &scope, None);
        return Ok(None);
    };
    let response = client()?
        .get(scope.auth_url("session"))
        .bearer_auth(&stored.token)
        .send()
        .await;
    let response = match response {
        Ok(response) => match authenticated_response(&scope, response).await {
            Ok(response) => response,
            Err(err) => {
                emit_invalidation(&app, &scope, &err);
                return Err(err);
            }
        },
        // Offline fallback is the same environment's unexpired secure snapshot.
        Err(_) => return with_current_intent(&scope, generation, || Ok(Some(stored.public()))),
    };
    let payload: Value = response
        .json()
        .await
        .map_err(|_| "无法解析账号信息".to_string())?;
    stored.account =
        serde_json::from_value(payload.get("account").cloned().ok_or("响应缺少账号信息")?)
            .map_err(|_| "无法解析账号信息".to_string())?;
    if stored.account.status != "ACTIVE" {
        let err = invalidate(&scope, "账号已被禁用");
        emit_invalidation(&app, &scope, &err);
        return Err(err);
    }
    with_current_intent(&scope, generation, || {
        save_stored(&scope, &stored)?;
        let public = stored.public();
        emit_session(&app, &scope, Some(public.clone()));
        Ok(Some(public))
    })
}
#[tauri::command]
pub async fn auth_refresh(app: tauri::AppHandle) -> Result<PublicSession, String> {
    let scope = Scope::current();
    let generation = intent_generation()?;
    let _guard = AUTH_LOCK.lock().await;
    cleanup_legacy()?;
    with_current_intent(&scope, generation, || Ok(()))?;
    let Some(stored) = usable_stored(&scope)? else {
        let err = "unauthorized:未登录".to_string();
        emit_invalidation(&app, &scope, &err);
        return Err(err);
    };
    let response = client()?
        .post(scope.auth_url("refresh"))
        .bearer_auth(&stored.token)
        .send()
        .await
        .map_err(|_| "网络请求失败，请检查网络后重试".to_string())?;
    let response = match authenticated_response(&scope, response).await {
        Ok(response) => response,
        Err(err) => {
            emit_invalidation(&app, &scope, &err);
            return Err(err);
        }
    };
    let wire = response
        .json::<Session>()
        .await
        .map_err(|_| "无法解析登录结果".to_string())?;
    let stale_token = wire.token.clone();
    let result = with_current_intent(&scope, generation, || {
        let public = store_wire(&scope, wire)?;
        emit_session(&app, &scope, Some(public.clone()));
        Ok(public)
    });
    if result.is_err() {
        revoke_unstored_session(scope, stale_token);
    }
    result
}
#[tauri::command]
pub async fn auth_logout(app: tauri::AppHandle) -> Result<(), String> {
    let scope = Scope::current();
    let generation = begin_intent(uuid::Uuid::new_v4().to_string())?;
    cancel_any_oauth(&app)?;
    let _guard = AUTH_LOCK.lock().await;
    let legacy = cleanup_legacy();
    let stored = match load_stored(&scope) {
        Ok(stored) => stored,
        Err(_) => {
            eprintln!("[auth] credentials unreadable during logout; clearing the entry anyway");
            None
        }
    };
    // Clear locally before any network wait; logout cannot revive a local session.
    with_current_intent(&scope, generation, || {
        clear_stored(&scope)?;
        emit_session(&app, &scope, None);
        Ok(())
    })?;
    if let Some(stored) = stored {
        match client()?
            .post(scope.auth_url("logout"))
            .bearer_auth(&stored.token)
            .send()
            .await
        {
            Ok(response)
                if response.status().is_success()
                    || response.status() == reqwest::StatusCode::UNAUTHORIZED =>
            {
                ()
            }
            Ok(_) => eprintln!("[auth] remote logout failed after local credentials were cleared"),
            Err(_) => {
                eprintln!("[auth] remote logout unavailable after local credentials were cleared")
            }
        }
    }
    legacy
}
async fn bind_identity(
    scope: &Scope,
    stored: &StoredSession,
    contributor_id: &str,
    nickname: &str,
) -> Result<(), String> {
    let response = client()?
        .post(scope.auth_url("bind-contributor"))
        .bearer_auth(&stored.token)
        .json(&json!({"contributorId":contributor_id,"nickname":nickname}))
        .send()
        .await
        .map_err(|_| "网络请求失败，请检查网络后重试".to_string())?;
    authenticated_response(scope, response).await?;
    Ok(())
}
#[tauri::command]
pub async fn auth_bind_contributor(
    app: tauri::AppHandle,
    contributor_id: String,
    nickname: String,
) -> Result<(), String> {
    let scope = Scope::current();
    let _guard = AUTH_LOCK.lock().await;
    cleanup_legacy()?;
    let Some(stored) = usable_stored(&scope)? else {
        let err = "unauthorized:未登录".to_string();
        emit_invalidation(&app, &scope, &err);
        return Err(err);
    };
    let result = bind_identity(&scope, &stored, &contributor_id, &nickname).await;
    if let Err(err) = &result {
        emit_invalidation(&app, &scope, err);
    }
    result
}

fn market_url(scope: &Scope, method: &str, path: &str) -> Result<reqwest::Url, String> {
    if !path.starts_with('/') || path.starts_with("//") || path.contains('\\') || path.len() > 512 {
        return Err("不支持的投稿请求地址".into());
    }
    let base = reqwest::Url::parse(&scope.base).map_err(|_| "接口环境地址无效".to_string())?;
    let url = base
        .join(path)
        .map_err(|_| "不支持的投稿请求地址".to_string())?;
    if url.origin() != base.origin() || url.fragment().is_some() {
        return Err("不支持的投稿请求地址".into());
    }
    let allowed = match (method, url.path()) {
        ("GET", "/api/market/submissions") => {
            let pairs: Vec<_> = url.query_pairs().collect();
            pairs.len() <= 1
                && pairs.iter().all(|(key, value)| {
                    key == "contributorId" && uuid::Uuid::parse_str(value).is_ok()
                })
        }
        ("POST", "/api/market/submissions" | "/api/market/submissions/token") => {
            url.query().is_none()
        }
        _ => false,
    };
    if !allowed {
        return Err("不支持的投稿请求".into());
    }
    Ok(url)
}
fn account_body(mut body: Value, stored: &StoredSession) -> Result<Value, String> {
    let object = body.as_object_mut().ok_or("投稿请求内容无效")?;
    object.insert(
        "contributorId".into(),
        Value::String(stored.contributor_id.clone()),
    );
    Ok(body)
}
async fn market_request(
    scope: &Scope,
    method: String,
    path: String,
    body: Option<Value>,
    authenticated: Option<bool>,
) -> Result<Value, String> {
    let method = method.to_uppercase();
    let mut url = market_url(scope, &method, &path)?;
    let mut stored = if authenticated == Some(false) {
        None
    } else {
        match load_stored_strict(scope)? {
            Some(session) if session.usable() => Some(session),
            Some(_) => return Err(invalidate(scope, "登录已过期，请重新登录")),
            None => None,
        }
    };
    if authenticated == Some(true) && stored.is_none() {
        return Err("unauthorized:未登录".into());
    }
    let mut body = body.unwrap_or_else(|| json!({}));
    if let Some(session) = stored.as_mut() {
        if method == "GET" {
            url.set_query(None);
        }
        if method == "POST" {
            if !session.contributor_bound {
                bind_identity(
                    scope,
                    session,
                    &session.contributor_id,
                    &session.account.display_name,
                )
                .await?;
                session.contributor_bound = true;
                save_stored(scope, session)?;
            }
            body = account_body(body, session)?;
        }
    }
    let mut request = client()?.request(
        if method == "GET" {
            reqwest::Method::GET
        } else {
            reqwest::Method::POST
        },
        url,
    );
    if let Some(session) = &stored {
        request = request.bearer_auth(&session.token);
    }
    if method == "POST" {
        request = request.json(&body);
    }
    let response = request
        .send()
        .await
        .map_err(|_| "网络请求失败，请检查网络后重试".to_string())?;
    let response = if stored.is_some() {
        authenticated_response(scope, response).await?
    } else if response.status().is_success() {
        response
    } else {
        return Err(api_error(response).await);
    };
    response.json().await.map_err(|_| "无法解析投稿响应".into())
}
#[tauri::command]
pub async fn auth_market_request(
    app: tauri::AppHandle,
    method: String,
    path: String,
    body: Option<Value>,
    authenticated: Option<bool>,
) -> Result<Value, String> {
    let scope = Scope::current();
    let _guard = AUTH_LOCK.lock().await;
    cleanup_legacy()?;
    let result = market_request(&scope, method, path, body, authenticated).await;
    if let Err(err) = &result {
        emit_invalidation(&app, &scope, err);
    }
    result
}

// 云同步只持有账号/环境身份，实际 Bearer 在每次请求时重新从安全存储读取。
// 令牌刷新可继续；新登录、退出和环境切换会使旧操作代号失效。
#[derive(Clone)]
pub(crate) struct SyncAuthorization {
    scope: Scope,
    account_id: String,
    generation: u64,
}

impl SyncAuthorization {
    pub(crate) async fn capture() -> Result<Self, String> {
        let scope = Scope::current();
        let generation = intent_generation()?;
        let _guard = AUTH_LOCK.lock().await;
        cleanup_legacy()?;
        with_current_intent(&scope, generation, || {
            let session = load_stored_strict(&scope)?
                .filter(StoredSession::usable)
                .ok_or("unauthorized:请先登录后使用云备份")?;
            Ok(Self {
                scope: scope.clone(),
                account_id: session.account.id,
                generation,
            })
        })
    }

    pub(crate) fn with_current<T>(
        &self,
        apply: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        with_current_intent(&self.scope, self.generation, || {
            let session = load_stored_strict(&self.scope)?
                .filter(StoredSession::usable)
                .ok_or("unauthorized:登录已失效，请重新登录")?;
            if session.account.id != self.account_id {
                return Err("cancelled:账号已经切换，请重新打开云备份".into());
            }
            apply()
        })
    }

    pub(crate) async fn request_json<T: serde::de::DeserializeOwned>(
        &self,
        app: &tauri::AppHandle,
        method: reqwest::Method,
        route: &str,
        body: Option<&Value>,
    ) -> Result<T, String> {
        if !matches!(
            (method.as_str(), route),
            ("GET", "/api/market/sync")
                | (
                    "POST",
                    "/api/market/sync/prepare"
                        | "/api/market/sync/commit"
                        | "/api/market/sync/download-token"
                )
        ) {
            return Err("不支持的云备份地址".into());
        }
        let _guard = AUTH_LOCK.lock().await;
        let token = self.with_current(|| {
            load_stored_strict(&self.scope)?
                .map(|s| s.token)
                .ok_or("unauthorized:未登录".into())
        })?;
        let mut request = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(8))
            .timeout(Duration::from_secs(45))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| "无法创建云备份网络连接")?
            .request(method, format!("{}{}", self.scope.base, route))
            .bearer_auth(token);
        if let Some(value) = body {
            request = request.json(value);
        }
        let response = request
            .send()
            .await
            .map_err(|_| "云备份网络请求失败，请稍后重试".to_string())?;
        self.with_current(|| Ok(()))?;
        let response = match authenticated_response(&self.scope, response).await {
            Ok(response) => response,
            Err(error) => {
                emit_invalidation(app, &self.scope, &error);
                return Err(error);
            }
        };
        if response
            .content_length()
            .is_some_and(|size| size > 2 * 1024 * 1024)
        {
            return Err("云备份响应超过大小限制".into());
        }
        let mut response = response;
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| "读取云备份响应失败")? {
            if bytes.len() + chunk.len() > 2 * 1024 * 1024 {
                return Err("云备份响应超过大小限制".into());
            }
            bytes.extend_from_slice(&chunk);
        }
        self.with_current(|| {
            serde_json::from_slice(&bytes).map_err(|_| "云备份响应格式无效".into())
        })
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuthStart {
    attempt_id: String,
    url: String,
}
struct OAuthAttempt {
    id: String,
    scope: Scope,
    cancelled: AtomicBool,
    generation: u64,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct OAuthEvent {
    attempt_id: String,
    api_env: String,
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    session: Option<PublicSession>,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
}
fn emit_oauth(
    app: &tauri::AppHandle,
    attempt: &OAuthAttempt,
    status: &'static str,
    session: Option<PublicSession>,
    message: Option<String>,
) {
    let event = OAuthEvent {
        attempt_id: attempt.id.clone(),
        api_env: attempt.scope.env.clone(),
        status,
        session,
        message,
    };
    if app.emit("auth://oauth", event).is_err() {
        eprintln!("[auth] failed to emit OAuth state");
    }
}
fn cancel_any_oauth(app: &tauri::AppHandle) -> Result<(), String> {
    let old = OAUTH
        .lock()
        .map_err(|_| "登录状态锁不可用".to_string())?
        .take();
    if let Some(old) = old {
        old.cancelled.store(true, Ordering::Release);
        emit_oauth(app, &old, "cancelled", None, None);
    }
    Ok(())
}
fn invalidate_environment_intent() -> Result<Option<Arc<OAuthAttempt>>, String> {
    // Finish the intent-lock phase before touching the OAuth lock.
    begin_intent(uuid::Uuid::new_v4().to_string())?;
    let old = OAUTH
        .lock()
        .map_err(|_| "登录状态锁不可用".to_string())?
        .take();
    if let Some(old) = &old {
        old.cancelled.store(true, Ordering::Release);
    }
    Ok(old)
}
pub(crate) fn environment_changed(app: &tauri::AppHandle) -> Result<(), String> {
    if let Some(old) = invalidate_environment_intent()? {
        emit_oauth(app, &old, "cancelled", None, None);
    }
    Ok(())
}
#[tauri::command]
pub async fn auth_cancel_oauth(app: tauri::AppHandle, attempt_id: String) -> Result<(), String> {
    let mut active = OAUTH.lock().map_err(|_| "登录状态锁不可用".to_string())?;
    let old = if active.as_ref().is_some_and(|a| a.id == attempt_id) {
        active.take()
    } else {
        None
    };
    drop(active);
    if let Some(old) = old {
        old.cancelled.store(true, Ordering::Release);
        emit_oauth(&app, &old, "cancelled", None, None);
    }
    Ok(())
}
fn finish_attempt(
    app: &tauri::AppHandle,
    attempt: &OAuthAttempt,
    status: &'static str,
    session: Option<PublicSession>,
    message: Option<String>,
) {
    let Ok(mut active) = OAUTH.lock() else {
        eprintln!("[auth] OAuth state lock unavailable");
        return;
    };
    if !active.as_ref().is_some_and(|a| a.id == attempt.id)
        || attempt.cancelled.load(Ordering::Acquire)
    {
        return;
    }
    active.take();
    drop(active);
    emit_oauth(app, attempt, status, session, message);
}
fn oauth_current(attempt: &OAuthAttempt) -> bool {
    !attempt.cancelled.load(Ordering::Acquire)
        && intent_generation().ok() == Some(attempt.generation)
        && Scope::current().env == attempt.scope.env
        && OAUTH
            .lock()
            .map(|a| a.as_ref().is_some_and(|a| a.id == attempt.id))
            .unwrap_or(false)
}
#[tauri::command]
pub async fn auth_github_start(app: tauri::AppHandle) -> Result<OAuthStart, String> {
    let scope = Scope::current();
    let generation = begin_intent(uuid::Uuid::new_v4().to_string())?;
    cancel_any_oauth(&app)?;
    let _guard = AUTH_LOCK.lock().await;
    cleanup_legacy()?;
    with_current_intent(&scope, generation, || Ok(()))?;
    if !providers(&scope).await?.iter().any(|p| p.id == "github") {
        return Err("GitHub 登录暂未开放".into());
    }
    with_current_intent(&scope, generation, || Ok(()))?;
    let listener =
        TcpListener::bind(("127.0.0.1", 0)).map_err(|_| "无法启动本地登录回调".to_string())?;
    listener
        .set_nonblocking(true)
        .map_err(|_| "无法启动本地登录回调".to_string())?;
    let port = listener
        .local_addr()
        .map_err(|_| "无法读取登录回调端口".to_string())?
        .port();
    let attempt = Arc::new(OAuthAttempt {
        id: uuid::Uuid::new_v4().to_string(),
        scope,
        cancelled: AtomicBool::new(false),
        generation,
    });
    *OAUTH.lock().map_err(|_| "登录状态锁不可用".to_string())? = Some(attempt.clone());
    let result = OAuthStart {
        attempt_id: attempt.id.clone(),
        url: format!("{}?port={port}", attempt.scope.auth_url("github/start")),
    };
    std::thread::spawn(move || {
        match wait_for_ticket(
            listener,
            &attempt.cancelled,
            Instant::now() + LISTEN_TIMEOUT,
        ) {
            TicketResult::Ticket(ticket) => {
                tauri::async_runtime::spawn(async move {
                    complete_oauth(app, attempt, ticket).await;
                });
            }
            TicketResult::Timeout => finish_attempt(
                &app,
                &attempt,
                "timeout",
                None,
                Some("GitHub 授权等待超时，请重新登录".into()),
            ),
            TicketResult::Cancelled => (),
            TicketResult::Error => finish_attempt(
                &app,
                &attempt,
                "error",
                None,
                Some("本地登录回调失败，请重试".into()),
            ),
        }
    });
    Ok(result)
}
async fn complete_oauth(app: tauri::AppHandle, attempt: Arc<OAuthAttempt>, ticket: String) {
    let _guard = AUTH_LOCK.lock().await;
    if !oauth_current(&attempt) {
        finish_attempt(&app, &attempt, "cancelled", None, None);
        return;
    }
    let response = match post_json(&attempt.scope, "ticket", &json!({"ticket":ticket})).await {
        Ok(response) => response,
        Err(err) => {
            finish_attempt(&app, &attempt, "error", None, Some(err));
            return;
        }
    };
    if !response.status().is_success() {
        let err = api_error(response).await;
        finish_attempt(&app, &attempt, "error", None, Some(err));
        return;
    }
    let wire = match response.json::<Session>().await {
        Ok(wire) => wire,
        Err(_) => {
            finish_attempt(
                &app,
                &attempt,
                "error",
                None,
                Some("无法解析 GitHub 登录结果".into()),
            );
            return;
        }
    };
    // Cancellation and secure persistence share the same short synchronous lock.
    // No std Mutex guard is held across an await.
    let stale_token = wire.token.clone();
    let public = with_current_intent(&attempt.scope, attempt.generation, || {
        let mut active = OAUTH.lock().map_err(|_| "登录状态锁不可用".to_string())?;
        if attempt.cancelled.load(Ordering::Acquire)
            || Scope::current().env != attempt.scope.env
            || !active.as_ref().is_some_and(|a| a.id == attempt.id)
        {
            return Err("cancelled:GitHub 登录已取消".into());
        }
        let result = store_wire(&attempt.scope, wire);
        active.take();
        if let Ok(public) = &result {
            emit_session(&app, &attempt.scope, Some(public.clone()));
            emit_oauth(&app, &attempt, "success", Some(public.clone()), None);
        }
        result
    });
    match public {
        Ok(_) => (),
        Err(err) if err.starts_with("cancelled:") => {
            revoke_unstored_session(attempt.scope.clone(), stale_token);
            finish_attempt(&app, &attempt, "cancelled", None, None);
        }
        Err(err) => {
            revoke_unstored_session(attempt.scope.clone(), stale_token);
            emit_oauth(&app, &attempt, "error", None, Some(err));
        }
    }
}

enum TicketResult {
    Ticket(String),
    Timeout,
    Cancelled,
    Error,
}
fn wait_for_ticket(
    listener: TcpListener,
    cancelled: &AtomicBool,
    deadline: Instant,
) -> TicketResult {
    loop {
        if cancelled.load(Ordering::Acquire) {
            return TicketResult::Cancelled;
        }
        if Instant::now() >= deadline {
            return TicketResult::Timeout;
        }
        match listener.accept() {
            Ok((mut stream, _)) => {
                let ticket = read_ticket(&mut stream, cancelled, deadline);
                if cancelled.load(Ordering::Acquire) {
                    return TicketResult::Cancelled;
                }
                if let Some(ticket) = ticket {
                    let page = "<html lang=\"zh-CN\"><meta charset=\"utf-8\"><title>Filter Manage 授权</title><body><h2>授权已收到</h2><p>请回到客户端查看登录结果。</p></body></html>";
                    let _ = stream.set_write_timeout(Some(Duration::from_millis(250)));
                    let _ = stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{page}", page.len()).as_bytes());
                    return TicketResult::Ticket(ticket);
                }
                let _ = stream.set_write_timeout(Some(Duration::from_millis(250)));
                let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
            }
            Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(20))
            }
            Err(_) => return TicketResult::Error,
        }
    }
}
fn read_ticket(
    stream: &mut TcpStream,
    cancelled: &AtomicBool,
    oauth_deadline: Instant,
) -> Option<String> {
    let deadline = oauth_deadline.min(Instant::now() + Duration::from_millis(500));
    let mut head = Vec::new();
    let mut buf = [0u8; 1024];
    while head.len() < 4096 {
        if cancelled.load(Ordering::Acquire) {
            return None;
        }
        let remaining = deadline.checked_duration_since(Instant::now())?;
        stream
            .set_read_timeout(Some(remaining.min(Duration::from_millis(100))))
            .ok()?;
        let count = stream.read(&mut buf).ok()?;
        if count == 0 {
            return None;
        }
        head.extend_from_slice(&buf[..count]);
        if head.windows(4).any(|w| w == b"\r\n\r\n") {
            break;
        }
    }
    if head.len() > 4096 || !head.windows(4).any(|w| w == b"\r\n\r\n") {
        return None;
    }
    parse_ticket(&head)
}
fn parse_ticket(head: &[u8]) -> Option<String> {
    let head = std::str::from_utf8(head).ok()?;
    let mut parts = head.lines().next()?.split_whitespace();
    if parts.next()? != "GET" {
        return None;
    }
    let path = parts.next()?;
    let version = parts.next()?;
    if parts.next().is_some()
        || !matches!(version, "HTTP/1.0" | "HTTP/1.1")
        || !path.starts_with('/')
        || path.starts_with("//")
        || path.contains('\\')
    {
        return None;
    }
    let url = reqwest::Url::parse(&format!("http://127.0.0.1{path}")).ok()?;
    if url.path() != "/callback" || url.fragment().is_some() {
        return None;
    }
    let pairs: Vec<_> = url.query_pairs().collect();
    if pairs.len() != 1 || pairs[0].0 != "ticket" || !valid_token(&pairs[0].1) {
        return None;
    }
    Some(pairs[0].1.to_string())
}

#[cfg(test)]
#[path = "auth_tests.rs"]
mod hardening_tests;
