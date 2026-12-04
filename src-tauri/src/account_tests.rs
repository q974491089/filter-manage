use super::*;
use crate::auth::hardening_tests::{account, mock_server, stored, TestScope, INTENT_TEST_LOCK};
use crate::auth::{begin_intent, clear_stored, intent_generation, load_stored, SessionEvent};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::time::{Duration, Instant};

fn active_scope(base: &str) -> TestScope {
    let mut scope = TestScope::new(base);
    scope.0.env = Scope::current().env;
    scope
}

fn authorization(scope: &Scope, operation_id: &str) -> AccountAuthorization {
    AccountAuthorization::capture(scope.clone(), Some(operation_id.into())).unwrap()
}

fn private_session(id: &str, token: &str) -> Value {
    json!({
        "token": token,
        "expiresAt": "2099-02-01T00:00:00Z",
        "account": account(id),
    })
}

fn assert_public(payload: &Value, secrets: &[&str]) {
    let encoded = serde_json::to_string(payload).unwrap();
    for secret in secrets {
        assert!(
            !encoded.contains(secret),
            "private credential in public payload"
        );
    }
    for field in [
        "token",
        "password",
        "currentPassword",
        "code",
        "contributorId",
    ] {
        assert!(
            payload.get(field).is_none(),
            "private field in public payload"
        );
    }
}

struct ControlledServer {
    base: String,
    received: tokio::sync::oneshot::Receiver<()>,
    release: std::sync::mpsc::Sender<()>,
    server: std::thread::JoinHandle<Vec<(String, Value)>>,
}

fn bounded_accept(listener: &TcpListener) -> TcpStream {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        match listener.accept() {
            Ok((stream, _)) => {
                stream.set_nonblocking(false).unwrap();
                return stream;
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                assert!(
                    Instant::now() < deadline,
                    "expected native request did not arrive"
                );
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(_) => panic!("mock listener failed"),
        }
    }
}

fn read_request(stream: &mut TcpStream) -> (String, Value, String) {
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let mut bytes = Vec::new();
    let mut chunk = [0u8; 4096];
    let (header_end, body_size) = loop {
        let size = stream.read(&mut chunk).unwrap();
        assert!(size > 0);
        bytes.extend_from_slice(&chunk[..size]);
        assert!(bytes.len() < 16 * 1024, "mock request too large");
        if let Some(offset) = bytes.windows(4).position(|value| value == b"\r\n\r\n") {
            let headers = String::from_utf8_lossy(&bytes[..offset]);
            let body_size = headers
                .lines()
                .find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    name.eq_ignore_ascii_case("content-length")
                        .then(|| value.trim().parse::<usize>().unwrap())
                })
                .unwrap_or(0);
            break (offset + 4, body_size);
        }
    };
    while bytes.len() < header_end + body_size {
        let size = stream.read(&mut chunk).unwrap();
        assert!(size > 0);
        bytes.extend_from_slice(&chunk[..size]);
    }
    let headers = String::from_utf8_lossy(&bytes[..header_end]);
    let bearer = headers
        .lines()
        .find_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.eq_ignore_ascii_case("authorization")
                .then(|| value.trim().to_string())
        })
        .unwrap();
    let body = if body_size == 0 {
        Value::Null
    } else {
        serde_json::from_slice(&bytes[header_end..header_end + body_size]).unwrap()
    };
    (headers.lines().next().unwrap().to_string(), body, bearer)
}

fn write_reply(stream: &mut TcpStream, status: u16, body: Value) {
    let bytes = serde_json::to_vec(&body).unwrap();
    stream.write_all(format!(
        "HTTP/1.1 {status} test\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", bytes.len(),
    ).as_bytes()).unwrap();
    stream.write_all(&bytes).unwrap();
}

fn controlled_server(reply: (u16, Value), revocation_token: Option<String>) -> ControlledServer {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    listener.set_nonblocking(true).unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let (received_sender, received) = tokio::sync::oneshot::channel();
    let (release, release_receiver) = std::sync::mpsc::channel();
    let server = std::thread::spawn(move || {
        let mut stream = bounded_accept(&listener);
        let (request, body, bearer) = read_request(&mut stream);
        assert!(bearer.starts_with("Bearer "));
        received_sender.send(()).unwrap();
        release_receiver
            .recv_timeout(Duration::from_secs(5))
            .unwrap();
        write_reply(&mut stream, reply.0, reply.1);
        drop(stream);
        let mut requests = vec![(request, body)];
        if let Some(token) = revocation_token {
            let mut stream = bounded_accept(&listener);
            let (request, body, bearer) = read_request(&mut stream);
            assert_eq!(request, "POST /api/market/auth/logout HTTP/1.1");
            assert!(
                bearer == format!("Bearer {token}"),
                "incorrect token revoked"
            );
            requests.push((request, body));
            write_reply(&mut stream, 200, json!({"ok": true}));
        }
        requests
    });
    ControlledServer {
        base,
        received,
        release,
        server,
    }
}

#[tokio::test(flavor = "current_thread")]
async fn profile_returns_only_public_security_state_for_the_captured_environment() {
    let _test_guard = INTENT_TEST_LOCK.lock().await;
    let token = "a".repeat(43);
    let mut response = json!({
        "account": account("profile-account"),
        "providers": ["email", "github"],
        "emailVerified": true,
        "hasPassword": false,
        "reauthenticationRequired": true,
        "token": token,
        "password": "synthetic-private-password",
        "apiEnv": "untrusted-environment",
    });
    response["account"]["password"] = json!("synthetic-private-password");
    let (base, server) = mock_server(vec![(200, response)]);
    let scope = active_scope(&base);
    save_stored(&scope.0, &stored(&scope.0, "profile-account")).unwrap();
    let owner = AccountAuthorization::capture(scope.0.clone(), None).unwrap();
    let _auth_guard = AUTH_LOCK.lock().await;
    let result = serde_json::to_value(get_profile(&owner).await.unwrap()).unwrap();
    assert_eq!(result["apiEnv"], scope.0.env);
    assert_eq!(result["providers"], json!(["email", "github"]));
    assert_eq!(result["emailVerified"], true);
    assert_eq!(result["hasPassword"], false);
    assert_eq!(result["reauthenticationRequired"], true);
    assert_public(&result, &[&token, "synthetic-private-password"]);
    assert_eq!(
        server.join().unwrap()[0].0,
        "GET /api/market/auth/profile HTTP/1.1"
    );
}

#[tokio::test(flavor = "current_thread")]
async fn nickname_update_preserves_private_token_expiry_and_contributor_before_publishing() {
    let _test_guard = INTENT_TEST_LOCK.lock().await;
    let mut updated = account("nickname-account");
    updated.display_name = "新昵称".into();
    let (base, server) = mock_server(vec![(200, json!({"account": updated, "token": "ignored"}))]);
    let scope = active_scope(&base);
    let mut original = stored(&scope.0, "nickname-account");
    original.contributor_bound = true;
    save_stored(&scope.0, &original).unwrap();
    let owner = authorization(&scope.0, "nickname-update");
    let _auth_guard = AUTH_LOCK.lock().await;
    let emitted = std::cell::RefCell::new(None);
    let result = update_profile(
        &owner,
        display_name_input(" 新昵称 ".into()).unwrap(),
        |public| {
            let persisted = load_stored(&scope.0).unwrap().unwrap();
            assert_eq!(persisted.account.display_name, "新昵称");
            assert_eq!(persisted.token, original.token);
            assert_eq!(persisted.expires_at, original.expires_at);
            assert_eq!(persisted.contributor_id, original.contributor_id);
            assert!(persisted.contributor_bound);
            emitted.replace(Some(serde_json::to_value(public).unwrap()));
        },
    )
    .await
    .unwrap();
    let public = serde_json::to_value(result).unwrap();
    assert_eq!(emitted.borrow().as_ref().unwrap(), &public);
    assert_public(&public, &[&original.token]);
    let requests = server.join().unwrap();
    assert_eq!(requests[0].0, "PATCH /api/market/auth/profile HTTP/1.1");
    assert_eq!(requests[0].1, json!({"displayName": "新昵称"}));
}

#[tokio::test(flavor = "current_thread")]
async fn profile_account_mismatch_never_overwrites_credentials_or_emits_success() {
    let _test_guard = INTENT_TEST_LOCK.lock().await;
    let (base, server) = mock_server(vec![(200, json!({"account": account("other-account")}))]);
    let scope = active_scope(&base);
    let original = stored(&scope.0, "original-account");
    save_stored(&scope.0, &original).unwrap();
    let owner = authorization(&scope.0, "mismatched-profile");
    let _auth_guard = AUTH_LOCK.lock().await;
    let published = std::cell::Cell::new(false);
    let result = update_profile(&owner, "nickname".into(), |_| published.set(true)).await;
    assert!(result.unwrap_err().contains("账号不匹配"));
    assert!(!published.get());
    let persisted = load_stored(&scope.0).unwrap().unwrap();
    assert_eq!(persisted.account.id, original.account.id);
    assert_eq!(persisted.token, original.token);
    server.join().unwrap();
}

#[tokio::test(flavor = "current_thread")]
async fn account_codes_use_scoped_purposes_and_never_forward_a_password_recipient_override() {
    let _test_guard = INTENT_TEST_LOCK.lock().await;
    let (base, server) = mock_server(vec![
        (
            202,
            json!({"ok": true, "expiresIn": 600, "token": "private-response-token"}),
        ),
        (202, json!({"ok": true, "expiresIn": 600})),
    ]);
    let scope = active_scope(&base);
    save_stored(&scope.0, &stored(&scope.0, "code-account")).unwrap();
    let _auth_guard = AUTH_LOCK.lock().await;
    let owner = authorization(&scope.0, "email-code");
    let body = account_code_body("email_bind".into(), Some(" new@example.com ".into())).unwrap();
    let result = serde_json::to_value(send_account_code(&owner, body).await.unwrap()).unwrap();
    assert_eq!(result, json!({"ok": true, "expiresIn": 600}));
    assert_public(&result, &["private-response-token"]);
    let owner = authorization(&scope.0, "password-code");
    let body = account_code_body("password_set".into(), Some("other@example.com".into())).unwrap();
    send_account_code(&owner, body).await.unwrap();
    let requests = server.join().unwrap();
    assert_eq!(
        requests[0].0,
        "POST /api/market/auth/security/send-code HTTP/1.1"
    );
    assert_eq!(
        requests[0].1,
        json!({"purpose": "email_bind", "email": "new@example.com"})
    );
    assert_eq!(requests[1].1, json!({"purpose": "password_set"}));
    assert!(account_code_body("register".into(), Some("new@example.com".into())).is_err());
}

#[tokio::test(flavor = "current_thread")]
async fn security_changes_rotate_native_credentials_and_publish_only_after_persistence() {
    let _test_guard = INTENT_TEST_LOCK.lock().await;
    let email_token = "b".repeat(43);
    let password_token = "c".repeat(43);
    let mut email_response = private_session("security-account", &email_token);
    email_response["account"]["email"] = json!("bound@example.com");
    let (base, server) = mock_server(vec![
        (200, email_response),
        (200, private_session("security-account", &password_token)),
    ]);
    let scope = active_scope(&base);
    let mut original = stored(&scope.0, "security-account");
    original.contributor_bound = true;
    save_stored(&scope.0, &original).unwrap();
    let _auth_guard = AUTH_LOCK.lock().await;
    let owner = authorization(&scope.0, "bind-email");
    let result = change_security(
        &owner,
        "email/bind",
        bind_email_body(
            "bound@example.com".into(),
            "123456".into(),
            Some("synthetic-old-password".into()),
        )
        .unwrap(),
        |public| {
            let persisted = load_stored(&scope.0).unwrap().unwrap();
            assert_eq!(persisted.token, email_token);
            assert_eq!(persisted.account.email, "bound@example.com");
            assert_eq!(persisted.contributor_id, original.contributor_id);
            assert!(persisted.contributor_bound);
            let event = serde_json::to_value(SessionEvent {
                api_env: scope.0.env.clone(),
                session: Some(public),
            })
            .unwrap();
            assert_public(
                &event["session"],
                &[
                    &original.token,
                    &email_token,
                    "synthetic-old-password",
                    "123456",
                ],
            );
        },
    )
    .await
    .unwrap();
    assert_eq!(result.expires_at, "2099-02-01T00:00:00Z");
    let owner = authorization(&scope.0, "set-password");
    let result = change_security(
        &owner,
        "password",
        password_body("synthetic-new-password".into(), None, Some("123456".into())).unwrap(),
        |public| {
            assert_eq!(
                load_stored(&scope.0).unwrap().unwrap().token,
                password_token
            );
            assert_public(
                &serde_json::to_value(public).unwrap(),
                &[&password_token, "synthetic-new-password", "123456"],
            );
        },
    )
    .await
    .unwrap();
    assert_eq!(result.account.id, "security-account");
    let requests = server.join().unwrap();
    assert_eq!(requests[0].0, "POST /api/market/auth/email/bind HTTP/1.1");
    assert_eq!(
        requests[0].1,
        json!({"email": "bound@example.com", "code": "123456", "currentPassword": "synthetic-old-password"})
    );
    assert_eq!(requests[1].0, "POST /api/market/auth/password HTTP/1.1");
    assert_eq!(
        requests[1].1,
        json!({"password": "synthetic-new-password", "code": "123456"})
    );
}

#[tokio::test(flavor = "current_thread")]
async fn security_errors_preserve_sessions_and_do_not_reflect_credentials() {
    let _test_guard = INTENT_TEST_LOCK.lock().await;
    let (base, server) = mock_server(vec![
        (
            400,
            json!({"message": format!("invalid password {}", "a".repeat(43))}),
        ),
        (
            403,
            json!({"message": "reauthentication_required", "token": "private-server-token"}),
        ),
        (409, json!({"message": "synthetic-private-password"})),
    ]);
    let scope = active_scope(&base);
    let original = stored(&scope.0, "error-account");
    save_stored(&scope.0, &original).unwrap();
    let _auth_guard = AUTH_LOCK.lock().await;
    for (operation, prefix) in [
        ("wrong-password", "验证失败"),
        ("reauthenticate", "reauthentication_required:"),
        ("email-taken", "conflict:"),
    ] {
        let owner = authorization(&scope.0, operation);
        let result = change_security(
            &owner,
            "email/bind",
            bind_email_body(
                "bound@example.com".into(),
                "123456".into(),
                Some("synthetic-private-password".into()),
            )
            .unwrap(),
            |_| panic!("failure must not publish success"),
        )
        .await;
        let error = result.unwrap_err();
        assert!(error.starts_with(prefix));
        assert!(!error.contains(&original.token));
        assert!(!error.contains("synthetic-private-password"));
        assert!(!error.contains("private-server-token"));
        assert_eq!(
            load_stored(&scope.0).unwrap().unwrap().token,
            original.token
        );
    }
    assert_eq!(server.join().unwrap().len(), 3);
}

#[tokio::test(flavor = "current_thread")]
async fn account_unauthorized_clears_only_its_environment() {
    let _test_guard = INTENT_TEST_LOCK.lock().await;
    let (base, server) = mock_server(vec![(401, json!({"message": "synthetic-secret"}))]);
    let scope = active_scope(&base);
    let mut other_scope = scope.0.clone();
    other_scope.env = if scope.0.env == "production" {
        "staging"
    } else {
        "production"
    }
    .into();
    save_stored(&scope.0, &stored(&scope.0, "expired-account")).unwrap();
    save_stored(&other_scope, &stored(&other_scope, "other-environment")).unwrap();
    let owner = authorization(&scope.0, "unauthorized");
    let _auth_guard = AUTH_LOCK.lock().await;
    assert!(get_profile(&owner)
        .await
        .unwrap_err()
        .starts_with("unauthorized:"));
    assert!(load_stored(&scope.0).unwrap().is_none());
    assert_eq!(
        load_stored(&other_scope).unwrap().unwrap().account.id,
        "other-environment"
    );
    clear_stored(&other_scope).unwrap();
    server.join().unwrap();
}

#[tokio::test(flavor = "current_thread")]
async fn cancellation_targets_only_the_selected_account_operation_and_never_login_or_oauth() {
    let _test_guard = INTENT_TEST_LOCK.lock().await;
    let scope = active_scope("http://127.0.0.1:1");
    save_stored(&scope.0, &stored(&scope.0, "cancel-account")).unwrap();
    let original_generation = intent_generation().unwrap();
    let old = authorization(&scope.0, "old-form");
    auth_cancel_account_operation("old-form".into())
        .await
        .unwrap();
    assert!(old
        .with_current(|_| Ok(()))
        .unwrap_err()
        .starts_with("cancelled:"));
    let new = authorization(&scope.0, "new-form");
    auth_cancel_account_operation("old-form".into())
        .await
        .unwrap();
    assert!(new.with_current(|_| Ok(())).is_ok());
    assert_eq!(intent_generation().unwrap(), original_generation);
    for login in ["new-form", "new-oauth"] {
        let generation = begin_intent(login.into()).unwrap();
        auth_cancel_account_operation(login.into()).await.unwrap();
        auth_cancel_account_operation("new-form".into())
            .await
            .unwrap();
        assert_eq!(intent_generation().unwrap(), generation);
        assert!(INTENT.lock().unwrap().account_operation_id.is_none());
    }
    let generation = begin_intent("active-oauth".into()).unwrap();
    let attempt = std::sync::Arc::new(crate::auth::OAuthAttempt {
        id: "active-oauth".into(),
        scope: scope.0.clone(),
        cancelled: std::sync::atomic::AtomicBool::new(false),
        generation,
        provider: "github".into(),
        link_owner: None,
    });
    *crate::auth::OAUTH.lock().unwrap() = Some(attempt.clone());
    auth_cancel_account_operation("active-oauth".into())
        .await
        .unwrap();
    assert!(!attempt.cancelled.load(std::sync::atomic::Ordering::Acquire));
    assert_eq!(intent_generation().unwrap(), generation);
    assert_eq!(
        crate::auth::OAUTH.lock().unwrap().take().unwrap().id,
        attempt.id
    );
    assert_eq!(
        load_stored(&scope.0).unwrap().unwrap().account.id,
        "cancel-account"
    );
}

#[tokio::test(flavor = "current_thread")]
async fn cancelling_before_native_start_prevents_a_late_ipc_operation() {
    let _test_guard = INTENT_TEST_LOCK.lock().await;
    let scope = active_scope("http://127.0.0.1:1");
    let original = stored(&scope.0, "pre-cancelled-account");
    save_stored(&scope.0, &original).unwrap();
    let generation = intent_generation().unwrap();
    auth_cancel_account_operation("cancel-before-native".into())
        .await
        .unwrap();
    let result =
        AccountAuthorization::capture(scope.0.clone(), Some("cancel-before-native".into()));
    assert!(result.err().unwrap().starts_with("cancelled:"));
    assert_eq!(intent_generation().unwrap(), generation);
    assert_eq!(
        load_stored(&scope.0).unwrap().unwrap().token,
        original.token
    );
}

#[tokio::test(flavor = "current_thread")]
async fn captured_account_and_token_must_match_after_waiting_for_the_auth_lock() {
    let _test_guard = INTENT_TEST_LOCK.lock().await;
    let scope = active_scope("http://127.0.0.1:1");
    let first = stored(&scope.0, "first-account");
    save_stored(&scope.0, &first).unwrap();
    let _auth_guard = AUTH_LOCK.lock().await;
    let owner = authorization(&scope.0, "queued-account-operation");
    save_stored(&scope.0, &stored(&scope.0, "second-account")).unwrap();
    assert!(owner
        .with_current(|_| Ok(()))
        .unwrap_err()
        .starts_with("cancelled:"));
    save_stored(&scope.0, &first).unwrap();
    let owner = authorization(&scope.0, "queued-token-operation");
    let mut refreshed = first;
    refreshed.token = "b".repeat(43);
    save_stored(&scope.0, &refreshed).unwrap();
    assert!(owner
        .with_current(|_| Ok(()))
        .unwrap_err()
        .starts_with("cancelled:"));
    assert_eq!(
        load_stored(&scope.0).unwrap().unwrap().token,
        refreshed.token
    );
}

#[tokio::test(flavor = "current_thread")]
async fn logout_and_environment_round_trip_reject_old_account_work_without_writing() {
    let _test_guard = INTENT_TEST_LOCK.lock().await;
    let scope = active_scope("http://127.0.0.1:1");
    let original = stored(&scope.0, "environment-account");
    save_stored(&scope.0, &original).unwrap();
    let owner = authorization(&scope.0, "environment-form");
    crate::auth::invalidate_environment_intent().unwrap();
    crate::auth::invalidate_environment_intent().unwrap();
    assert!(owner
        .with_current::<()>(|_| panic!("stale operation committed"))
        .unwrap_err()
        .starts_with("cancelled:"));
    assert_eq!(
        load_stored(&scope.0).unwrap().unwrap().token,
        original.token
    );
    let owner = authorization(&scope.0, "logout-form");
    begin_intent("synthetic-logout".into()).unwrap();
    clear_stored(&scope.0).unwrap();
    assert!(owner
        .with_current::<()>(|_| panic!("logged out operation committed"))
        .unwrap_err()
        .starts_with("cancelled:"));
    assert!(load_stored(&scope.0).unwrap().is_none());
}

#[tokio::test(flavor = "current_thread")]
async fn stale_security_responses_revoke_new_tokens_after_cancel_logout_environment_or_account_change(
) {
    let _test_guard = INTENT_TEST_LOCK.lock().await;
    for reason in ["close-form", "logout", "environment", "account-switch"] {
        let token = "b".repeat(43);
        let ControlledServer {
            base,
            received,
            release,
            server,
        } = controlled_server(
            (200, private_session("original-account", &token)),
            Some(token.clone()),
        );
        let scope = active_scope(&base);
        let original = stored(&scope.0, "original-account");
        save_stored(&scope.0, &original).unwrap();
        let operation_id = format!("stale-security-{reason}");
        let owner = authorization(&scope.0, &operation_id);
        let _auth_guard = AUTH_LOCK.lock().await;
        let pending = change_security(
            &owner,
            "password",
            password_body(
                "synthetic-new-password".into(),
                Some("synthetic-old-password".into()),
                None,
            )
            .unwrap(),
            |_| panic!("stale security result published"),
        );
        let invalidation = async {
            received.await.unwrap();
            match reason {
                "close-form" => {
                    auth_cancel_account_operation(operation_id).await.unwrap();
                    authorization(&scope.0, "reopened-form");
                }
                "logout" => {
                    begin_intent("synthetic-logout".into()).unwrap();
                    clear_stored(&scope.0).unwrap();
                }
                "environment" => {
                    crate::auth::invalidate_environment_intent().unwrap();
                    crate::auth::invalidate_environment_intent().unwrap();
                }
                "account-switch" => {
                    begin_intent("synthetic-new-login".into()).unwrap();
                    let mut next = stored(&scope.0, "new-account");
                    next.token = "c".repeat(43);
                    save_stored(&scope.0, &next).unwrap();
                }
                _ => unreachable!(),
            }
            release.send(()).unwrap();
        };
        let (result, ()) = tokio::join!(pending, invalidation);
        let error = result.unwrap_err();
        assert!(error.starts_with("cancelled:"));
        assert!(!error.contains(&token));
        let current = load_stored(&scope.0).unwrap();
        match reason {
            "logout" => assert!(current.is_none()),
            "account-switch" => {
                let current = current.unwrap();
                assert_eq!(current.account.id, "new-account");
                assert_eq!(current.token, "c".repeat(43));
            }
            _ => assert_eq!(current.unwrap().token, original.token),
        }
        assert_eq!(server.join().unwrap().len(), 2);
    }
}

#[tokio::test(flavor = "current_thread")]
async fn invalid_security_payloads_and_windows_credential_save_failures_revoke_unused_tokens() {
    let _test_guard = INTENT_TEST_LOCK.lock().await;
    for failure in ["wrong-account", "malformed-session", "credential-save"] {
        let token = "b".repeat(43);
        let mut reply = private_session("original-account", &token);
        match failure {
            "wrong-account" => reply["account"] = json!(account("different-account")),
            "malformed-session" => {
                reply.as_object_mut().unwrap().remove("expiresAt");
            }
            "credential-save" => reply["account"]["displayName"] = json!("large".repeat(1000)),
            _ => unreachable!(),
        }
        let ControlledServer {
            base,
            received,
            release,
            server,
        } = controlled_server((200, reply), Some(token.clone()));
        let scope = active_scope(&base);
        let original = stored(&scope.0, "original-account");
        save_stored(&scope.0, &original).unwrap();
        let owner = authorization(&scope.0, failure);
        let _auth_guard = AUTH_LOCK.lock().await;
        let pending = change_security(
            &owner,
            "email/bind",
            bind_email_body("bound@example.com".into(), "123456".into(), None).unwrap(),
            |_| panic!("invalid security result published"),
        );
        let delivery = async {
            received.await.unwrap();
            release.send(()).unwrap();
        };
        let (result, ()) = tokio::join!(pending, delivery);
        let error = result.unwrap_err();
        let expected = match failure {
            "wrong-account" => "账号响应与当前登录账号不匹配",
            "malformed-session" => "无法解析账号安全更新结果",
            "credential-save" => "保存登录凭据失败",
            _ => unreachable!(),
        };
        assert!(error.starts_with(expected));
        assert!(!error.contains(&token));
        assert_eq!(
            load_stored(&scope.0).unwrap().unwrap().token,
            original.token
        );
        assert_eq!(server.join().unwrap().len(), 2);
    }
}

#[tokio::test(flavor = "current_thread")]
async fn an_old_unauthorized_response_cannot_clear_a_new_login() {
    let _test_guard = INTENT_TEST_LOCK.lock().await;
    let ControlledServer {
        base,
        received,
        release,
        server,
    } = controlled_server(
        (401, json!({"message": "synthetic-private-password"})),
        None,
    );
    let scope = active_scope(&base);
    save_stored(&scope.0, &stored(&scope.0, "old-account")).unwrap();
    let owner = authorization(&scope.0, "old-profile-read");
    let _auth_guard = AUTH_LOCK.lock().await;
    let pending = get_profile(&owner);
    let new_login = async {
        received.await.unwrap();
        begin_intent("new-account-login".into()).unwrap();
        save_stored(&scope.0, &stored(&scope.0, "new-account")).unwrap();
        release.send(()).unwrap();
    };
    let (result, ()) = tokio::join!(pending, new_login);
    assert!(result.unwrap_err().starts_with("cancelled:"));
    assert_eq!(
        load_stored(&scope.0).unwrap().unwrap().account.id,
        "new-account"
    );
    assert_eq!(server.join().unwrap().len(), 1);
}

#[test]
fn account_input_rejects_multibyte_passwords_shorter_than_eight_characters() {
    let expected_error = "密码至少需要 8 个字符，且不能超过 72 字节";
    for password in [
        "中文密码".to_string(),
        "密".repeat(7),
        "🔒".repeat(7),
        "ab密🔒".to_string(),
    ] {
        assert!((8..=72).contains(&password.len()));
        assert!(password.chars().count() < 8);
        let result = password_body(password, None, Some("123456".into()));
        assert!(
            result.is_err(),
            "password below eight Unicode characters accepted"
        );
        assert_eq!(result.unwrap_err(), expected_error);
    }
    for password in [
        "12345678".to_string(),
        "密".repeat(8),
        "🔒".repeat(8),
        "密".repeat(24),
        "🔒".repeat(18),
    ] {
        assert!(password_body(password, None, Some("123456".into())).is_ok());
    }
    for password in ["a".repeat(73), "密".repeat(25), "🔒".repeat(19)] {
        assert_eq!(
            password_body(password, None, Some("123456".into())).unwrap_err(),
            expected_error
        );
    }
}

#[test]
fn account_input_rejects_unicode_control_characters_in_display_names() {
    for code_point in (0u32..=0x1f).chain(0x7f..=0x9f) {
        let control_character = char::from_u32(code_point).unwrap();
        let result = display_name_input(format!("昵称{control_character}测试"));
        assert!(
            result.is_err(),
            "Unicode control character U+{code_point:04X} accepted"
        );
        assert_eq!(result.unwrap_err(), "昵称不能包含控制字符");
    }
    assert_eq!(display_name_input("\n 昵称 \t".into()).unwrap(), "昵称");
    for display_name in ["昵称\u{200d}测试", "昵称\u{2028}测试"] {
        assert_eq!(
            display_name_input(display_name.into()).unwrap(),
            display_name
        );
    }
}

#[test]
fn account_inputs_enforce_unicode_nickname_and_byte_password_limits_without_echoing_secrets() {
    assert_eq!(display_name_input(" 昵称 ".into()).unwrap(), "昵称");
    assert!(display_name_input("名".repeat(50)).is_ok());
    assert!(display_name_input("名".repeat(51)).is_err());
    assert!(display_name_input("   ".into()).is_err());
    assert!(password_body("密".repeat(24), None, Some("123456".into())).is_ok());
    assert!(password_body("密".repeat(25), None, Some("123456".into())).is_err());
    assert!(password_body("short".into(), None, Some("123456".into())).is_err());
    assert!(password_body("long-enough".into(), None, None).is_err());
    assert_eq!(
        password_body("long-enough".into(), Some("old-password".into()), None).unwrap(),
        json!({"password": "long-enough", "currentPassword": "old-password"})
    );
    assert!(code_input("１２３４５６".into()).is_err());
    assert!(!code_input("synthetic-private-code".into())
        .unwrap_err()
        .contains("synthetic-private-code"));
}

#[test]
fn account_routes_are_unavailable_to_the_webview_json_proxy() {
    let scope = TestScope::new("https://example.com");
    for (method, route) in [
        ("GET", "profile"),
        ("PATCH", "profile"),
        ("POST", "security/send-code"),
        ("POST", "email/bind"),
        ("POST", "password"),
    ] {
        assert!(
            crate::auth::market_url(&scope.0, method, &format!("/api/market/auth/{route}"))
                .is_err()
        );
    }
}

#[test]
fn account_status_error_maps_known_codes_without_echoing_untrusted_text() {
    assert_eq!(
        account_status_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "security/send-code",
            Some("not_configured"),
            Some("secret-smtp-host")
        ),
        "邮件验证码服务暂未开放，请稍后再试"
    );
    assert_eq!(
        account_status_error(
            StatusCode::BAD_GATEWAY,
            "security/send-code",
            Some("email_delivery_failed"),
            Some("internal-detail")
        ),
        "验证码发送失败，请稍后再试"
    );
    assert_eq!(
        account_status_error(
            StatusCode::BAD_REQUEST,
            "security/send-code",
            Some("validation_failed"),
            Some("暂只支持 QQ 邮箱和 Gmail 注册")
        ),
        "暂只支持 QQ 邮箱和 Gmail"
    );
    assert_eq!(
        account_status_error(
            StatusCode::BAD_REQUEST,
            "password",
            Some("validation_failed"),
            Some("当前密码不正确，请重试")
        ),
        "验证失败：当前密码不正确，请重试"
    );
    let fallback = account_status_error(
        StatusCode::BAD_REQUEST,
        "password",
        Some("validation_failed"),
        Some("untrusted-secret-leak"),
    );
    assert!(fallback.starts_with("验证失败"));
    assert!(!fallback.contains("untrusted-secret-leak"));
}
