use super::{
    cleanup_legacy, client, emit_invalidation, emit_session, invalidate, load_stored_strict,
    revoke_unstored_session, save_stored, send_with_failover, Account, FailoverPolicy,
    PublicSession, Scope, Session, StoredSession, AUTH_LOCK, INTENT,
};
use reqwest::{Method, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::AppHandle;

const MAX_RESPONSE_BYTES: usize = 64 * 1024;
const MAX_CANCELLED_OPERATIONS: usize = 128;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProfilePayload {
    account: Account,
    providers: Vec<String>,
    email_verified: bool,
    has_password: bool,
    reauthentication_required: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountProfile {
    pub api_env: String,
    pub account: Account,
    pub providers: Vec<String>,
    pub email_verified: bool,
    pub has_password: bool,
    pub reauthentication_required: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountCodeResult {
    pub ok: bool,
    pub expires_in: u64,
}

#[derive(Deserialize)]
struct AccountPayload {
    account: Account,
}

struct AccountAuthorization {
    scope: Scope,
    account_id: String,
    token: String,
    generation: u64,
    account_generation: u64,
}

impl AccountAuthorization {
    fn capture(scope: Scope, operation_id: Option<String>) -> Result<Self, String> {
        if let Some(operation_id) = &operation_id {
            validate_operation_id(operation_id)?;
        }
        let _environment_guard = crate::config::lock_store()?;
        let mut intent = INTENT.lock().map_err(|_| "登录状态锁不可用".to_string())?;
        if operation_id
            .as_ref()
            .is_some_and(|value| intent.cancelled_account_operations.contains(value))
        {
            return Err("cancelled:账号操作已取消，请重新打开个人资料".into());
        }
        if Scope::current().env != scope.env {
            return Err("cancelled:接口环境已切换，请重新打开个人资料".into());
        }
        let stored = load_stored_strict(&scope)?.ok_or("unauthorized:未登录")?;
        if !stored.usable() {
            return Err(invalidate(&scope, "登录已过期，请重新登录"));
        }
        if let Some(operation_id) = operation_id {
            intent.account_generation = intent.account_generation.wrapping_add(1);
            intent.account_operation_id = Some(operation_id);
        }
        Ok(Self {
            scope,
            account_id: stored.account.id,
            token: stored.token,
            generation: intent.generation,
            account_generation: intent.account_generation,
        })
    }

    fn with_current<Output>(
        &self,
        apply: impl FnOnce(StoredSession) -> Result<Output, String>,
    ) -> Result<Output, String> {
        let _environment_guard = crate::config::lock_store()?;
        let intent = INTENT.lock().map_err(|_| "登录状态锁不可用".to_string())?;
        if intent.generation != self.generation
            || intent.account_generation != self.account_generation
            || Scope::current().env != self.scope.env
        {
            return Err("cancelled:账号操作已取消或登录状态已变化，请重新打开个人资料".into());
        }
        let stored = load_stored_strict(&self.scope)?.ok_or("unauthorized:未登录")?;
        if stored.account.id != self.account_id || stored.token != self.token {
            return Err("cancelled:登录账号或会话已变化，请重新打开个人资料".into());
        }
        if !stored.usable() {
            return Err(invalidate(&self.scope, "登录已过期，请重新登录"));
        }
        apply(stored)
    }

    fn validate_account(&self, account: &Account) -> Result<(), String> {
        if account.id != self.account_id {
            return Err("账号响应与当前登录账号不匹配，请重新操作".into());
        }
        if account.status != "ACTIVE" {
            return Err("账号响应无效，请重新登录".into());
        }
        Ok(())
    }

    async fn request(
        &self,
        method: Method,
        route: &str,
        body: Option<&Value>,
    ) -> Result<reqwest::Response, String> {
        self.with_current(|_| Ok(()))?;
        let http = client()?;
        let policy = if method == Method::GET {
            FailoverPolicy::Idempotent
        } else {
            FailoverPolicy::ConnectOnly
        };
        let response = match send_with_failover(&self.scope, policy, |base| {
            let mut request = http
                .request(method.clone(), Scope::auth_url_on(base, route))
                .bearer_auth(&self.token);
            if let Some(body) = body {
                request = request.json(body);
            }
            request
        })
        .await
        {
            Ok(response) => response,
            Err(_) => {
                return self.with_current(|_| Err("账号网络请求失败，请检查网络后重试".into()))
            }
        };
        if response.status().is_success() {
            return Ok(response);
        }
        let status = response.status();
        let (error_code, server_message) = read_account_error_info(response).await;
        self.with_current(|_| {
            if status == StatusCode::UNAUTHORIZED {
                return Err(invalidate(&self.scope, "登录已失效，请重新登录"));
            }
            Err(account_status_error(
                status,
                route,
                error_code.as_deref(),
                server_message.as_deref(),
            ))
        })
    }
}

const MAX_ERROR_BYTES: usize = 8 * 1024;

async fn read_account_error_info(mut response: reqwest::Response) -> (Option<String>, Option<String>) {
    if response
        .content_length()
        .is_some_and(|size| size > MAX_ERROR_BYTES as u64)
    {
        return (None, None);
    }
    let mut bytes = Vec::new();
    while let Ok(Some(chunk)) = response.chunk().await {
        if bytes.len() + chunk.len() > MAX_ERROR_BYTES {
            return (None, None);
        }
        bytes.extend_from_slice(&chunk);
    }
    let Ok(payload) = serde_json::from_slice::<Value>(&bytes) else {
        return (None, None);
    };
    let code = payload
        .get("error")
        .and_then(Value::as_str)
        .map(str::to_string);
    let message = payload
        .get("message")
        .and_then(Value::as_str)
        .map(str::to_string);
    (code, message)
}

// Closed-set status/message mapping: never echoes untrusted server strings so
// credentials or arbitrary server details can never leak through error banners.
fn account_status_error(
    status: StatusCode,
    route: &str,
    error_code: Option<&str>,
    server_message: Option<&str>,
) -> String {
    match status {
        StatusCode::FORBIDDEN => "reauthentication_required:请重新登录后再修改账号安全信息",
        StatusCode::CONFLICT => "conflict:该邮箱已被其他账号使用，请更换邮箱",
        StatusCode::TOO_MANY_REQUESTS => match server_message {
            Some("发送太频繁，请 1 分钟后再试") => "发送太频繁，请 1 分钟后再试",
            _ => "操作过于频繁，请稍后再试",
        },
        StatusCode::SERVICE_UNAVAILABLE => match (route, error_code) {
            ("security/send-code", _) => "邮件验证码服务暂未开放，请稍后再试",
            _ => "账号服务暂未开放，请稍后再试",
        },
        StatusCode::BAD_GATEWAY => match error_code {
            Some("email_delivery_failed") => "验证码发送失败，请稍后再试",
            _ => "账号服务暂时不可用，请稍后再试",
        },
        StatusCode::NOT_FOUND => "账号服务暂不支持此功能，请稍后再试",
        StatusCode::BAD_REQUEST => match route {
            "profile" => "昵称无效，请检查后重试",
            "security/send-code" => match server_message {
                Some("暂只支持 QQ 邮箱和 Gmail 注册") => "暂只支持 QQ 邮箱和 Gmail",
                Some("请先绑定并验证邮箱，再设置或找回密码") => "请先绑定并验证邮箱，再设置密码",
                Some("密码验证码只能发送到当前绑定邮箱") => "验证码只能发送到当前绑定邮箱",
                Some("邮箱格式不正确") => "邮箱格式不正确",
                _ => "验证码请求无效，请检查邮箱和用途",
            },
            _ => match server_message {
                Some("当前密码不正确，请重试") => "验证失败：当前密码不正确，请重试",
                Some("验证码错误、已过期或已使用，请重新获取") => {
                    "验证失败：验证码错误、已过期或已使用，请重新获取"
                }
                Some("请输入 6 位邮箱验证码") => "验证失败：请输入 6 位邮箱验证码",
                Some("暂只支持 QQ 邮箱和 Gmail 注册") => "验证失败：暂只支持 QQ 邮箱和 Gmail",
                Some("请先绑定并验证邮箱，再设置或找回密码") => "验证失败：请先绑定并验证邮箱",
                _ => "验证失败，请检查当前密码或邮箱验证码",
            },
        },
        _ => "账号请求失败，请稍后再试",
    }
    .into()
}

async fn read_account_json(mut response: reqwest::Response) -> Result<Value, String> {
    if response
        .content_length()
        .is_some_and(|size| size > MAX_RESPONSE_BYTES as u64)
    {
        return Err("账号响应超过大小限制".into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "读取账号响应失败")? {
        if bytes.len() + chunk.len() > MAX_RESPONSE_BYTES {
            return Err("账号响应超过大小限制".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| "账号响应格式无效".into())
}

async fn get_profile(owner: &AccountAuthorization) -> Result<AccountProfile, String> {
    let response = owner.request(Method::GET, "profile", None).await?;
    let payload = read_account_json(response).await;
    owner.with_current(|_| {
        let profile: ProfilePayload =
            serde_json::from_value(payload?).map_err(|_| "无法解析个人资料")?;
        owner.validate_account(&profile.account)?;
        Ok(AccountProfile {
            api_env: owner.scope.env.clone(),
            account: profile.account,
            providers: profile.providers,
            email_verified: profile.email_verified,
            has_password: profile.has_password,
            reauthentication_required: profile.reauthentication_required,
        })
    })
}

async fn update_profile(
    owner: &AccountAuthorization,
    display_name: String,
    publish: impl FnOnce(PublicSession),
) -> Result<PublicSession, String> {
    let response = owner
        .request(
            Method::PATCH,
            "profile",
            Some(&json!({"displayName": display_name})),
        )
        .await?;
    let payload = read_account_json(response).await;
    owner.with_current(|mut stored| {
        let profile: AccountPayload =
            serde_json::from_value(payload?).map_err(|_| "无法解析个人资料更新结果")?;
        owner.validate_account(&profile.account)?;
        stored.account = profile.account;
        save_stored(&owner.scope, &stored)?;
        let public = stored.public();
        publish(public.clone());
        Ok(public)
    })
}

async fn send_account_code(
    owner: &AccountAuthorization,
    body: Value,
) -> Result<AccountCodeResult, String> {
    let response = owner
        .request(Method::POST, "security/send-code", Some(&body))
        .await?;
    let payload = read_account_json(response).await;
    owner.with_current(|_| {
        let result: AccountCodeResult =
            serde_json::from_value(payload?).map_err(|_| "无法解析验证码发送结果")?;
        if !result.ok || result.expires_in == 0 {
            return Err("验证码发送结果无效，请稍后重试".into());
        }
        Ok(result)
    })
}

async fn change_security(
    owner: &AccountAuthorization,
    route: &str,
    body: Value,
    publish: impl FnOnce(PublicSession),
) -> Result<PublicSession, String> {
    let response = owner.request(Method::POST, route, Some(&body)).await?;
    let payload = read_account_json(response).await;
    let unused_token = payload
        .as_ref()
        .ok()
        .and_then(|value| value.get("token"))
        .and_then(Value::as_str)
        .filter(|value| super::valid_token(value) && *value != owner.token)
        .map(str::to_string);
    let result = owner.with_current(|mut stored| {
        let wire: Session =
            serde_json::from_value(payload?).map_err(|_| "无法解析账号安全更新结果")?;
        owner.validate_account(&wire.account)?;
        if wire.token == owner.token {
            return Err("账号安全响应未更新会话，请重新操作".into());
        }
        stored.token = wire.token;
        stored.expires_at = wire.expires_at;
        stored.account = wire.account;
        save_stored(&owner.scope, &stored)?;
        let public = stored.public();
        publish(public.clone());
        Ok(public)
    });
    if result.is_err() {
        if let Some(token) = unused_token {
            revoke_unstored_session(owner.scope.clone(), token);
        }
    }
    result
}

fn display_name_input(display_name: String) -> Result<String, String> {
    let display_name = display_name.trim().to_string();
    if display_name.is_empty() || display_name.chars().count() > 50 {
        return Err("昵称不能为空，且不能超过 50 个字符".into());
    }
    if display_name.chars().any(char::is_control) {
        return Err("昵称不能包含控制字符".into());
    }
    Ok(display_name)
}

fn validate_operation_id(operation_id: &str) -> Result<(), String> {
    if operation_id.is_empty()
        || operation_id.len() > 128
        || operation_id.chars().any(char::is_control)
    {
        return Err("账号操作标识无效，请重新打开个人资料".into());
    }
    Ok(())
}

fn email_input(email: String) -> Result<String, String> {
    let email = email.trim().to_string();
    if email.is_empty() || email.len() > 254 || email.chars().any(char::is_control) {
        return Err("请输入有效邮箱".into());
    }
    Ok(email)
}

fn code_input(code: String) -> Result<String, String> {
    let code = code.trim().to_string();
    if code.len() != 6 || !code.bytes().all(|character| character.is_ascii_digit()) {
        return Err("请输入六位邮箱验证码".into());
    }
    Ok(code)
}

fn account_code_body(purpose: String, email: Option<String>) -> Result<Value, String> {
    match purpose.as_str() {
        "email_bind" => Ok(json!({
            "purpose": purpose,
            "email": email_input(email.ok_or("请输入待绑定的邮箱")?)?,
        })),
        "password_set" => Ok(json!({"purpose": purpose})),
        _ => Err("不支持的账号验证码用途".into()),
    }
}

fn bind_email_body(
    email: String,
    code: String,
    current_password: Option<String>,
) -> Result<Value, String> {
    let mut body = json!({"email": email_input(email)?, "code": code_input(code)?});
    if let Some(password) = current_password.filter(|value| !value.is_empty()) {
        body["currentPassword"] = Value::String(password);
    }
    Ok(body)
}

fn password_body(
    password: String,
    current_password: Option<String>,
    code: Option<String>,
) -> Result<Value, String> {
    if password.chars().count() < 8 || password.len() > 72 {
        return Err("密码至少需要 8 个字符，且不能超过 72 字节".into());
    }
    let mut body = json!({"password": password});
    if let Some(password) = current_password.filter(|value| !value.is_empty()) {
        body["currentPassword"] = Value::String(password);
    }
    if let Some(code) = code.filter(|value| !value.trim().is_empty()) {
        body["code"] = Value::String(code_input(code)?);
    }
    if body.get("currentPassword").is_none() && body.get("code").is_none() {
        return Err("请输入当前密码或绑定邮箱验证码".into());
    }
    Ok(body)
}

async fn authorize_account(
    app: &AppHandle,
    operation_id: Option<String>,
) -> Result<(AccountAuthorization, tokio::sync::MutexGuard<'static, ()>), String> {
    let scope = Scope::current();
    let owner = match AccountAuthorization::capture(scope.clone(), operation_id) {
        Ok(owner) => owner,
        Err(error) => {
            emit_invalidation(app, &scope, &error);
            return Err(error);
        }
    };
    let guard = AUTH_LOCK.lock().await;
    if let Err(error) = cleanup_legacy().and_then(|_| owner.with_current(|_| Ok(()))) {
        emit_invalidation(app, &scope, &error);
        return Err(error);
    }
    Ok((owner, guard))
}

fn account_result<Output>(
    app: &AppHandle,
    owner: &AccountAuthorization,
    result: Result<Output, String>,
) -> Result<Output, String> {
    if let Err(error) = &result {
        emit_invalidation(app, &owner.scope, error);
    }
    result
}

#[tauri::command]
pub async fn auth_get_profile(app: AppHandle) -> Result<AccountProfile, String> {
    let (owner, _guard) = authorize_account(&app, None).await?;
    let result = get_profile(&owner).await;
    account_result(&app, &owner, result)
}

#[tauri::command]
pub async fn auth_update_profile(
    app: AppHandle,
    display_name: String,
    operation_id: String,
) -> Result<PublicSession, String> {
    let display_name = display_name_input(display_name)?;
    let (owner, _guard) = authorize_account(&app, Some(operation_id)).await?;
    let result = update_profile(&owner, display_name, |public| {
        emit_session(&app, &owner.scope, Some(public));
    })
    .await;
    account_result(&app, &owner, result)
}

#[tauri::command]
pub async fn auth_send_account_code(
    app: AppHandle,
    purpose: String,
    email: Option<String>,
    operation_id: String,
) -> Result<AccountCodeResult, String> {
    let body = account_code_body(purpose, email)?;
    let (owner, _guard) = authorize_account(&app, Some(operation_id)).await?;
    let result = send_account_code(&owner, body).await;
    account_result(&app, &owner, result)
}

#[tauri::command]
pub async fn auth_bind_email(
    app: AppHandle,
    email: String,
    code: String,
    current_password: Option<String>,
    operation_id: String,
) -> Result<PublicSession, String> {
    let body = bind_email_body(email, code, current_password)?;
    let (owner, _guard) = authorize_account(&app, Some(operation_id)).await?;
    let previous_email = super::load_stored(&owner.scope)
        .ok()
        .flatten()
        .map(|s| s.account.email)
        .unwrap_or_default();
    let result = change_security(&owner, "email/bind", body, |public| {
        emit_session(&app, &owner.scope, Some(public));
    })
    .await;
    if let Ok(ref public) = result {
        super::sync_saved_login_after_email_change(
            &owner.scope,
            &previous_email,
            &public.account.email,
        );
    }
    account_result(&app, &owner, result)
}

#[tauri::command]
pub async fn auth_set_password(
    app: AppHandle,
    password: String,
    current_password: Option<String>,
    code: Option<String>,
    operation_id: String,
) -> Result<PublicSession, String> {
    let new_password = password.clone();
    let body = password_body(password, current_password, code)?;
    let (owner, _guard) = authorize_account(&app, Some(operation_id)).await?;
    let result = change_security(&owner, "password", body, |public| {
        emit_session(&app, &owner.scope, Some(public));
    })
    .await;
    if let Ok(ref public) = result {
        super::sync_saved_login_after_password_change(
            &owner.scope,
            &public.account.email,
            &new_password,
        );
    }
    account_result(&app, &owner, result)
}

#[tauri::command]
pub async fn auth_cancel_account_operation(operation_id: String) -> Result<(), String> {
    validate_operation_id(&operation_id)?;
    let mut intent = INTENT.lock().map_err(|_| "登录状态锁不可用".to_string())?;
    if intent.account_operation_id.as_deref() == Some(&operation_id) {
        intent.account_generation = intent.account_generation.wrapping_add(1);
        intent.account_operation_id = None;
    }
    if !intent.cancelled_account_operations.contains(&operation_id) {
        if intent.cancelled_account_operations.len() == MAX_CANCELLED_OPERATIONS {
            intent.cancelled_account_operations.pop_front();
        }
        intent.cancelled_account_operations.push_back(operation_id);
    }
    Ok(())
}

#[cfg(test)]
#[path = "account_tests.rs"]
mod tests;
