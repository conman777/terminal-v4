use super::*;
use axum::{
    body::Body,
    http::{Request, StatusCode},
};
use http_body_util::BodyExt;
use openssl::bn::BigNum;
use tower::ServiceExt;

fn b64(value: &str) -> Vec<u8> {
    B64.decode(value).unwrap()
}

fn key_from_scalar(scalar: &[u8]) -> EcKey<Private> {
    let group = p256().unwrap();
    let ctx = BigNumContext::new().unwrap();
    let d = BigNum::from_slice(scalar).unwrap();
    let mut point = EcPoint::new(&group).unwrap();
    point.mul_generator(&group, &d, &ctx).unwrap();
    EcKey::from_private_components(&group, &d, &point).unwrap()
}

/// The browser's side of RFC 8291, used as an oracle for `encrypt`.
fn decrypt(body: &[u8], ua: &EcKey<Private>, auth: &[u8]) -> Vec<u8> {
    let salt = &body[..16];
    assert_eq!(u32::from_be_bytes(body[16..20].try_into().unwrap()), 4096);
    let id_len = body[20] as usize;
    let as_public = &body[21..21 + id_len];
    let ua_public = public_bytes(ua).unwrap();
    let peer = peer_key(as_public).unwrap();
    let local = PKey::from_ec_key(ua.clone()).unwrap();
    let mut deriver = Deriver::new(&local).unwrap();
    deriver.set_peer(&peer).unwrap();
    let shared = deriver.derive_to_vec().unwrap();
    let (cek, nonce) = content_keys(&shared, auth, &ua_public, as_public, salt).unwrap();
    let mut plain = Aes128Gcm::new_from_slice(&cek)
        .unwrap()
        .decrypt(Nonce::from_slice(&nonce), &body[21 + id_len..])
        .unwrap();
    assert_eq!(plain.pop(), Some(2), "last-record delimiter");
    plain
}

#[test]
fn encryption_matches_the_rfc_8291_example() {
    // RFC 8291 section 5; cross-checked against Node's crypto before use here.
    let body = encrypt_with(
        b"When I grow up, I want to be a watermelon",
        &b64("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"),
        &b64("BTBZMqHH6r4Tts7J_aSIgg"),
        key_from_scalar(&b64("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw")),
        b64("DGv6ra1nlYgDCS1FRnbzlw").try_into().unwrap(),
    )
    .unwrap();
    assert_eq!(
        B64.encode(body),
        "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN"
    );
}

#[test]
fn a_device_can_decrypt_a_fresh_payload_with_its_private_key() {
    let device = EcKey::generate(&p256().unwrap()).unwrap();
    let auth: [u8; 16] = rand::random();
    let message = br#"{"title":"Thread","kind":"approval"}"#;
    let body = encrypt(message, &public_bytes(&device).unwrap(), &auth).unwrap();
    assert_eq!(decrypt(&body, &device, &auth), message.to_vec());
}

#[test]
fn vapid_keys_are_created_once_privately_and_never_replaced_when_damaged() {
    let data = tempfile::tempdir().unwrap();
    let first = VapidKeys::load_or_create(data.path()).unwrap();
    let second = VapidKeys::load_or_create(data.path()).unwrap();
    let path = keys_path(data.path());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    assert_eq!(
        (first.public_key(), b64(&first.public_key()).len()),
        (second.public_key(), 65)
    );
    std::fs::write(&path, "damaged").unwrap();
    assert!(VapidKeys::load_or_create(data.path()).is_err());
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "damaged");
}

#[test]
fn vapid_authorization_is_a_verifiable_es256_token_for_the_push_service_origin() {
    let data = tempfile::tempdir().unwrap();
    let keys = VapidKeys::load_or_create(data.path()).unwrap();
    let header = keys
        .authorization(
            "https://web.push.apple.com/QGx_device?x=1",
            "mailto:someone@example.com",
            1_000,
        )
        .unwrap();
    let (token, key) = header
        .strip_prefix("vapid t=")
        .unwrap()
        .split_once(", k=")
        .unwrap();
    assert_eq!(key, keys.public_key());
    let parts: Vec<_> = token.split('.').collect();
    let claims: Value = serde_json::from_slice(&b64(parts[1])).unwrap();
    assert_eq!(
        claims,
        json!({"aud": "https://web.push.apple.com", "exp": 1_000 + 43_200, "sub": "mailto:someone@example.com"})
    );
    let raw = b64(parts[2]);
    let signature = EcdsaSig::from_private_components(
        BigNum::from_slice(&raw[..32]).unwrap(),
        BigNum::from_slice(&raw[32..]).unwrap(),
    )
    .unwrap();
    let group = p256().unwrap();
    let mut ctx = BigNumContext::new().unwrap();
    let point = EcPoint::from_bytes(&group, &b64(key), &mut ctx).unwrap();
    let public = EcKey::from_public_key(&group, &point).unwrap();
    let digest = Sha256::digest(format!("{}.{}", parts[0], parts[1]).as_bytes());
    assert!(signature.verify(&digest, &public).unwrap());
}

#[test]
fn only_moments_that_need_the_user_are_notified() {
    let approval = |tool: &str| StructuredSessionEvent::ApprovalRequired {
        outside_folder: None,
        expires_at: None,
        approval_id: Some("a".into()),
        turn_id: None,
        tool_call_id: None,
        ts: 1,
        seq: 1,
        tool_name: tool.into(),
        tool_input: json!({"command": "secret"}),
        description: String::new(),
    };
    let turn = |status: &str| StructuredSessionEvent::TurnCompleted {
        ts: 1,
        seq: 1,
        turn_id: "t".into(),
        status: status.into(),
    };
    let ended = |reason: &str| StructuredSessionEvent::SessionEnded {
        ts: 1,
        seq: 1,
        session_id: "s".into(),
        reason: reason.into(),
    };
    let cases = [
        (approval("bash"), None, Some(Attention::Approval)),
        (approval("ask_user"), None, Some(Attention::Question)),
        (
            StructuredSessionEvent::InputRequired {
                ts: 1,
                seq: 1,
                prompt: "?".into(),
            },
            None,
            Some(Attention::Question),
        ),
        (turn("completed"), None, Some(Attention::Finished)),
        (turn("completed"), Some("plan"), Some(Attention::PlanReady)),
        (turn("failed"), None, Some(Attention::Failed)),
        (turn("interrupted"), None, None),
        (turn("cancelled"), None, None),
        (ended("completed"), Some("plan"), Some(Attention::PlanReady)),
        (ended("error"), None, Some(Attention::Failed)),
        (ended("interrupted"), None, None),
        (
            StructuredSessionEvent::Status {
                ts: 1,
                seq: 1,
                status: "idle".into(),
            },
            None,
            None,
        ),
    ];
    let observed: Vec<_> = cases
        .iter()
        .map(|(event, mode, _)| attention_for(event, *mode))
        .collect();
    let expected: Vec<_> = cases.iter().map(|(_, _, expected)| *expected).collect();
    assert_eq!(observed, expected);
}

#[test]
fn payload_names_the_thread_without_any_tool_details() {
    assert_eq!(
        payload(Attention::Approval, "id/1", "  Fix login  "),
        json!({
            "title": "Fix login",
            "body": "Needs your approval.",
            "kind": "approval",
            "sessionId": "id/1",
            "tag": "v4-thread-id/1",
            "url": "/?thread=id%2F1",
        })
    );
    assert_eq!(payload(Attention::Finished, "s", " ")["title"], "V4");
}

#[test]
fn throttle_allows_one_notice_per_thread_per_window_and_delays_blocking_ones() {
    let start = Instant::now();
    let later = |seconds| start + Duration::from_secs(seconds);
    assert_eq!(
        [
            throttle(None, start, Attention::Finished, THROTTLE),
            throttle(Some(start), later(10), Attention::Finished, THROTTLE),
            throttle(Some(start), later(10), Attention::Approval, THROTTLE),
            throttle(Some(start), later(10), Attention::Question, THROTTLE),
            throttle(Some(start), later(30), Attention::Finished, THROTTLE),
        ],
        [
            Throttle::Send,
            Throttle::Skip,
            Throttle::Delay(Duration::from_secs(20)),
            Throttle::Delay(Duration::from_secs(20)),
            Throttle::Send,
        ]
    );
}

#[test]
fn only_https_browser_push_services_are_accepted_as_endpoints() {
    let cases = [
        ("https://fcm.googleapis.com/fcm/send/abc", true),
        ("https://web.push.apple.com/QGx", true),
        ("https://updates.push.services.mozilla.com/wpush/v2/x", true),
        ("https://wns2-par02p.notify.windows.com/w/?token=x", true),
        ("http://fcm.googleapis.com/fcm/send/abc", false),
        ("https://fcm.googleapis.com:8443/fcm/send/abc", false),
        ("https://user@fcm.googleapis.com/x", false),
        ("https://evilpush.apple.com/x", false),
        ("https://push.apple.com.attacker.test/x", false),
        ("https://127.0.0.1/x", false),
        ("not a url", false),
    ];
    let observed: Vec<_> = cases
        .iter()
        .map(|(endpoint, _)| (*endpoint, valid_endpoint(endpoint)))
        .collect();
    assert_eq!(observed, cases.to_vec());
}

// ---------------------------------------------------------------------------------------------
// Delivery and routes with a recording transport

#[derive(Default)]
pub(crate) struct Recorder {
    pub sent: Mutex<Vec<(String, Vec<(&'static str, String)>, Vec<u8>)>>,
    pub status: Mutex<HashMap<String, u16>>,
}

#[async_trait]
impl PushTransport for Recorder {
    async fn post(
        &self,
        endpoint: &str,
        headers: Vec<(&'static str, String)>,
        body: Vec<u8>,
    ) -> Result<u16, String> {
        self.sent
            .lock()
            .unwrap()
            .push((endpoint.to_owned(), headers, body));
        Ok(*self.status.lock().unwrap().get(endpoint).unwrap_or(&201))
    }
}

pub(crate) struct Device {
    pub key: EcKey<Private>,
    pub auth: [u8; 16],
    pub endpoint: String,
}

impl Device {
    pub(crate) fn new(name: &str) -> Self {
        Self {
            key: EcKey::generate(&p256().unwrap()).unwrap(),
            auth: rand::random(),
            endpoint: format!("https://fcm.googleapis.com/fcm/send/{name}"),
        }
    }
    pub(crate) fn subscription(&self) -> Value {
        json!({
            "endpoint": self.endpoint,
            "keys": {
                "p256dh": B64.encode(public_bytes(&self.key).unwrap()),
                "auth": B64.encode(self.auth),
            }
        })
    }
    pub(crate) fn read(&self, body: &[u8]) -> Value {
        serde_json::from_slice(&decrypt(body, &self.key, &self.auth)).unwrap()
    }
}

pub(crate) fn subscribe_for_test(data_dir: &Path, owner: &str, device: &Device) {
    let subscription = device.subscription();
    save_subscriptions(
        data_dir,
        owner,
        vec![Subscription {
            endpoint: device.endpoint.clone(),
            p256dh: subscription["keys"]["p256dh"].as_str().unwrap().to_owned(),
            auth: subscription["keys"]["auth"].as_str().unwrap().to_owned(),
            created_at: 0,
        }],
    )
    .unwrap();
}

struct Fixture {
    _root: tempfile::TempDir,
    data_dir: PathBuf,
    state: AppState,
    router: Router,
    recorder: Arc<Recorder>,
}

impl Fixture {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let data_dir = root.path().join("data");
        let state = AppState::new_with_external_auth(
            terminal_v4_core::AppConfig {
                data_dir: data_dir.clone(),
                jwt_secret: "synthetic-push-route-key".into(),
                ..Default::default()
            },
            None,
        )
        .unwrap();
        let recorder = Arc::new(Recorder::default());
        install_transport_for_test(&data_dir, recorder.clone());
        Self {
            router: crate::app(state.clone()),
            _root: root,
            data_dir,
            state,
            recorder,
        }
    }
    async fn call(
        &self,
        method: &str,
        path: &str,
        owner: Option<&str>,
        body: Value,
    ) -> (StatusCode, Value) {
        let mut request = Request::builder()
            .method(method)
            .uri(path)
            .header("content-type", "application/json");
        if let Some(owner) = owner {
            let token =
                crate::auth::issue_access_token(&self.state.config().jwt_secret, owner, owner);
            request = request.header("authorization", format!("Bearer {token}"));
        }
        let response = self
            .router
            .clone()
            .oneshot(request.body(Body::from(body.to_string())).unwrap())
            .await
            .unwrap();
        let status = response.status();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }
    fn sent(&self) -> Vec<(String, Vec<(&'static str, String)>, Vec<u8>)> {
        self.recorder.sent.lock().unwrap().clone()
    }
}

#[tokio::test]
async fn push_routes_require_sign_in_and_keep_one_private_subscription_per_device() {
    let fixture = Fixture::new();
    let phone = Device::new("phone");
    assert_eq!(
        fixture.call("GET", "/api/push", None, Value::Null).await.0,
        StatusCode::UNAUTHORIZED
    );
    let (status, initial) = fixture
        .call("GET", "/api/push", Some("alice"), Value::Null)
        .await;
    assert_eq!(
        (
            status,
            initial["subscriptions"].clone(),
            b64(initial["publicKey"].as_str().unwrap()).len()
        ),
        (StatusCode::OK, json!(0), 65)
    );
    for _ in 0..2 {
        let (status, body) = fixture
            .call(
                "PUT",
                "/api/push/subscription",
                Some("alice"),
                phone.subscription(),
            )
            .await;
        assert_eq!(
            (status, body["subscriptions"].clone()),
            (StatusCode::OK, json!(1))
        );
    }
    let (_, other) = fixture
        .call("GET", "/api/push", Some("bob"), Value::Null)
        .await;
    assert_eq!(other["subscriptions"], 0);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(subscriptions_path(&fixture.data_dir, "alice"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o077, 0);
    }
    let mut hostile = phone.subscription();
    hostile["endpoint"] = json!("https://127.0.0.1/steal");
    let mut bad_key = phone.subscription();
    bad_key["keys"]["p256dh"] = json!(B64.encode([4u8; 65]));
    for body in [hostile, bad_key] {
        assert_eq!(
            fixture
                .call("PUT", "/api/push/subscription", Some("alice"), body)
                .await
                .0,
            StatusCode::BAD_REQUEST
        );
    }
    let (status, body) = fixture
        .call(
            "DELETE",
            "/api/push/subscription",
            Some("alice"),
            json!({"endpoint": phone.endpoint}),
        )
        .await;
    assert_eq!(
        (status, body["subscriptions"].clone()),
        (StatusCode::OK, json!(0))
    );
}

#[tokio::test]
async fn a_rejected_test_notification_reports_the_push_service_answer() {
    let fixture = Fixture::new();
    let phone = Device::new("rejected");
    fixture
        .call(
            "PUT",
            "/api/push/subscription",
            Some("alice"),
            phone.subscription(),
        )
        .await;
    fixture
        .recorder
        .status
        .lock()
        .unwrap()
        .insert(phone.endpoint.clone(), 403);
    let (status, body) = fixture
        .call(
            "POST",
            "/api/push/test",
            Some("alice"),
            json!({"endpoint": phone.endpoint}),
        )
        .await;
    assert_eq!(
        (status, body["error"].clone()),
        (
            StatusCode::BAD_REQUEST,
            json!("The test notification was not accepted (fcm.googleapis.com answered HTTP 403)")
        )
    );
    let mut unsupported = phone.subscription();
    unsupported["endpoint"] = json!("https://push.example.test/device");
    let (_, body) = fixture
        .call("PUT", "/api/push/subscription", Some("alice"), unsupported)
        .await;
    assert_eq!(
        body["error"],
        "Push notifications through push.example.test are not supported"
    );
}

#[tokio::test]
async fn test_notification_reaches_only_the_requesting_device_with_web_push_headers() {
    let fixture = Fixture::new();
    let (phone, laptop) = (Device::new("phone"), Device::new("laptop"));
    for device in [&phone, &laptop] {
        fixture
            .call(
                "PUT",
                "/api/push/subscription",
                Some("alice"),
                device.subscription(),
            )
            .await;
    }
    let (status, _) = fixture
        .call(
            "POST",
            "/api/push/test",
            Some("alice"),
            json!({"endpoint": phone.endpoint}),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let sent = fixture.sent();
    assert_eq!(sent.len(), 1);
    let (endpoint, headers, body) = &sent[0];
    let header = |name: &str| {
        headers
            .iter()
            .find(|(key, _)| *key == name)
            .map(|(_, value)| value.as_str())
    };
    assert_eq!(
        (
            endpoint.as_str(),
            header("content-encoding"),
            header("ttl"),
            header("authorization").is_some_and(|value| value.starts_with("vapid t=")),
            phone.read(body)["body"].clone(),
        ),
        (
            phone.endpoint.as_str(),
            Some("aes128gcm"),
            Some("3600"),
            true,
            json!("Notifications are working.")
        )
    );
}

async fn settle() {
    for _ in 0..50 {
        tokio::task::yield_now().await;
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

fn approval_event() -> StructuredSessionEvent {
    StructuredSessionEvent::ApprovalRequired {
        outside_folder: None,
        expires_at: None,
        approval_id: Some("a1".into()),
        turn_id: None,
        tool_call_id: None,
        ts: 1,
        seq: 1,
        tool_name: "bash".into(),
        tool_input: json!({"command": "cat secret.txt"}),
        description: "Run cat secret.txt".into(),
    }
}

fn finished_event() -> StructuredSessionEvent {
    StructuredSessionEvent::TurnCompleted {
        ts: 1,
        seq: 2,
        turn_id: "t".into(),
        status: "completed".into(),
    }
}

#[tokio::test]
async fn attention_skips_the_visible_device_throttles_per_thread_and_prunes_gone_devices() {
    let fixture = Fixture::new();
    let (phone, laptop, stale) = (
        Device::new("phone"),
        Device::new("laptop"),
        Device::new("stale"),
    );
    for device in [&phone, &laptop, &stale] {
        fixture
            .call(
                "PUT",
                "/api/push/subscription",
                Some("alice"),
                device.subscription(),
            )
            .await;
    }
    fixture
        .recorder
        .status
        .lock()
        .unwrap()
        .insert(stale.endpoint.clone(), 410);
    fixture
        .call(
            "POST",
            "/api/push/presence",
            Some("alice"),
            json!({"endpoint": laptop.endpoint, "visible": true}),
        )
        .await;
    observe(
        &fixture.data_dir,
        "alice",
        "thread-1",
        "Fix login",
        None,
        &approval_event(),
    );
    settle().await;
    let sent = fixture.sent();
    let mut endpoints: Vec<_> = sent
        .iter()
        .map(|(endpoint, _, _)| endpoint.clone())
        .collect();
    endpoints.sort();
    let mut expected = vec![phone.endpoint.clone(), stale.endpoint.clone()];
    expected.sort();
    assert_eq!(endpoints, expected);
    let delivered = sent
        .iter()
        .find(|(endpoint, _, _)| *endpoint == phone.endpoint)
        .unwrap();
    let message = phone.read(&delivered.2);
    assert_eq!(
        (
            message["kind"].clone(),
            message["sessionId"].clone(),
            message.to_string().contains("secret")
        ),
        (json!("approval"), json!("thread-1"), false)
    );
    assert_eq!(
        load_subscriptions(&fixture.data_dir, "alice").len(),
        2,
        "the device the push service reported gone is removed"
    );
    // Same thread inside the window: a finished notice is dropped; another thread is not.
    observe(
        &fixture.data_dir,
        "alice",
        "thread-1",
        "Fix login",
        None,
        &finished_event(),
    );
    observe(
        &fixture.data_dir,
        "alice",
        "thread-2",
        "Docs",
        None,
        &finished_event(),
    );
    settle().await;
    let later: Vec<_> = fixture.sent()[sent.len()..]
        .iter()
        .map(|(endpoint, _, body)| (endpoint.clone(), phone.read(body)["sessionId"].clone()))
        .collect();
    assert_eq!(later, vec![(phone.endpoint.clone(), json!("thread-2"))]);
}

#[tokio::test]
async fn a_throttled_approval_is_delayed_and_dropped_if_answered_meanwhile() {
    let window = Duration::from_secs(2);
    let fixture = Fixture::new();
    install_for_test(&fixture.data_dir, fixture.recorder.clone(), window);
    let phone = Device::new("phone");
    fixture
        .call(
            "PUT",
            "/api/push/subscription",
            Some("alice"),
            phone.subscription(),
        )
        .await;
    let kinds = |fixture: &Fixture| -> Vec<Value> {
        fixture
            .sent()
            .iter()
            .map(|(_, _, body)| phone.read(body)["kind"].clone())
            .collect()
    };
    observe(
        &fixture.data_dir,
        "alice",
        "t",
        "T",
        None,
        &finished_event(),
    );
    settle().await;
    observe(
        &fixture.data_dir,
        "alice",
        "t",
        "T",
        None,
        &approval_event(),
    );
    settle().await;
    assert_eq!(kinds(&fixture), vec![json!("finished")]);
    tokio::time::sleep(window).await;
    settle().await;
    assert_eq!(kinds(&fixture), vec![json!("finished"), json!("approval")]);

    observe(
        &fixture.data_dir,
        "alice",
        "t",
        "T",
        None,
        &approval_event(),
    );
    settle().await;
    observe(
        &fixture.data_dir,
        "alice",
        "t",
        "T",
        None,
        &StructuredSessionEvent::ApprovalResolved {
            ts: 1,
            seq: 3,
            approval_id: "a1".into(),
            turn_id: "t".into(),
            approved: true,
            reason: None,
        },
    );
    tokio::time::sleep(window * 2).await;
    settle().await;
    assert_eq!(kinds(&fixture), vec![json!("finished"), json!("approval")]);
}
