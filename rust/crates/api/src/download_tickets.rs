//! Short-lived, single-use tickets for links the browser opens without being able to send headers
//! (file downloads, an image preview, the latency socket).
//!
//! A signed-in client asks for a ticket for one exact GET path and query. The ticket is random,
//! lives about a minute, works once, and only for that exact request and the account that asked.
//! Only a hash of it is kept, in memory, so a restart simply forgets any unused tickets. The
//! account's real access token never has to appear in a URL.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use axum::extract::Request;
use axum::http::{header, Method, StatusCode};
use axum::{extract::State, Extension, Json};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::auth::AuthenticatedUser;
use crate::state::AppState;
use crate::ApiError;

const TICKET_TTL: Duration = Duration::from_secs(60);
const MAX_TICKETS: usize = 1024;
const MAX_TARGET_BYTES: usize = 8 * 1024;
const TICKET_PARAM: &str = "ticket";

/// The only requests a ticket can be issued for.
const TICKET_PATHS: [&str; 3] = ["/api/files/download", "/api/fs/download", "/api/latency/ws"];

type Digest32 = [u8; 32];

/// A request as the server will see it once percent-encoding is undone: the path and the query
/// pairs in order. Browsers and proxies may encode a query differently from the client that asked
/// for the ticket (`'` against `%27`, `+` against `%20`), so the spelling is not compared.
#[derive(Debug, PartialEq, Eq)]
struct Target {
    path: String,
    query: Vec<(String, String)>,
}

impl Target {
    fn parse(target: &str) -> Self {
        let (path, query) = target.split_once('?').unwrap_or((target, ""));
        Self {
            path: path.to_string(),
            query: url::form_urlencoded::parse(query.as_bytes())
                .map(|(key, value)| (key.into_owned(), value.into_owned()))
                .collect(),
        }
    }
}

struct Ticket {
    user: AuthenticatedUser,
    target: Target,
    expires: Instant,
}

static TICKETS: Mutex<Option<HashMap<Digest32, Ticket>>> = Mutex::new(None);

fn digest(ticket: &str) -> Digest32 {
    Sha256::digest(ticket.as_bytes()).into()
}

/// The path (without query) of a ticketable request, as this server sees it. A request for a
/// paired environment goes through `/api/environments/{id}/proxy` and carries the same route.
pub(crate) fn ticket_route(target: &str) -> Option<&str> {
    let path = target.split(['?', '#']).next().unwrap_or_default();
    let route = match path.strip_prefix("/api/environments/") {
        Some(rest) => {
            let (id, rest) = rest.split_once('/')?;
            let route = rest.strip_prefix("proxy")?;
            (!id.is_empty() && !id.contains('/')).then_some(route)?
        }
        None => path,
    };
    TICKET_PATHS.contains(&route).then_some(route)
}

fn valid_target(target: &str) -> bool {
    target.len() <= MAX_TARGET_BYTES
        && target.starts_with('/')
        && !target.starts_with("//")
        && !target.contains('#')
        && !target.chars().any(|c| c.is_control() || c.is_whitespace())
        && ticket_route(target).is_some()
        && query_pairs(target).all(|pair| pair.split('=').next() != Some(TICKET_PARAM))
}

fn query_pairs(target: &str) -> impl Iterator<Item = &str> {
    target
        .split_once('?')
        .map(|(_, query)| query)
        .unwrap_or_default()
        .split('&')
        .filter(|pair| !pair.is_empty())
}

/// Splits `/path?query&ticket=abc` into (`/path?query`, `abc`). The ticket must be the last
/// parameter, which is how the client appends it; the rest is compared byte for byte.
pub(crate) fn split_ticket(path_and_query: &str) -> Option<(&str, &str)> {
    let (head, ticket) = path_and_query.rsplit_once(&format!("{TICKET_PARAM}="))?;
    let target = head.strip_suffix(['&', '?'])?;
    (!ticket.is_empty() && !ticket.contains(['&', '?', '=']))
        .then_some((target, ticket))
        .filter(|(target, _)| !target.is_empty())
}

pub(crate) fn issue(user: &AuthenticatedUser, target: &str, now: Instant) -> Option<String> {
    if !valid_target(target) {
        return None;
    }
    let ticket = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let mut guard = TICKETS.lock().ok()?;
    let entry = Ticket {
        user: user.clone(),
        target: Target::parse(target),
        expires: now + TICKET_TTL,
    };
    store(
        guard.get_or_insert_with(HashMap::new),
        digest(&ticket),
        entry,
        now,
        MAX_TICKETS,
    );
    Some(ticket)
}

/// Keeps the table bounded: expired tickets go first, then the one closest to expiry.
fn store(
    tickets: &mut HashMap<Digest32, Ticket>,
    key: Digest32,
    entry: Ticket,
    now: Instant,
    max: usize,
) {
    tickets.retain(|_, held| held.expires > now);
    while tickets.len() >= max {
        let Some(oldest) = tickets
            .iter()
            .min_by_key(|(_, held)| held.expires)
            .map(|(key, _)| *key)
        else {
            break;
        };
        tickets.remove(&oldest);
    }
    tickets.insert(key, entry);
}

/// Spends a ticket. It is removed whatever the outcome, so a wrong guess cannot be retried with
/// the same value, and it only succeeds for the exact request it was issued for.
pub(crate) fn redeem(ticket: &str, target: &str, now: Instant) -> Option<AuthenticatedUser> {
    let mut guard = TICKETS.lock().ok()?;
    let entry = guard.as_mut()?.remove(&digest(ticket))?;
    (entry.expires > now && entry.target == Target::parse(target)).then_some(entry.user)
}

/// The account behind a `?ticket=` on this request, if the ticket is good for it.
pub(crate) fn user_for_request(request: &Request) -> Option<AuthenticatedUser> {
    if request.headers().contains_key(header::AUTHORIZATION)
        || !matches!(*request.method(), Method::GET | Method::HEAD)
    {
        return None;
    }
    let (target, ticket) = split_ticket(request.uri().path_and_query()?.as_str())?;
    redeem(ticket, target, Instant::now())
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct TicketRequest {
    path: String,
}

/// `POST /api/download-tickets`. Whoever asks must already be allowed to make the request the
/// ticket is for: a paired device is checked against its own grant here, so a ticket can never
/// widen what a grant allows.
pub(crate) async fn create(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    headers: axum::http::HeaderMap,
    Json(input): Json<TicketRequest>,
) -> Result<Json<Value>, ApiError> {
    let route = ticket_route(&input.path)
        .filter(|_| valid_target(&input.path))
        .ok_or_else(|| {
            ApiError::bad_request("Downloads are the only requests that can use a ticket")
        })?;
    let bearer = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "));
    if let Some(token) = bearer.filter(|token| token.starts_with("tv4pair.")) {
        // A device grant never reaches another environment through this server's proxy.
        let direct = input.path.split('?').next() == Some(route);
        if !direct
            || crate::paired_environments::authorize_request(&state, token, "GET", route).is_none()
        {
            return Err(ApiError {
                status: StatusCode::FORBIDDEN,
                message: "This device is not allowed to make that request".into(),
            });
        }
    }
    let ticket = issue(&user, &input.path, Instant::now())
        .ok_or_else(|| ApiError::internal("Could not issue a download ticket"))?;
    Ok(Json(json!({
        "ticket": ticket,
        "expiresInSeconds": TICKET_TTL.as_secs(),
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn user(id: &str) -> AuthenticatedUser {
        AuthenticatedUser {
            user_id: id.into(),
            username: format!("{id}-name"),
        }
    }

    const TARGET: &str = "/api/files/download?path=%2Ftmp%2Fa%20b.txt";

    fn url_with(ticket: &str, target: &str) -> String {
        let joiner = if target.contains('?') { '&' } else { '?' };
        format!("{target}{joiner}ticket={ticket}")
    }

    #[test]
    fn a_ticket_works_once_for_the_exact_request_and_its_account() {
        let ticket = issue(&user("a"), TARGET, Instant::now()).unwrap();
        let spent = url_with(&ticket, TARGET);
        let (target, presented) = split_ticket(&spent).unwrap();

        let first = redeem(presented, target, Instant::now());
        let second = redeem(presented, target, Instant::now());

        assert_eq!(
            (
                first.map(|user| user.user_id),
                second.map(|user| user.user_id)
            ),
            (Some("a".to_string()), None)
        );
    }

    #[test]
    fn a_ticket_for_another_path_or_query_is_refused_and_burned() {
        let now = Instant::now();
        let ticket = issue(&user("a"), TARGET, now).unwrap();
        let other = "/api/files/download?path=%2Ftmp%2Fother.txt";

        let wrong = redeem(&ticket, other, now);
        let right_after = redeem(&ticket, TARGET, now);

        assert_eq!(
            (
                wrong.map(|user| user.user_id),
                right_after.map(|user| user.user_id)
            ),
            (None, None)
        );
    }

    #[test]
    fn the_spelling_of_the_query_does_not_matter_only_its_meaning() {
        let now = Instant::now();
        let asked = "/api/files/download?path=%2Ftmp%2Fit's%20a.txt";
        let respelled = "/api/files/download?path=%2Ftmp%2Fit%27s+a.txt";
        let other_file = "/api/files/download?path=%2Ftmp%2Fit%27s+b.txt";
        let extra_pair = "/api/files/download?path=%2Ftmp%2Fit%27s+a.txt&x=1";
        let tickets =
            [respelled, other_file, extra_pair].map(|_| issue(&user("a"), asked, now).unwrap());

        let outcomes = [respelled, other_file, extra_pair]
            .iter()
            .zip(&tickets)
            .map(|(sent, ticket)| redeem(ticket, sent, now).is_some())
            .collect::<Vec<_>>();

        assert_eq!(outcomes, vec![true, false, false]);
    }

    #[test]
    fn an_expired_ticket_is_refused() {
        let now = Instant::now();
        let ticket = issue(&user("a"), TARGET, now).unwrap();

        let late = redeem(&ticket, TARGET, now + TICKET_TTL + Duration::from_secs(1));

        assert!(late.is_none());
    }

    #[test]
    fn a_ticket_belongs_to_the_account_that_asked_for_it() {
        let now = Instant::now();
        let ticket_a = issue(&user("a"), TARGET, now).unwrap();
        let ticket_b = issue(&user("b"), TARGET, now).unwrap();

        assert_eq!(
            (
                redeem(&ticket_b, TARGET, now).map(|user| user.user_id),
                redeem(&ticket_a, TARGET, now).map(|user| user.user_id)
            ),
            (Some("b".to_string()), Some("a".to_string()))
        );
    }

    #[test]
    fn only_download_requests_can_be_ticketed() {
        let accepted = [
            "/api/files/download?path=%2Ftmp",
            "/api/fs/download?path=%2Ftmp",
            "/api/latency/ws",
            "/api/environments/env-1/proxy/api/files/download?path=%2Ftmp",
        ];
        let refused = [
            "/api/files/delete",
            "/api/terminal",
            "/api/files/download/../delete",
            "//evil.example/api/files/download",
            "/api/files/download#frag",
            "/api/files/download?path=a&ticket=x",
            "/api/environments//proxy/api/files/download",
            "/api/environments/e/api/files/download",
            "api/files/download",
            "",
        ];

        assert_eq!(
            (accepted.map(valid_target), refused.map(valid_target)),
            ([true; 4], [false; 10])
        );
    }

    #[test]
    fn splitting_needs_the_ticket_as_the_last_parameter() {
        assert_eq!(
            (
                split_ticket("/api/files/download?path=a&ticket=abc"),
                split_ticket("/api/latency/ws?ticket=abc"),
                split_ticket("/api/files/download?ticket=abc&path=a"),
                split_ticket("/api/files/download?path=a"),
                split_ticket("/api/files/download?path=a&ticket=")
            ),
            (
                Some(("/api/files/download?path=a", "abc")),
                Some(("/api/latency/ws", "abc")),
                None,
                None,
                None
            )
        );
    }

    #[test]
    fn the_store_stays_bounded_and_drops_the_oldest_first() {
        let now = Instant::now();
        let mut tickets = HashMap::new();
        for index in 0..20u8 {
            let entry = Ticket {
                user: user("flood"),
                target: Target::parse(TARGET),
                expires: now + Duration::from_secs(u64::from(index) + 1),
            };
            store(&mut tickets, digest(&index.to_string()), entry, now, 8);
        }

        let mut kept: Vec<u8> = (0..20u8)
            .filter(|index| tickets.contains_key(&digest(&index.to_string())))
            .collect();
        kept.sort_unstable();

        assert_eq!(kept, (12..20).collect::<Vec<u8>>());
    }
}
