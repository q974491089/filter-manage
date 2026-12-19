use super::*;
pub(super) static INTENT_TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[tokio::test(flavor = "current_thread")]
async fn oauth_link_rejects_changed_owners_and_foreign_completion_sessions() {
    let _guard = INTENT_TEST_LOCK.lock().await;
    let scope = TestScope::new("https://example.com");
    let owner = stored(&scope.0, "original-account");
    save_stored(&scope.0, &owner).unwrap();
    let attempt = OAuthAttempt {
        id: "synthetic-link".into(),
        scope: scope.0.clone(),
        cancelled: AtomicBool::new(false),
        generation: intent_generation().unwrap(),
        provider: "github".into(),
        link_owner: Some(owner.clone()),
    };
    validate_oauth_owner(&attempt).unwrap();
    let mut wire = Session {
        token: "b".repeat(43),
        expires_at: owner.expires_at.clone(),
        account: owner.account.clone(),
    };
    validate_oauth_link_result(&attempt, &wire).unwrap();
    wire.account = account("foreign-account");
    assert!(validate_oauth_link_result(&attempt, &wire).is_err());
    wire.account = owner.account.clone();
    wire.token = owner.token.clone();
    assert!(validate_oauth_link_result(&attempt, &wire).is_err());
    save_stored(&scope.0, &stored(&scope.0, "another-account")).unwrap();
    assert!(validate_oauth_owner(&attempt)
        .unwrap_err()
        .starts_with("cancelled:"));
    save_stored(&scope.0, &owner).unwrap();
    let mut rotated = owner.clone();
    rotated.token = "c".repeat(43);
    save_stored(&scope.0, &rotated).unwrap();
    assert!(validate_oauth_owner(&attempt).is_err());
    for provider in ["github", "linuxdo", "linuxsb"] {
        validate_oauth_provider(provider).unwrap();
    }
    for provider in ["email", "../github", "https://example.com", "__proto__"] {
        assert!(validate_oauth_provider(provider).is_err());
    }
}

#[tokio::test(flavor = "current_thread")]
async fn cloud_sync_cannot_commit_after_logout_or_account_switch() {
    let _guard = INTENT_TEST_LOCK.lock().await;
    let mut scope = TestScope::new("http://127.0.0.1:1");
    scope.0.env = Scope::current().env;
    let first = stored(&scope.0, "1");
    save_stored(&scope.0, &first).unwrap();
    let owner = SyncAuthorization {
        scope: scope.0.clone(),
        account_id: "1".into(),
        generation: intent_generation().unwrap(),
    };
    assert_eq!(owner.with_current(|| Ok(42)).unwrap(), 42);
    save_stored(&scope.0, &stored(&scope.0, "2")).unwrap();
    let committed = std::cell::Cell::new(false);
    assert!(owner
        .with_current(|| {
            committed.set(true);
            Ok(())
        })
        .unwrap_err()
        .starts_with("cancelled:"));
    assert!(!committed.get());
    save_stored(&scope.0, &first).unwrap();
    begin_intent("synthetic-logout".into()).unwrap();
    assert!(owner
        .with_current(|| {
            committed.set(true);
            Ok(())
        })
        .unwrap_err()
        .starts_with("cancelled:"));
    assert!(!committed.get());
}

pub(super) struct TestScope(pub(super) Scope);
impl TestScope {
    pub(super) fn new(base: &str) -> Self {
        Self::with_backups(base, Vec::new())
    }
    pub(super) fn with_backups(base: &str, backup_bases: Vec<String>) -> Self {
        Self(Scope {
            env: "production".into(),
            base: base.into(),
            backup_bases,
            service: format!("filter-manage-auth-test-{}", uuid::Uuid::new_v4()),
        })
    }
    fn staging(&self) -> Scope {
        let mut scope = self.0.clone();
        scope.env = "staging".into();
        scope
    }
}
impl Drop for TestScope {
    fn drop(&mut self) {
        let _ = clear_stored(&self.0);
        let _ = clear_stored(&self.staging());
        let _ = clear_saved_login(&self.0);
        let _ = clear_saved_login(&self.staging());
    }
}
pub(super) fn account(id: &str) -> Account {
    Account {
        id: id.into(),
        display_name: "synthetic".into(),
        email: "synthetic@example.com".into(),
        status: "ACTIVE".into(),
        created_at: "2026-01-01T00:00:00Z".into(),
        updated_at: "2026-01-01T00:00:00Z".into(),
    }
}
pub(super) fn stored(scope: &Scope, id: &str) -> StoredSession {
    StoredSession {
        api_env: scope.env.clone(),
        token: "a".repeat(43),
        expires_at: "2099-01-01T00:00:00Z".into(),
        account: account(id),
        contributor_id: uuid::Uuid::new_v4().to_string(),
        contributor_bound: false,
    }
}
pub(super) fn mock_server(
    replies: Vec<(u16, Value)>,
) -> (String, std::thread::JoinHandle<Vec<(String, Value)>>) {
    mock_server_auth(replies, true)
}
fn mock_server_auth(
    replies: Vec<(u16, Value)>,
    expected_bearer: bool,
) -> (String, std::thread::JoinHandle<Vec<(String, Value)>>) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let thread = std::thread::spawn(move || {
        let mut requests = Vec::new();
        for (status, body) in replies {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut raw = Vec::new();
            let mut chunk = [0u8; 4096];
            let (header_end, content_length) = loop {
                let count = stream.read(&mut chunk).unwrap();
                assert!(count > 0);
                raw.extend_from_slice(&chunk[..count]);
                if let Some(end) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                    let headers = String::from_utf8_lossy(&raw[..end]);
                    let length = headers
                        .lines()
                        .find_map(|line| {
                            line.to_ascii_lowercase()
                                .strip_prefix("content-length:")
                                .map(|n| n.trim().parse::<usize>().unwrap())
                        })
                        .unwrap_or(0);
                    break (end + 4, length);
                }
            };
            while raw.len() < header_end + content_length {
                let count = stream.read(&mut chunk).unwrap();
                assert!(count > 0);
                raw.extend_from_slice(&chunk[..count]);
            }
            let headers = String::from_utf8_lossy(&raw[..header_end]).to_string();
            assert_eq!(
                headers
                    .to_ascii_lowercase()
                    .contains("authorization: bearer "),
                expected_bearer,
                "unexpected authentication header state"
            );
            let payload = if content_length > 0 {
                serde_json::from_slice(&raw[header_end..header_end + content_length]).unwrap()
            } else {
                Value::Null
            };
            requests.push((headers.lines().next().unwrap().to_string(), payload));
            let body = serde_json::to_vec(&body).unwrap();
            stream.write_all(format!("HTTP/1.1 {status} test\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).as_bytes()).unwrap();
            stream.write_all(&body).unwrap();
        }
        requests
    });
    (base, thread)
}
#[test]
fn credentials_survive_a_new_entry() {
    let service = format!("filter-manage-auth-test-{}", uuid::Uuid::new_v4());
    let first = keyring::Entry::new(&service, "production").unwrap();
    first.set_secret(b"synthetic-test-secret").unwrap();
    let restored = keyring::Entry::new(&service, "production")
        .unwrap()
        .get_secret();
    let _ = first.delete_credential();
    assert_eq!(restored.unwrap(), b"synthetic-test-secret");
}
#[test]
fn oauth_rejects_a_ticket_on_the_wrong_path() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let mut writer = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    writer
        .write_all(
            b"GET /wrong?ticket=abcdefghijklmnopqrstuvwabcdefghijklmnopqrst HTTP/1.1\r\n\r\n",
        )
        .unwrap();
    let (mut reader, _) = listener.accept().unwrap();
    assert!(read_ticket(
        &mut reader,
        &AtomicBool::new(false),
        Instant::now() + LISTEN_TIMEOUT
    )
    .is_none());
}

#[test]
fn public_snapshots_and_events_never_serialize_credentials() {
    let scope = TestScope::new("https://example.com");
    let private = stored(&scope.0, "account-a");
    let event = SessionEvent {
        api_env: scope.0.env.clone(),
        session: Some(private.public()),
    };
    let payload = serde_json::to_value(event).unwrap();
    assert!(payload["session"].get("token").is_none());
    assert!(payload["session"].get("contributorId").is_none());
    assert!(!serde_json::to_string(&payload)
        .unwrap()
        .contains(&private.token));
}

#[test]
fn secure_sessions_are_isolated_by_environment_and_restore_expiry() {
    let scope = TestScope::new("https://example.com");
    save_stored(&scope.0, &stored(&scope.0, "production-account")).unwrap();
    let staging = scope.staging();
    save_stored(&staging, &stored(&staging, "staging-account")).unwrap();
    assert_eq!(
        load_stored(&scope.0).unwrap().unwrap().account.id,
        "production-account"
    );
    let restored = load_stored(&staging).unwrap().unwrap();
    assert_eq!(restored.account.id, "staging-account");
    assert_eq!(restored.expires_at, "2099-01-01T00:00:00Z");
    clear_stored(&scope.0).unwrap();
    assert!(load_stored(&staging).unwrap().is_some());
}

#[test]
fn expired_and_banned_secure_snapshots_are_not_restored() {
    let scope = TestScope::new("https://example.com");
    for (expiry, status) in [
        ("2000-01-01T00:00:00Z", "ACTIVE"),
        ("2099-01-01T00:00:00Z", "BANNED"),
        ("invalid", "ACTIVE"),
    ] {
        let mut private = stored(&scope.0, "account-a");
        private.expires_at = expiry.into();
        private.account.status = status.into();
        scope
            .0
            .entry()
            .unwrap()
            .set_secret(&serde_json::to_vec(&private).unwrap())
            .unwrap();
        assert!(usable_stored(&scope.0).unwrap().is_none());
        assert!(load_stored(&scope.0).unwrap().is_none());
    }
}

#[test]
fn refresh_preserves_account_contributor_and_account_switch_replaces_it() {
    let scope = TestScope::new("https://example.com");
    let original = stored(&scope.0, "account-a");
    save_stored(&scope.0, &original).unwrap();
    store_wire(
        &scope.0,
        Session {
            token: "b".repeat(43),
            expires_at: original.expires_at.clone(),
            account: account("account-a"),
        },
    )
    .unwrap();
    assert_eq!(
        load_stored(&scope.0).unwrap().unwrap().contributor_id,
        original.contributor_id
    );
    store_wire(
        &scope.0,
        Session {
            token: "c".repeat(43),
            expires_at: original.expires_at,
            account: account("account-b"),
        },
    )
    .unwrap();
    let switched = load_stored(&scope.0).unwrap().unwrap();
    assert_ne!(switched.contributor_id, original.contributor_id);
    assert!(!switched.contributor_bound);
}

#[test]
fn legacy_cache_cleanup_removes_only_the_supplied_file() {
    let directory =
        std::env::temp_dir().join(format!("filter-auth-cache-test-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&directory).unwrap();
    let file = directory.join(LEGACY_CACHE);
    std::fs::write(&file, b"synthetic legacy value").unwrap();
    remove_legacy_cache(&file).unwrap();
    assert!(!file.exists());
    remove_legacy_cache(&file).unwrap();
    std::fs::remove_dir(directory).unwrap();
}

#[test]
fn market_proxy_rejects_other_origins_methods_paths_and_queries() {
    let scope = TestScope::new("https://example.com");
    for (method, path) in [
        ("GET", "https://evil.example/api/market/submissions"),
        ("GET", "//evil.example/api/market/submissions"),
        ("GET", "/api/market/auth/session"),
        ("DELETE", "/api/market/submissions"),
        ("GET", "/api/market/submissions?token=secret"),
        ("POST", "/api/market/submissions?contributorId=bad"),
        ("GET", "/api/market/submissions#fragment"),
        ("GET", "/api/market/submissions\\..\\auth"),
    ] {
        assert!(
            market_url(&scope.0, method, path).is_err(),
            "unsafe route accepted"
        );
    }
    assert!(market_url(&scope.0, "GET", "/api/market/submissions").is_ok());
    assert!(market_url(&scope.0, "POST", "/api/market/submissions/token").is_ok());
}

#[tokio::test(flavor = "current_thread")]
async fn account_post_binds_then_overrides_anonymous_contributor() {
    let (base, server) = mock_server(vec![
        (200, json!({"status":"ok"})),
        (200, json!({"iccToken":"short-lived-upload"})),
    ]);
    let scope = TestScope::new(&base);
    let private = stored(&scope.0, "account-a");
    save_stored(&scope.0, &private).unwrap();
    let anonymous = uuid::Uuid::new_v4().to_string();
    let result = market_request(
        &scope.0,
        "POST".into(),
        "/api/market/submissions/token".into(),
        Some(json!({"contributorId":anonymous,"nickname":"old"})),
        Some(true),
    )
    .await
    .unwrap();
    assert_eq!(result["iccToken"], "short-lived-upload");
    let requests = server.join().unwrap();
    assert!(requests[0]
        .0
        .starts_with("POST /api/market/auth/bind-contributor "));
    assert_eq!(requests[0].1["contributorId"], private.contributor_id);
    assert_eq!(requests[1].1["contributorId"], private.contributor_id);
    assert_ne!(requests[1].1["contributorId"], anonymous);
    assert!(load_stored(&scope.0).unwrap().unwrap().contributor_bound);
}

#[tokio::test(flavor = "current_thread")]
async fn unauthorized_request_clears_only_the_captured_environment() {
    let (base, server) = mock_server(vec![(401, json!({"message":"expired"}))]);
    let scope = TestScope::new(&base);
    save_stored(&scope.0, &stored(&scope.0, "account-a")).unwrap();
    let staging = scope.staging();
    save_stored(&staging, &stored(&staging, "account-b")).unwrap();
    let result = market_request(
        &scope.0,
        "GET".into(),
        format!(
            "/api/market/submissions?contributorId={}",
            uuid::Uuid::new_v4()
        ),
        None,
        None,
    )
    .await;
    assert!(result.unwrap_err().starts_with("unauthorized:"));
    let requests = server.join().unwrap();
    assert_eq!(requests[0].0, "GET /api/market/submissions HTTP/1.1");
    assert!(load_stored(&scope.0).unwrap().is_none());
    assert!(load_stored(&staging).unwrap().is_some());
}

#[tokio::test(flavor = "current_thread")]
async fn explicit_authenticated_request_never_falls_back_to_anonymous() {
    let scope = TestScope::new("http://127.0.0.1:1");
    let result = market_request(
        &scope.0,
        "GET".into(),
        "/api/market/submissions".into(),
        None,
        Some(true),
    )
    .await;
    assert!(result.unwrap_err().starts_with("unauthorized:"));
}

#[test]
fn callback_parser_accepts_only_one_valid_ticket_and_get_callback() {
    let token = "a".repeat(43);
    let valid = format!("GET /callback?ticket={token} HTTP/1.1\r\n\r\n");
    assert!(parse_ticket(valid.as_bytes()).is_some());
    for request in [
        format!("POST /callback?ticket={token} HTTP/1.1\r\n\r\n"),
        format!("GET /callback?ticket={token}&ticket={token} HTTP/1.1\r\n\r\n"),
        "GET /callback?ticket=short HTTP/1.1\r\n\r\n".into(),
    ] {
        assert!(parse_ticket(request.as_bytes()).is_none());
    }
}

#[test]
fn oauth_cancel_and_deadline_end_without_waiting_for_real_timeout() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    listener.set_nonblocking(true).unwrap();
    let cancelled = AtomicBool::new(true);
    assert!(matches!(
        wait_for_ticket(listener, &cancelled, Instant::now() + LISTEN_TIMEOUT),
        TicketResult::Cancelled
    ));
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    listener.set_nonblocking(true).unwrap();
    assert!(matches!(
        wait_for_ticket(
            listener,
            &AtomicBool::new(false),
            Instant::now() + Duration::from_millis(40)
        ),
        TicketResult::Timeout
    ));
}

#[test]
fn slow_partial_callback_headers_have_a_total_deadline() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let mut writer = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let (mut reader, _) = listener.accept().unwrap();
    let sender = std::thread::spawn(move || {
        for _ in 0..64 {
            if writer.write_all(b"x").is_err() {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    });
    let start = Instant::now();
    assert!(read_ticket(
        &mut reader,
        &AtomicBool::new(false),
        Instant::now() + LISTEN_TIMEOUT
    )
    .is_none());
    assert!(start.elapsed() < Duration::from_secs(1));
    drop(reader);
    sender.join().unwrap();
}

#[test]
fn malformed_and_wrong_environment_records_allow_new_sign_in() {
    let scope = TestScope::new("https://example.com");
    scope
        .0
        .entry()
        .unwrap()
        .set_secret(b"malformed synthetic record")
        .unwrap();
    store_wire(
        &scope.0,
        Session {
            token: "b".repeat(43),
            expires_at: "2099-01-01T00:00:00Z".into(),
            account: account("new-account"),
        },
    )
    .unwrap();
    assert_eq!(
        load_stored(&scope.0).unwrap().unwrap().account.id,
        "new-account"
    );
    let mut wrong = stored(&scope.0, "wrong-account");
    wrong.api_env = "staging".into();
    scope
        .0
        .entry()
        .unwrap()
        .set_secret(&serde_json::to_vec(&wrong).unwrap())
        .unwrap();
    store_wire(
        &scope.0,
        Session {
            token: "c".repeat(43),
            expires_at: "2099-01-01T00:00:00Z".into(),
            account: account("new-account"),
        },
    )
    .unwrap();
    assert_eq!(
        load_stored(&scope.0).unwrap().unwrap().account.id,
        "new-account"
    );
}

#[tokio::test(flavor = "current_thread")]
async fn expired_default_authentication_never_sends_anonymous_post() {
    let scope = TestScope::new("http://127.0.0.1:1");
    let mut private = stored(&scope.0, "expired-account");
    private.expires_at = "2000-01-01T00:00:00Z".into();
    scope
        .0
        .entry()
        .unwrap()
        .set_secret(&serde_json::to_vec(&private).unwrap())
        .unwrap();
    let result = market_request(
        &scope.0,
        "POST".into(),
        "/api/market/submissions/token".into(),
        Some(json!({"contributorId":uuid::Uuid::new_v4().to_string()})),
        None,
    )
    .await;
    assert!(result.unwrap_err().starts_with("unauthorized:"));
    assert!(load_stored(&scope.0).unwrap().is_none());
}

#[tokio::test(flavor = "current_thread")]
async fn explicit_anonymous_post_preserves_its_contributor_and_omits_bearer() {
    let (base, server) =
        mock_server_auth(vec![(200, json!({"iccToken":"short-lived-upload"}))], false);
    let scope = TestScope::new(&base);
    save_stored(&scope.0, &stored(&scope.0, "signed-in-account")).unwrap();
    let anonymous = uuid::Uuid::new_v4().to_string();
    market_request(
        &scope.0,
        "POST".into(),
        "/api/market/submissions/token".into(),
        Some(json!({"contributorId":anonymous})),
        Some(false),
    )
    .await
    .unwrap();
    assert_eq!(server.join().unwrap()[0].1["contributorId"], anonymous);
}

#[tokio::test(flavor = "current_thread")]
async fn authenticated_json_client_does_not_follow_redirects() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let url = format!(
        "http://{}/api/market/submissions",
        listener.local_addr().unwrap()
    );
    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let mut bytes = [0u8; 2048];
        stream.read(&mut bytes).unwrap();
        stream.write_all(b"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:1/forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
    });
    let response = client()
        .unwrap()
        .get(url)
        .bearer_auth("synthetic")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::FOUND);
    server.join().unwrap();
}

#[test]
fn cancelling_partial_header_read_terminates_promptly() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let _writer = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let (mut reader, _) = listener.accept().unwrap();
    let cancelled = Arc::new(AtomicBool::new(false));
    let cancel = cancelled.clone();
    let sender = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(30));
        cancel.store(true, Ordering::Release);
    });
    let start = Instant::now();
    assert!(read_ticket(&mut reader, &cancelled, Instant::now() + LISTEN_TIMEOUT).is_none());
    assert!(start.elapsed() < Duration::from_millis(500));
    sender.join().unwrap();
}

#[tokio::test(flavor = "current_thread")]
async fn old_email_cancel_cannot_cancel_new_intent_or_persist_old_response() {
    let _test_guard = INTENT_TEST_LOCK.lock().await;
    let mut scope = TestScope::new("https://example.com");
    scope.0.env = Scope::current().env;
    let first = begin_intent("synthetic-email-a".into()).unwrap();
    auth_cancel_email("synthetic-email-a".into()).await.unwrap();
    let second = begin_intent("synthetic-email-b".into()).unwrap();
    auth_cancel_email("synthetic-email-a".into()).await.unwrap();
    assert_eq!(intent_generation().unwrap(), second);
    let old = with_current_intent(&scope.0, first, || {
        store_wire(
            &scope.0,
            Session {
                token: "a".repeat(43),
                expires_at: "2099-01-01T00:00:00Z".into(),
                account: account("old-account"),
            },
        )
    });
    assert!(old.unwrap_err().starts_with("cancelled:"));
    assert!(load_stored(&scope.0).unwrap().is_none());
    with_current_intent(&scope.0, second, || {
        store_wire(
            &scope.0,
            Session {
                token: "b".repeat(43),
                expires_at: "2099-01-01T00:00:00Z".into(),
                account: account("new-account"),
            },
        )
    })
    .unwrap();
    let logout = begin_intent("synthetic-logout".into()).unwrap();
    assert_ne!(second, logout);
    assert!(with_current_intent(&scope.0, second, || store_wire(
        &scope.0,
        Session {
            token: "c".repeat(43),
            expires_at: "2099-01-01T00:00:00Z".into(),
            account: account("stale-account")
        }
    ))
    .is_err());
    let oauth = begin_intent("synthetic-oauth".into()).unwrap();
    auth_cancel_email("synthetic-email-b".into()).await.unwrap();
    assert_eq!(intent_generation().unwrap(), oauth);
    assert_eq!(
        load_stored(&scope.0).unwrap().unwrap().account.id,
        "new-account"
    );
}

#[tokio::test(flavor = "current_thread")]
async fn environment_round_trip_invalidates_old_email_and_oauth_without_deleting_sessions() {
    let _test_guard = INTENT_TEST_LOCK.lock().await;
    let mut scope = TestScope::new("https://example.com");
    scope.0.env = Scope::current().env;
    let existing = stored(&scope.0, "existing-account");
    save_stored(&scope.0, &existing).unwrap();
    let old_generation = begin_intent("synthetic-old-email".into()).unwrap();
    let attempt = Arc::new(OAuthAttempt {
        id: "synthetic-old-oauth".into(),
        scope: scope.0.clone(),
        cancelled: AtomicBool::new(false),
        generation: old_generation,
        provider: "github".into(),
        link_owner: None,
    });
    *OAUTH.lock().unwrap() = Some(attempt.clone());
    invalidate_environment_intent().unwrap();
    invalidate_environment_intent().unwrap();
    assert!(attempt.cancelled.load(Ordering::Acquire));
    assert!(OAUTH.lock().unwrap().is_none());
    assert!(with_current_intent(&scope.0, old_generation, || store_wire(
        &scope.0,
        Session {
            token: "b".repeat(43),
            expires_at: "2099-01-01T00:00:00Z".into(),
            account: account("stale-account")
        }
    ))
    .is_err());
    assert_eq!(
        load_stored(&scope.0).unwrap().unwrap().account.id,
        "existing-account"
    );
}

#[test]
fn saved_login_isolates_environments_verifies_email_and_syncs_security_updates() {
    let scope = TestScope::new("https://example.com");
    let staging = scope.staging();

    assert!(load_saved_login(&scope.0).unwrap().is_none());
    save_saved_login(&scope.0, "User@Example.com", "synthetic-secret-1").unwrap();
    assert!(load_saved_login(&staging).unwrap().is_none());

    // Case-insensitive email match resolves stored password; another email is rejected.
    let resolved = resolve_login_password(&scope.0, "user@example.com", None, Some(true)).unwrap();
    assert_eq!(resolved, "synthetic-secret-1");
    assert!(resolve_login_password(&scope.0, "other@example.com", None, Some(true)).is_err());

    // Password & email updates keep matching saved login in sync without touching other accounts.
    sync_saved_login_after_password_change(&scope.0, "other@example.com", "ignored-secret");
    assert_eq!(
        load_saved_login(&scope.0).unwrap().unwrap().password,
        "synthetic-secret-1"
    );
    sync_saved_login_after_password_change(&scope.0, "user@example.com", "synthetic-secret-2");
    assert_eq!(
        load_saved_login(&scope.0).unwrap().unwrap().password,
        "synthetic-secret-2"
    );
    sync_saved_login_after_email_change(&scope.0, "user@example.com", "renamed@example.com");
    let updated = load_saved_login(&scope.0).unwrap().unwrap();
    assert_eq!(updated.email, "renamed@example.com");
    assert_eq!(updated.password, "synthetic-secret-2");

    clear_saved_login(&scope.0).unwrap();
    assert!(load_saved_login(&scope.0).unwrap().is_none());
}

fn mock_server_per_request(
    replies: Vec<(bool, u16, Value)>,
) -> (String, std::thread::JoinHandle<Vec<(String, Value)>>) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let thread = std::thread::spawn(move || {
        let mut requests = Vec::new();
        for (expected_bearer, status, body) in replies {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut raw = Vec::new();
            let mut chunk = [0u8; 4096];
            let (header_end, content_length) = loop {
                let count = stream.read(&mut chunk).unwrap();
                assert!(count > 0);
                raw.extend_from_slice(&chunk[..count]);
                if let Some(end) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                    let headers = String::from_utf8_lossy(&raw[..end]);
                    let length = headers
                        .lines()
                        .find_map(|line| {
                            line.to_ascii_lowercase()
                                .strip_prefix("content-length:")
                                .map(|n| n.trim().parse::<usize>().unwrap())
                        })
                        .unwrap_or(0);
                    break (end + 4, length);
                }
            };
            while raw.len() < header_end + content_length {
                let count = stream.read(&mut chunk).unwrap();
                assert!(count > 0);
                raw.extend_from_slice(&chunk[..count]);
            }
            let headers = String::from_utf8_lossy(&raw[..header_end]).to_string();
            assert_eq!(
                headers
                    .to_ascii_lowercase()
                    .contains("authorization: bearer "),
                expected_bearer,
                "unexpected authentication header state for {}",
                headers.lines().next().unwrap_or("")
            );
            let payload = if content_length > 0 {
                serde_json::from_slice(&raw[header_end..header_end + content_length]).unwrap()
            } else {
                Value::Null
            };
            requests.push((headers.lines().next().unwrap().to_string(), payload));
            let body = serde_json::to_vec(&body).unwrap();
            stream
                .write_all(
                    format!(
                        "HTTP/1.1 {status} test\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    )
                    .as_bytes(),
                )
                .unwrap();
            stream.write_all(&body).unwrap();
        }
        requests
    });
    (base, thread)
}

#[test]
fn plan_market_url_allows_only_expected_plan_routes() {
    let scope = TestScope::new("https://filter-manage-admin-staging.xyls.us.kg");

    for (method, path) in [
        ("GET", "/api/market/plans"),
        (
            "GET",
            "/api/market/plans?q=cs2&parentCategory=gaming&category=cs2&hasIcc=true&sort=featured&limit=24&offset=0",
        ),
        ("GET", "/api/market/plans/categories"),
        ("GET", "/api/market/plans/mine"),
        ("GET", "/api/market/plans/mine?limit=50&offset=0"),
        ("GET", "/api/market/plans/favorites?limit=20&offset=20"),
        ("GET", "/api/market/plans/550e8400-e29b-41d4-a716-446655440000"),
        ("POST", "/api/market/plans"),
        ("POST", "/api/market/plans/check-icc"),
        ("POST", "/api/market/plans/upload-token"),
        ("POST", "/api/market/plans/abc_123-XYZ/import"),
        ("POST", "/api/market/plans/abc-123/like"),
        ("DELETE", "/api/market/plans/abc-123/like"),
        ("POST", "/api/market/plans/abc-123/favorite"),
        ("DELETE", "/api/market/plans/abc-123/favorite"),
        ("POST", "/api/market/plans/abc-123/reports"),
        ("PATCH", "/api/market/plans/abc-123"),
        ("DELETE", "/api/market/plans/abc-123"),
    ] {
        assert!(
            plan_market_url(&scope.0, method, path).is_ok(),
            "expected valid plan market route to be allowed: {method} {path}"
        );
    }

    let overlong_path = format!("/api/market/plans?q={}", "a".repeat(1020));
    let overlong_id = format!("/api/market/plans/{}", "a".repeat(65));
    for (method, path) in [
        ("GET", "api/market/plans"),
        ("GET", "//evil.example/api/market/plans"),
        ("GET", "https://evil.example/api/market/plans"),
        ("GET", "/api/internal/icc/users"),
        ("GET", "/api/market/submissions"),
        ("POST", "/api/market/plans/../auth/logout"),
        ("GET", "/api/market/plans/%2e%2e/auth/logout"),
        ("GET", "/api/market/plans\\..\\auth"),
        ("GET", "/api/market/plans#fragment"),
        ("GET", "/api/market/plans?token=secret"),
        ("GET", "/api/market/plans/categories?limit=10"),
        ("GET", "/api/market/plans/abc-123/icc"),
        ("PUT", "/api/market/plans/abc-123"),
        ("POST", "/api/market/plans/abc-123"),
        ("DELETE", "/api/market/plans/mine"),
        ("PATCH", "/api/market/plans/upload-token"),
        ("GET", "/api/market/plans/"),
        ("GET", "/api/market/plans/bad.id"),
        ("GET", overlong_path.as_str()),
        ("GET", overlong_id.as_str()),
    ] {
        assert!(
            plan_market_url(&scope.0, method, path).is_err(),
            "unsafe or undocumented route accepted: {method} {path}"
        );
    }
}

#[test]
fn plan_market_error_formatting_covers_all_contract_prefixes() {
    assert_eq!(
        format_plan_market_error(
            400,
            &json!({"error":"content_rejected","field":"title","message":"标题含广告词"})
        ),
        "content_rejected:title:标题含广告词"
    );
    assert_eq!(
        format_plan_market_error(
            503,
            &json!({"error":"feature_disabled","message":"方案发布暂未开放"})
        ),
        "feature_disabled:方案发布暂未开放"
    );
    assert_eq!(
        format_plan_market_error(
            429,
            &json!({"error":"rate_limited","message":"今日发布次数已达上限"})
        ),
        "rate_limited:今日发布次数已达上限"
    );
    assert_eq!(
        format_plan_market_error(
            409,
            &json!({"error":"duplicate","message":"你已经举报过该方案"})
        ),
        "duplicate:你已经举报过该方案"
    );
    assert_eq!(
        format_plan_market_error(
            403,
            &json!({"error":"forbidden","message":"管理员下架的方案无法编辑"})
        ),
        "forbidden:管理员下架的方案无法编辑"
    );
    assert_eq!(
        format_plan_market_error(404, &json!({"error":"not_found","message":"方案不存在"})),
        "not_found:方案不存在"
    );
    assert_eq!(
        format_plan_market_error(
            400,
            &json!({"error":"validation_failed","message":"方案名称需为 1-200 字"})
        ),
        "validation_failed:方案名称需为 1-200 字"
    );
    assert_eq!(
        format_plan_market_error(401, &json!({"error":"unauthorized","message":"会话已失效"})),
        "unauthorized:会话已失效"
    );
    assert_eq!(
        format_plan_market_error(500, &json!({"message":"服务内部错误"})),
        "服务内部错误"
    );
}

#[tokio::test(flavor = "current_thread")]
async fn plan_market_request_enforces_feature_gates_locally() {
    let scope = TestScope::new("http://127.0.0.1:1");
    let err = plan_market_request_inner(
        &scope.0,
        "GET".into(),
        "/api/market/plans".into(),
        None,
        PlanMarketAuthMode::Optional,
        false,
        false,
    )
    .await
    .unwrap_err();
    assert_eq!(err, "feature_disabled:方案广场暂未开放");

    for (method, path) in [
        ("POST", "/api/market/plans"),
        ("POST", "/api/market/plans/check-icc"),
        ("POST", "/api/market/plans/upload-token"),
        ("PATCH", "/api/market/plans/plan-1"),
        ("DELETE", "/api/market/plans/plan-1"),
    ] {
        assert!(plan_market_route_requires_publish(method, path));
        let err = plan_market_request_inner(
            &scope.0,
            method.into(),
            path.into(),
            None,
            PlanMarketAuthMode::Required,
            true,
            false,
        )
        .await
        .unwrap_err();
        assert_eq!(
            err, "feature_disabled:方案发布暂未开放",
            "expected publish gate on {method} {path}"
        );
    }

    assert!(!plan_market_route_requires_publish(
        "DELETE",
        "/api/market/plans/plan-1/like"
    ));
    assert!(!plan_market_route_requires_publish(
        "DELETE",
        "/api/market/plans/plan-1/favorite"
    ));
    assert!(!plan_market_route_requires_publish(
        "GET",
        "/api/market/plans/mine"
    ));
}

#[tokio::test(flavor = "current_thread")]
async fn plan_market_optional_get_retries_anonymously_on_401_and_none_omits_bearer() {
    let (base, server) = mock_server_per_request(vec![
        (true, 401, json!({"error":"unauthorized","message":"expired"})),
        (false, 200, json!({"items":[{"id":"p1"}],"total":1})),
        (false, 200, json!({"groups":[]})),
    ]);
    let scope = TestScope::new(&base);
    save_stored(&scope.0, &stored(&scope.0, "account-a")).unwrap();

    // Optional GET with stale token degrades gracefully to anonymous retry without failing browsing.
    let list = plan_market_request_inner(
        &scope.0,
        "GET".into(),
        "/api/market/plans?sort=featured".into(),
        None,
        PlanMarketAuthMode::Optional,
        true,
        false,
    )
    .await
    .unwrap();
    assert_eq!(list["total"], 1);

    // Explicit auth_mode=none omits Bearer even when signed in.
    let cats = plan_market_request_inner(
        &scope.0,
        "GET".into(),
        "/api/market/plans/categories".into(),
        None,
        PlanMarketAuthMode::None,
        true,
        false,
    )
    .await
    .unwrap();
    assert_eq!(cats["groups"], json!([]));

    let requests = server.join().unwrap();
    assert_eq!(requests.len(), 3);
    assert_eq!(
        requests[0].0,
        "GET /api/market/plans?sort=featured HTTP/1.1"
    );
    assert_eq!(
        requests[1].0,
        "GET /api/market/plans?sort=featured HTTP/1.1"
    );
    assert_eq!(requests[2].0, "GET /api/market/plans/categories HTTP/1.1");
}

#[tokio::test(flavor = "current_thread")]
async fn plan_market_required_mode_never_binds_contributor_and_invalidates_on_401() {
    let scope_unauth = TestScope::new("http://127.0.0.1:1");
    let unauth_err = plan_market_request_inner(
        &scope_unauth.0,
        "POST".into(),
        "/api/market/plans/p1/like".into(),
        None,
        PlanMarketAuthMode::Required,
        true,
        true,
    )
    .await
    .unwrap_err();
    assert_eq!(unauth_err, "unauthorized:请先登录");

    let (base, server) = mock_server_per_request(vec![
        (true, 201, json!({"item":{"id":"plan-new"}})),
        (
            true,
            400,
            json!({"error":"content_rejected","field":"title","message":"标题包含违规词"}),
        ),
        (true, 401, json!({"error":"unauthorized","message":"账号已封禁"})),
    ]);
    let scope = TestScope::new(&base);
    let staging = scope.staging();
    save_stored(&scope.0, &stored(&scope.0, "account-a")).unwrap();
    save_stored(&staging, &stored(&staging, "account-b")).unwrap();

    // 1. Publish succeeds with Bearer and does NOT inject contributorId or call bind-contributor.
    let created = plan_market_request_inner(
        &scope.0,
        "POST".into(),
        "/api/market/plans".into(),
        Some(json!({"title":"CS2 方案","categoryKey":"cs2"})),
        PlanMarketAuthMode::Required,
        true,
        true,
    )
    .await
    .unwrap();
    assert_eq!(created["item"]["id"], "plan-new");

    // 2. Content rejected preserves structured field prefix and does NOT clear session.
    let mod_err = plan_market_request_inner(
        &scope.0,
        "PATCH".into(),
        "/api/market/plans/plan-new".into(),
        Some(json!({"title":"广告词"})),
        PlanMarketAuthMode::Required,
        true,
        true,
    )
    .await
    .unwrap_err();
    assert_eq!(mod_err, "content_rejected:title:标题包含违规词");
    assert!(load_stored(&scope.0).unwrap().is_some());

    // 3. 401 clears only the captured environment's stored session.
    let auth_err = plan_market_request_inner(
        &scope.0,
        "DELETE".into(),
        "/api/market/plans/plan-new".into(),
        None,
        PlanMarketAuthMode::Required,
        true,
        true,
    )
    .await
    .unwrap_err();
    assert_eq!(auth_err, "unauthorized:账号已封禁");
    assert!(load_stored(&scope.0).unwrap().is_none());
    assert!(load_stored(&staging).unwrap().is_some());

    let requests = server.join().unwrap();
    assert_eq!(requests.len(), 3);
    assert_eq!(requests[0].0, "POST /api/market/plans HTTP/1.1");
    assert!(requests[0].1.get("contributorId").is_none());
    assert_eq!(requests[1].0, "PATCH /api/market/plans/plan-new HTTP/1.1");
    assert_eq!(requests[2].0, "DELETE /api/market/plans/plan-new HTTP/1.1");
}

#[tokio::test(flavor = "current_thread")]
async fn market_failover_switches_get_and_connect_failed_post_without_duplicating_delivered_post() {
    // 1. Allocate an unused port (listener dropped immediately) to trigger real TCP connect error.
    let dead_port = {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        listener.local_addr().unwrap().port()
    };
    let dead_base = format!("http://127.0.0.1:{dead_port}");

    // 2. GET providers: dead primary -> succeeds on backup.
    let (backup_base, backup_server) = mock_server_auth(
        vec![
            (200, json!({"providers":[{"id":"email"}]})),
            (202, json!({"ok":true,"expiresIn":600})),
            (202, json!({"ok":true,"expiresIn":600})),
        ],
        false,
    );
    let scope = TestScope::with_backups(&dead_base, vec![backup_base.clone()]);
    let list = providers(&scope.0).await.unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].id, "email");

    // 3. POST email/send-code: dead primary (connect refused) -> fails over once to backup.
    let send_resp = post_json(&scope.0, "email/send-code", &json!({"email":"a@qq.com"}))
        .await
        .unwrap();
    assert_eq!(send_resp.status().as_u16(), 202);

    // 4. POST email/send-code: primary returns Cloudflare 522 (origin connect timed out) -> fails over to backup.
    let (cf522_base, cf522_server) = mock_server_auth(vec![(522, json!({}))], false);
    let scope_522 = TestScope::with_backups(&cf522_base, vec![backup_base.clone()]);
    let send_resp_522 = post_json(&scope_522.0, "email/send-code", &json!({"email":"b@qq.com"}))
        .await
        .unwrap();
    assert_eq!(send_resp_522.status().as_u16(), 202);
    assert_eq!(cf522_server.join().unwrap().len(), 1);

    let backup_reqs = backup_server.join().unwrap();
    assert_eq!(backup_reqs.len(), 3);
    assert_eq!(backup_reqs[0].0, "GET /api/market/auth/providers HTTP/1.1");
    assert_eq!(backup_reqs[1].0, "POST /api/market/auth/email/send-code HTTP/1.1");
    assert_eq!(backup_reqs[2].0, "POST /api/market/auth/email/send-code HTTP/1.1");

    // 5. POST email/send-code: primary returns 502/524/400 (already reached edge/origin) -> MUST NOT retry backup.
    let (origin_err_base, origin_err_server) = mock_server_auth(
        vec![
            (502, json!({"error":"email_delivery_failed","message":"验证码发送失败"})),
            (524, json!({})),
            (400, json!({"message":"邮箱格式不正确"})),
        ],
        false,
    );
    // Use an unreachable dead_base as backup: if retry happened it would return Err instead of original status.
    let no_retry_scope = TestScope::with_backups(&origin_err_base, vec![dead_base]);
    for expected in [502u16, 524u16, 400u16] {
        let resp = post_json(&no_retry_scope.0, "email/send-code", &json!({"email":"c@qq.com"}))
            .await
            .unwrap();
        assert_eq!(resp.status().as_u16(), expected);
    }
    assert_eq!(origin_err_server.join().unwrap().len(), 3);

    // 6. GET providers DOES fail over on 524 (idempotent read).
    let (cf524_base, cf524_server) = mock_server_auth(vec![(524, json!({}))], false);
    let (ok_get_base, ok_get_server) =
        mock_server_auth(vec![(200, json!({"providers":[{"id":"email"}]}))], false);
    let get_524_scope = TestScope::with_backups(&cf524_base, vec![ok_get_base]);
    let list = providers(&get_524_scope.0).await.unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(cf524_server.join().unwrap().len(), 1);
    assert_eq!(ok_get_server.join().unwrap().len(), 1);
}

#[test]
fn oauth_start_base_always_pins_production_to_primary_domain() {
    let prod_backup = Scope {
        env: server_env::ENV_PRODUCTION.into(),
        base: server_env::PROD_MARKET_BACKUP_API.into(),
        backup_bases: vec![server_env::PROD_MARKET_API.into()],
        service: "test".into(),
    };
    assert_eq!(prod_backup.oauth_start_base(), server_env::PROD_MARKET_API);

    let staging = Scope {
        env: server_env::ENV_STAGING.into(),
        base: server_env::STAGING_API.into(),
        backup_bases: Vec::new(),
        service: "test".into(),
    };
    assert_eq!(staging.oauth_start_base(), server_env::STAGING_API);
}
