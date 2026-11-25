//! Web Push (RFC 8030/8291/8292) for the installed phone app: tells the owner when a thread
//! needs them. Payloads carry only the thread title, kind and id, never tool input.

use crate::{auth::AuthenticatedUser, state::AppState, ApiError};
use aes_gcm::{aead::Aead, Aes128Gcm, KeyInit, Nonce};
use async_trait::async_trait;
use axum::{extract::State, routing::get, routing::post, Extension, Json, Router};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine as _};
use openssl::{
    bn::BigNumContext,
    derive::Deriver,
    ec::{EcGroup, EcKey, EcPoint, PointConversionForm},
    ecdsa::EcdsaSig,
    hash::MessageDigest,
    nid::Nid,
    pkey::{PKey, Private, Public},
    sign::Signer,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;
use terminal_v4_core::StructuredSessionEvent;
use tokio::time::Instant;

const THROTTLE: Duration = Duration::from_secs(30);
const PRESENCE_TTL: Duration = Duration::from_secs(45);
const MAX_SUBSCRIPTIONS: usize = 20;
const RECORD_SIZE: u32 = 4096;
const PUSH_HOSTS: [&str; 5] = [
    "fcm.googleapis.com",
    "android.googleapis.com",
    "push.apple.com",
    "push.services.mozilla.com",
    "notify.windows.com",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Attention {
    Approval,
    Question,
    PlanReady,
    Finished,
    Failed,
}

impl Attention {
    fn body(self) -> &'static str {
        match self {
            Self::Approval => "Needs your approval.",
            Self::Question => "Has a question for you.",
            Self::PlanReady => "Plan ready for your review.",
            Self::Finished => "Finished and ready for you.",
            Self::Failed => "Stopped with an error.",
        }
    }
    fn name(self) -> &'static str {
        match self {
            Self::Approval => "approval",
            Self::Question => "question",
            Self::PlanReady => "plan",
            Self::Finished => "finished",
            Self::Failed => "failed",
        }
    }
    /// The agent is blocked until the user acts, so a throttled notice is delayed, not dropped.
    fn blocking(self) -> bool {
        matches!(self, Self::Approval | Self::Question)
    }
}

/// Cheap, allocation-free check run for every recorded event.
pub(crate) fn attention_for(
    event: &StructuredSessionEvent,
    access_mode: Option<&str>,
) -> Option<Attention> {
    let finished = || {
        if access_mode == Some("plan") {
            Attention::PlanReady
        } else {
            Attention::Finished
        }
    };
    match event {
        StructuredSessionEvent::ApprovalRequired { tool_name, .. } if tool_name == "ask_user" => {
            Some(Attention::Question)
        }
        StructuredSessionEvent::ApprovalRequired { .. } => Some(Attention::Approval),
        StructuredSessionEvent::InputRequired { .. } => Some(Attention::Question),
        StructuredSessionEvent::TurnCompleted { status, .. } => match status.as_str() {
            "completed" => Some(finished()),
            "failed" | "error" => Some(Attention::Failed),
            _ => None,
        },
        // A Claude run has no turn events; its process ending is the end of the turn.
        StructuredSessionEvent::SessionEnded { reason, .. } => match reason.as_str() {
            "completed" => Some(finished()),
            "error" => Some(Attention::Failed),
            _ => None,
        },
        _ => None,
    }
}

/// Events that show the user already answered, so a delayed notice would be stale.
fn answers_attention(event: &StructuredSessionEvent) -> bool {
    matches!(
        event,
        StructuredSessionEvent::ApprovalResolved { .. }
            | StructuredSessionEvent::ApprovalDecisionStarted { .. }
            | StructuredSessionEvent::UserMessageAccepted { .. }
    )
}

pub(crate) fn payload(attention: Attention, session_id: &str, title: &str) -> Value {
    let title: String = title.trim().chars().take(80).collect();
    json!({
        "title": if title.is_empty() { "V4".to_owned() } else { title },
        "body": attention.body(),
        "kind": attention.name(),
        "sessionId": session_id,
        "tag": format!("v4-thread-{session_id}"),
        "url": format!("/?thread={}", url::form_urlencoded::byte_serialize(session_id.as_bytes()).collect::<String>()),
    })
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Throttle {
    Send,
    Delay(Duration),
    Skip,
}

pub(crate) fn throttle(
    last: Option<Instant>,
    now: Instant,
    attention: Attention,
    window: Duration,
) -> Throttle {
    match last.map(|last| now.saturating_duration_since(last)) {
        Some(elapsed) if elapsed < window => {
            if attention.blocking() {
                Throttle::Delay(window - elapsed)
            } else {
                Throttle::Skip
            }
        }
        _ => Throttle::Send,
    }
}

// ---------------------------------------------------------------------------------------------
// Keys and Web Push encryption

pub(crate) struct VapidKeys {
    key: EcKey<Private>,
    public: Vec<u8>,
}

fn p256() -> Result<EcGroup, String> {
    EcGroup::from_curve_name(Nid::X9_62_PRIME256V1).map_err(|_| "P-256 is unavailable".into())
}

fn public_bytes(key: &EcKey<Private>) -> Result<Vec<u8>, String> {
    let group = p256()?;
    let mut ctx = BigNumContext::new().map_err(|e| e.to_string())?;
    key.public_key()
        .to_bytes(&group, PointConversionForm::UNCOMPRESSED, &mut ctx)
        .map_err(|e| e.to_string())
}

impl VapidKeys {
    fn from_key(key: EcKey<Private>) -> Result<Self, String> {
        Ok(Self {
            public: public_bytes(&key)?,
            key,
        })
    }

    pub(crate) fn public_key(&self) -> String {
        B64.encode(&self.public)
    }

    /// Created once with 0600. A damaged file is an error rather than a new key: replacing the
    /// key would silently orphan every device subscription.
    pub(crate) fn load_or_create(data_dir: &Path) -> Result<Self, String> {
        let path = keys_path(data_dir);
        match std::fs::read(&path) {
            Ok(pem) => {
                let key = EcKey::private_key_from_pem(&pem)
                    .map_err(|_| "The saved push key is unreadable; fix or remove it")?;
                return Self::from_key(key);
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err("The saved push key could not be read".into()),
        }
        let group = p256()?;
        let key = EcKey::generate(&group).map_err(|e| e.to_string())?;
        let pem = key.private_key_to_pem().map_err(|e| e.to_string())?;
        std::fs::create_dir_all(path.parent().ok_or("Invalid push key path")?)
            .map_err(|_| "Unable to create the push key folder")?;
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        match options.open(&path) {
            Ok(mut file) => {
                use std::io::Write;
                file.write_all(&pem)
                    .and_then(|()| file.sync_all())
                    .map_err(|_| "Unable to save the push key")?;
                Self::from_key(key)
            }
            // Another request created it first; use that one.
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                Self::load_or_create(data_dir)
            }
            Err(_) => Err("Unable to save the push key".into()),
        }
    }

    /// RFC 8292 `Authorization` header value for one push service origin.
    pub(crate) fn authorization(
        &self,
        endpoint: &str,
        subject: &str,
        now_secs: u64,
    ) -> Result<String, String> {
        let url = url::Url::parse(endpoint).map_err(|_| "Invalid endpoint")?;
        let header = B64.encode(br#"{"typ":"JWT","alg":"ES256"}"#);
        let claims = B64.encode(
            json!({
                "aud": url.origin().ascii_serialization(),
                "exp": now_secs + 12 * 60 * 60,
                "sub": subject,
            })
            .to_string(),
        );
        let signing_input = format!("{header}.{claims}");
        let digest = Sha256::digest(signing_input.as_bytes());
        let signature = EcdsaSig::sign(&digest, &self.key).map_err(|e| e.to_string())?;
        let mut raw = signature.r().to_vec_padded(32).map_err(|e| e.to_string())?;
        raw.extend(signature.s().to_vec_padded(32).map_err(|e| e.to_string())?);
        Ok(format!(
            "vapid t={signing_input}.{}, k={}",
            B64.encode(raw),
            self.public_key()
        ))
    }
}

fn hmac(key: &[u8], parts: &[&[u8]]) -> Result<Vec<u8>, String> {
    let key = PKey::hmac(key).map_err(|e| e.to_string())?;
    let mut signer = Signer::new(MessageDigest::sha256(), &key).map_err(|e| e.to_string())?;
    for part in parts {
        signer.update(part).map_err(|e| e.to_string())?;
    }
    signer.sign_to_vec().map_err(|e| e.to_string())
}

fn peer_key(point: &[u8]) -> Result<PKey<Public>, String> {
    let group = p256()?;
    let mut ctx = BigNumContext::new().map_err(|e| e.to_string())?;
    let point = EcPoint::from_bytes(&group, point, &mut ctx).map_err(|_| "Invalid device key")?;
    let key = EcKey::from_public_key(&group, &point).map_err(|_| "Invalid device key")?;
    PKey::from_ec_key(key).map_err(|e| e.to_string())
}

/// RFC 8291 content keys shared by the sender and the receiving browser.
fn content_keys(
    shared_secret: &[u8],
    auth_secret: &[u8],
    ua_public: &[u8],
    as_public: &[u8],
    salt: &[u8],
) -> Result<(Vec<u8>, Vec<u8>), String> {
    let prk_key = hmac(auth_secret, &[shared_secret])?;
    let ikm = hmac(&prk_key, &[b"WebPush: info\0", ua_public, as_public, &[1]])?;
    let prk = hmac(salt, &[&ikm])?;
    let cek = hmac(&prk, &[b"Content-Encoding: aes128gcm\0", &[1]])?[..16].to_vec();
    let nonce = hmac(&prk, &[b"Content-Encoding: nonce\0", &[1]])?[..12].to_vec();
    Ok((cek, nonce))
}

pub(crate) fn encrypt(
    plaintext: &[u8],
    ua_public: &[u8],
    auth_secret: &[u8],
) -> Result<Vec<u8>, String> {
    let group = p256()?;
    let ephemeral = EcKey::generate(&group).map_err(|e| e.to_string())?;
    let salt: [u8; 16] = rand::random();
    encrypt_with(plaintext, ua_public, auth_secret, ephemeral, salt)
}

fn encrypt_with(
    plaintext: &[u8],
    ua_public: &[u8],
    auth_secret: &[u8],
    ephemeral: EcKey<Private>,
    salt: [u8; 16],
) -> Result<Vec<u8>, String> {
    if plaintext.len() + 1 + 16 > RECORD_SIZE as usize {
        return Err("Push message is too large".into());
    }
    let as_public = public_bytes(&ephemeral)?;
    let local = PKey::from_ec_key(ephemeral).map_err(|e| e.to_string())?;
    let peer = peer_key(ua_public)?;
    let mut deriver = Deriver::new(&local).map_err(|e| e.to_string())?;
    deriver.set_peer(&peer).map_err(|e| e.to_string())?;
    let shared = deriver.derive_to_vec().map_err(|e| e.to_string())?;
    let (cek, nonce) = content_keys(&shared, auth_secret, ua_public, &as_public, &salt)?;
    let mut record = plaintext.to_vec();
    record.push(2);
    let cipher = Aes128Gcm::new_from_slice(&cek).map_err(|e| e.to_string())?;
    let sealed = cipher
        .encrypt(Nonce::from_slice(&nonce), record.as_slice())
        .map_err(|_| "Push encryption failed")?;
    let mut body = Vec::with_capacity(86 + sealed.len());
    body.extend_from_slice(&salt);
    body.extend_from_slice(&RECORD_SIZE.to_be_bytes());
    body.push(as_public.len() as u8);
    body.extend_from_slice(&as_public);
    body.extend_from_slice(&sealed);
    Ok(body)
}

// ---------------------------------------------------------------------------------------------
// Subscriptions

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Subscription {
    pub endpoint: String,
    pub p256dh: String,
    pub auth: String,
    pub created_at: u64,
}

#[derive(Default, Serialize, Deserialize)]
struct SubscriptionFile {
    subscriptions: Vec<Subscription>,
}

fn push_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("web-push")
}

fn keys_path(data_dir: &Path) -> PathBuf {
    push_dir(data_dir).join("vapid-private.pem")
}

fn subscriptions_path(data_dir: &Path, owner: &str) -> PathBuf {
    push_dir(data_dir).join("subscriptions").join(format!(
        "{}.json",
        hex::encode(Sha256::digest(owner.as_bytes()))
    ))
}

pub(crate) fn load_subscriptions(data_dir: &Path, owner: &str) -> Vec<Subscription> {
    std::fs::read(subscriptions_path(data_dir, owner))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<SubscriptionFile>(&bytes).ok())
        .map(|file| file.subscriptions)
        .unwrap_or_default()
}

fn save_subscriptions(
    data_dir: &Path,
    owner: &str,
    subscriptions: Vec<Subscription>,
) -> Result<(), String> {
    let path = subscriptions_path(data_dir, owner);
    let parent = path.parent().ok_or("Invalid subscription path")?;
    std::fs::create_dir_all(parent).map_err(|_| "Unable to save notification devices")?;
    // NamedTempFile is created 0600, so the persisted file stays private.
    let file = tempfile::NamedTempFile::new_in(parent)
        .map_err(|_| "Unable to save notification devices")?;
    serde_json::to_writer(file.as_file(), &SubscriptionFile { subscriptions })
        .map_err(|_| "Unable to save notification devices")?;
    file.as_file()
        .sync_all()
        .map_err(|_| "Unable to save notification devices")?;
    file.persist(&path)
        .map_err(|_| "Unable to save notification devices")?;
    Ok(())
}

/// Only HTTPS endpoints at the browser push services; the server never posts anywhere else.
pub(crate) fn valid_endpoint(endpoint: &str) -> bool {
    let Ok(url) = url::Url::parse(endpoint) else {
        return false;
    };
    endpoint.len() <= 2048
        && url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && url.host_str().is_some_and(|host| {
            PUSH_HOSTS
                .iter()
                .any(|allowed| host == *allowed || host.ends_with(&format!(".{allowed}")))
        })
}

fn decoded(value: &str, length: usize) -> Option<Vec<u8>> {
    B64.decode(value.trim_end_matches('='))
        .ok()
        .filter(|bytes| bytes.len() == length)
}

// ---------------------------------------------------------------------------------------------
// Delivery

#[async_trait]
pub(crate) trait PushTransport: Send + Sync {
    /// Returns the push service's HTTP status.
    async fn post(
        &self,
        endpoint: &str,
        headers: Vec<(&'static str, String)>,
        body: Vec<u8>,
    ) -> Result<u16, String>;
}

struct HttpTransport(reqwest::Client);

#[async_trait]
impl PushTransport for HttpTransport {
    async fn post(
        &self,
        endpoint: &str,
        headers: Vec<(&'static str, String)>,
        body: Vec<u8>,
    ) -> Result<u16, String> {
        let mut request = self.0.post(endpoint).body(body);
        for (name, value) in headers {
            request = request.header(name, value);
        }
        request
            .send()
            .await
            .map(|response| response.status().as_u16())
            .map_err(|_| "Push service unreachable".into())
    }
}

#[derive(Default)]
struct Delivery {
    last_sent: HashMap<(String, String), Instant>,
    delayed: HashMap<(String, String), Attention>,
    visible: HashMap<(String, String), Instant>,
}

struct PushService {
    transport: Arc<dyn PushTransport>,
    window: Duration,
    delivery: Mutex<Delivery>,
    subscriptions: Mutex<()>,
}

static SERVICES: LazyLock<Mutex<HashMap<PathBuf, Arc<PushService>>>> =
    LazyLock::new(Default::default);

fn service(data_dir: &Path) -> Arc<PushService> {
    let mut services = SERVICES.lock().unwrap_or_else(|e| e.into_inner());
    services
        .entry(data_dir.to_path_buf())
        .or_insert_with(|| {
            let client = reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(15))
                .build()
                .unwrap_or_default();
            Arc::new(PushService {
                transport: Arc::new(HttpTransport(client)),
                window: THROTTLE,
                delivery: Mutex::new(Delivery::default()),
                subscriptions: Mutex::new(()),
            })
        })
        .clone()
}

#[cfg(test)]
pub(crate) fn install_transport_for_test(data_dir: &Path, transport: Arc<dyn PushTransport>) {
    install_for_test(data_dir, transport, THROTTLE);
}

#[cfg(test)]
pub(crate) fn install_for_test(
    data_dir: &Path,
    transport: Arc<dyn PushTransport>,
    window: Duration,
) {
    SERVICES.lock().unwrap().insert(
        data_dir.to_path_buf(),
        Arc::new(PushService {
            transport,
            window,
            delivery: Mutex::new(Delivery::default()),
            subscriptions: Mutex::new(()),
        }),
    );
}

fn subject() -> String {
    std::env::var("TERMINAL_V4_PUSH_SUBJECT")
        .ok()
        .filter(|value| value.starts_with("mailto:") || value.starts_with("https://"))
        .unwrap_or_else(|| "mailto:web-push@example.com".into())
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs())
        .unwrap_or_default()
}

/// Sends one payload to each subscription, removing ones the push service says are gone.
async fn deliver(
    data_dir: &Path,
    owner: &str,
    payload: &Value,
    only: Option<&str>,
    skip_visible: bool,
) -> Delivered {
    let service = service(data_dir);
    let subscriptions: Vec<_> = load_subscriptions(data_dir, owner)
        .into_iter()
        .filter(|subscription| only.is_none_or(|endpoint| subscription.endpoint == endpoint))
        .filter(|subscription| {
            !skip_visible || {
                let delivery = service.delivery.lock().unwrap_or_else(|e| e.into_inner());
                !delivery
                    .visible
                    .get(&(owner.to_owned(), subscription.endpoint.clone()))
                    .is_some_and(|seen| seen.elapsed() < PRESENCE_TTL)
            }
        })
        .collect();
    if subscriptions.is_empty() {
        return Delivered::default();
    }
    let keys = match VapidKeys::load_or_create(data_dir) {
        Ok(keys) => keys,
        Err(error) => {
            tracing::warn!(%error, "Push notifications are unavailable");
            return Delivered {
                problem: Some(error),
                ..Delivered::default()
            };
        }
    };
    let urgent = matches!(payload["kind"].as_str(), Some("approval" | "question"));
    let body = payload.to_string();
    let (mut sent, mut gone, mut problem) = (0, Vec::new(), None);
    for subscription in subscriptions {
        let message = (|| {
            let ua_public = decoded(&subscription.p256dh, 65).ok_or("Invalid device key")?;
            let auth = decoded(&subscription.auth, 16).ok_or("Invalid device secret")?;
            let encrypted = encrypt(body.as_bytes(), &ua_public, &auth)?;
            let authorization =
                keys.authorization(&subscription.endpoint, &subject(), now_secs())?;
            Ok::<_, String>((encrypted, authorization))
        })();
        let (encrypted, authorization) = match message {
            Ok(message) => message,
            Err(error) => {
                problem = Some(error);
                continue;
            }
        };
        let host = url::Url::parse(&subscription.endpoint)
            .ok()
            .and_then(|url| url.host_str().map(str::to_owned))
            .unwrap_or_default();
        let headers = vec![
            ("authorization", authorization),
            ("content-encoding", "aes128gcm".to_owned()),
            ("content-type", "application/octet-stream".to_owned()),
            ("ttl", "3600".to_owned()),
            ("urgency", if urgent { "high" } else { "normal" }.to_owned()),
        ];
        match service
            .transport
            .post(&subscription.endpoint, headers, encrypted)
            .await
        {
            Ok(200..=299) => sent += 1,
            outcome => {
                if matches!(outcome, Ok(404 | 410)) {
                    gone.push(subscription.endpoint);
                }
                let detail = match outcome {
                    Ok(status) => format!("{host} answered HTTP {status}"),
                    Err(error) => format!("{host}: {error}"),
                };
                tracing::warn!(%detail, "Push service did not accept a notification");
                problem = Some(detail);
            }
        }
    }
    if !gone.is_empty() {
        let _guard = service
            .subscriptions
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let kept = load_subscriptions(data_dir, owner)
            .into_iter()
            .filter(|subscription| !gone.contains(&subscription.endpoint))
            .collect();
        let _ = save_subscriptions(data_dir, owner, kept);
    }
    Delivered { sent, problem }
}

#[derive(Debug, Default)]
struct Delivered {
    sent: usize,
    problem: Option<String>,
}

async fn notify(
    data_dir: PathBuf,
    owner: String,
    session_id: String,
    title: String,
    attention: Attention,
) {
    let service = service(&data_dir);
    let key = (owner.clone(), session_id.clone());
    let decision = {
        let mut delivery = service.delivery.lock().unwrap_or_else(|e| e.into_inner());
        let decision = throttle(
            delivery.last_sent.get(&key).copied(),
            Instant::now(),
            attention,
            service.window,
        );
        match decision {
            Throttle::Send => {
                delivery.last_sent.insert(key.clone(), Instant::now());
            }
            Throttle::Delay(_) => {
                // One delayed notice per thread is enough; a second would only repeat it.
                if delivery.delayed.insert(key.clone(), attention).is_some() {
                    return;
                }
            }
            Throttle::Skip => return,
        }
        decision
    };
    if let Throttle::Delay(wait) = decision {
        tokio::time::sleep(wait).await;
        let still_wanted = {
            let mut delivery = service.delivery.lock().unwrap_or_else(|e| e.into_inner());
            let pending = delivery.delayed.remove(&key);
            if pending.is_some() {
                delivery.last_sent.insert(key.clone(), Instant::now());
            }
            pending
        };
        let Some(attention) = still_wanted else {
            return;
        };
        let payload = payload(attention, &session_id, &title);
        deliver(&data_dir, &owner, &payload, None, true).await;
        return;
    }
    let payload = payload(attention, &session_id, &title);
    deliver(&data_dir, &owner, &payload, None, true).await;
}

/// Called for every recorded structured event; does no I/O before spawning.
pub(crate) fn observe(
    data_dir: &Path,
    owner: &str,
    session_id: &str,
    title: &str,
    access_mode: Option<&str>,
    event: &StructuredSessionEvent,
) {
    if answers_attention(event) {
        if let Some(service) = SERVICES
            .lock()
            .ok()
            .and_then(|services| services.get(data_dir).cloned())
        {
            let mut delivery = service.delivery.lock().unwrap_or_else(|e| e.into_inner());
            delivery
                .delayed
                .remove(&(owner.to_owned(), session_id.to_owned()));
        }
        return;
    }
    let Some(attention) = attention_for(event, access_mode) else {
        return;
    };
    if tokio::runtime::Handle::try_current().is_err() {
        return;
    }
    tokio::spawn(notify(
        data_dir.to_path_buf(),
        owner.to_owned(),
        session_id.to_owned(),
        title.to_owned(),
        attention,
    ));
}

// ---------------------------------------------------------------------------------------------
// Routes

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SubscriptionKeys {
    p256dh: String,
    auth: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SubscribeInput {
    endpoint: String,
    keys: SubscriptionKeys,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EndpointInput {
    endpoint: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PresenceInput {
    endpoint: String,
    visible: bool,
}

fn status(data_dir: &Path, owner: &str, public_key: String) -> Value {
    json!({
        "publicKey": public_key,
        "subscriptions": load_subscriptions(data_dir, owner).len(),
    })
}

async fn get_status(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
) -> Result<Json<Value>, ApiError> {
    let data_dir = state.config().data_dir.clone();
    let keys = VapidKeys::load_or_create(&data_dir).map_err(ApiError::internal)?;
    Ok(Json(status(&data_dir, &user.user_id, keys.public_key())))
}

async fn subscribe(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    Json(input): Json<SubscribeInput>,
) -> Result<Json<Value>, ApiError> {
    if !valid_endpoint(&input.endpoint) {
        let host = url::Url::parse(&input.endpoint)
            .ok()
            .and_then(|url| url.host_str().map(str::to_owned))
            .unwrap_or_else(|| "this address".into());
        return Err(ApiError::bad_request(format!(
            "Push notifications through {host} are not supported"
        )));
    }
    if decoded(&input.keys.p256dh, 65).is_none_or(|key| peer_key(&key).is_err())
        || decoded(&input.keys.auth, 16).is_none()
    {
        return Err(ApiError::bad_request(
            "This browser's push subscription is not supported",
        ));
    }
    let data_dir = state.config().data_dir.clone();
    let keys = VapidKeys::load_or_create(&data_dir).map_err(ApiError::internal)?;
    let service = service(&data_dir);
    {
        let _guard = service
            .subscriptions
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut subscriptions: Vec<_> = load_subscriptions(&data_dir, &user.user_id)
            .into_iter()
            .filter(|subscription| subscription.endpoint != input.endpoint)
            .collect();
        subscriptions.push(Subscription {
            endpoint: input.endpoint,
            p256dh: input.keys.p256dh,
            auth: input.keys.auth,
            created_at: now_secs(),
        });
        let excess = subscriptions.len().saturating_sub(MAX_SUBSCRIPTIONS);
        subscriptions.drain(..excess);
        save_subscriptions(&data_dir, &user.user_id, subscriptions).map_err(ApiError::internal)?;
    }
    Ok(Json(status(&data_dir, &user.user_id, keys.public_key())))
}

async fn unsubscribe(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    Json(input): Json<EndpointInput>,
) -> Result<Json<Value>, ApiError> {
    let data_dir = state.config().data_dir.clone();
    let keys = VapidKeys::load_or_create(&data_dir).map_err(ApiError::internal)?;
    let service = service(&data_dir);
    {
        let _guard = service
            .subscriptions
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let subscriptions = load_subscriptions(&data_dir, &user.user_id);
        if subscriptions
            .iter()
            .any(|subscription| subscription.endpoint == input.endpoint)
        {
            let kept = subscriptions
                .into_iter()
                .filter(|subscription| subscription.endpoint != input.endpoint)
                .collect();
            save_subscriptions(&data_dir, &user.user_id, kept).map_err(ApiError::internal)?;
        }
    }
    Ok(Json(status(&data_dir, &user.user_id, keys.public_key())))
}

/// The page reports when it is on screen so that device is not notified about what it shows.
async fn presence(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    Json(input): Json<PresenceInput>,
) -> Result<Json<Value>, ApiError> {
    if input.endpoint.len() > 2048 {
        return Err(ApiError::bad_request("Invalid endpoint"));
    }
    let service = service(&state.config().data_dir);
    let mut delivery = service.delivery.lock().unwrap_or_else(|e| e.into_inner());
    let key = (user.user_id, input.endpoint);
    if input.visible {
        delivery.visible.insert(key, Instant::now());
    } else {
        delivery.visible.remove(&key);
    }
    delivery
        .visible
        .retain(|_, seen| seen.elapsed() < PRESENCE_TTL);
    Ok(Json(json!({ "ok": true })))
}

async fn send_test(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    Json(input): Json<EndpointInput>,
) -> Result<Json<Value>, ApiError> {
    let payload = json!({
        "title": "V4",
        "body": "Notifications are working.",
        "kind": "test",
        "tag": "v4-test",
        "url": "/",
    });
    let delivered = deliver(
        &state.config().data_dir,
        &user.user_id,
        &payload,
        Some(&input.endpoint),
        false,
    )
    .await;
    if delivered.sent == 0 {
        return Err(ApiError::bad_request(match delivered.problem {
            None => "This device is not subscribed".to_owned(),
            Some(problem) => format!("The test notification was not accepted ({problem})"),
        }));
    }
    let sent = delivered.sent;
    Ok(Json(json!({ "sent": sent })))
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/push", get(get_status))
        .route(
            "/api/push/subscription",
            axum::routing::put(subscribe).delete(unsubscribe),
        )
        .route("/api/push/presence", post(presence))
        .route("/api/push/test", post(send_test))
}

#[cfg(test)]
#[path = "web_push_tests.rs"]
pub(crate) mod tests;
