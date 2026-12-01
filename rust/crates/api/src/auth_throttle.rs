//! In-memory throttle for sign-in attempts.
//!
//! Failures are counted per (client address, account name) and per client address. After a few
//! free failures every further failure doubles the wait, up to a fifteen-minute cap, and a success
//! clears the (address, account) count. Both tables are bounded, and a full table drops the least
//! useful entry first, so unknown names or addresses cannot grow memory or push out an active lock.
//! Nothing is stored on disk, so a restart starts clean and no existing sign-in is affected.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::json;

const PAIR_FREE_FAILURES: u32 = 5;
const ADDRESS_FREE_FAILURES: u32 = 20;
const FIRST_WAIT: Duration = Duration::from_secs(30);
const MAX_WAIT: Duration = Duration::from_secs(15 * 60);
const FORGET_AFTER: Duration = Duration::from_secs(30 * 60);
const MAX_ENTRIES: usize = 4096;
const MAX_NAME_CHARS: usize = 128;

/// Account name used for the refresh route, which has no name to count against.
pub(crate) const REFRESH_SCOPE: &str = "\u{0}refresh";

#[derive(Clone, Copy)]
pub(crate) struct Limits {
    pair_free: u32,
    address_free: u32,
    first_wait: Duration,
    max_wait: Duration,
    forget_after: Duration,
    max_entries: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            pair_free: PAIR_FREE_FAILURES,
            address_free: ADDRESS_FREE_FAILURES,
            first_wait: FIRST_WAIT,
            max_wait: MAX_WAIT,
            forget_after: FORGET_AFTER,
            max_entries: MAX_ENTRIES,
        }
    }
}

#[derive(Clone, Copy)]
struct Entry {
    failures: u32,
    blocked_until: Option<Instant>,
    last_failure: Instant,
}

#[derive(Default)]
struct Tables {
    pairs: HashMap<String, Entry>,
    addresses: HashMap<String, Entry>,
}

pub(crate) struct SignInThrottle {
    limits: Limits,
    tables: Mutex<Tables>,
}

impl Default for SignInThrottle {
    fn default() -> Self {
        Self::with_limits(Limits::default())
    }
}

impl SignInThrottle {
    pub(crate) fn with_limits(limits: Limits) -> Self {
        Self {
            limits,
            tables: Mutex::new(Tables::default()),
        }
    }

    /// `Err(wait)` while this address, or this address with this account name, is locked.
    pub(crate) fn check(&self, now: Instant, name: &str, address: &str) -> Result<(), Duration> {
        let Ok(tables) = self.tables.lock() else {
            return Ok(());
        };
        let pair = tables.pairs.get(&pair_key(address, name));
        let address = tables.addresses.get(address);
        let wait = [pair, address]
            .into_iter()
            .flatten()
            .filter_map(|entry| entry.blocked_until)
            .filter_map(|until| until.checked_duration_since(now))
            .max();
        wait.filter(|wait| !wait.is_zero()).map_or(Ok(()), Err)
    }

    pub(crate) fn record_failure(&self, now: Instant, name: &str, address: &str) {
        let Ok(mut tables) = self.tables.lock() else {
            return;
        };
        let limits = self.limits;
        let key = pair_key(address, name);
        bump(&mut tables.pairs, key, now, limits.pair_free, &limits);
        bump(
            &mut tables.addresses,
            address.to_string(),
            now,
            limits.address_free,
            &limits,
        );
    }

    /// A correct sign-in clears the count for that account from that address. The address-wide
    /// count is left to run out on its own, so one valid account cannot be used to reset it.
    pub(crate) fn record_success(&self, name: &str, address: &str) {
        if let Ok(mut tables) = self.tables.lock() {
            tables.pairs.remove(&pair_key(address, name));
        }
    }

    #[cfg(test)]
    fn entry_counts(&self) -> (usize, usize) {
        let tables = self.tables.lock().unwrap();
        (tables.pairs.len(), tables.addresses.len())
    }
}

fn pair_key(address: &str, name: &str) -> String {
    let name: String = name
        .trim()
        .chars()
        .take(MAX_NAME_CHARS)
        .flat_map(char::to_lowercase)
        .collect();
    format!("{address}\u{1}{name}")
}

fn bump(table: &mut HashMap<String, Entry>, key: String, now: Instant, free: u32, limits: &Limits) {
    if !table.contains_key(&key) && table.len() >= limits.max_entries {
        table.retain(|_, entry| now.duration_since(entry.last_failure) < limits.forget_after);
        if table.len() >= limits.max_entries {
            evict_one(table, now);
        }
    }
    let entry = table.entry(key).or_insert(Entry {
        failures: 0,
        blocked_until: None,
        last_failure: now,
    });
    if now.duration_since(entry.last_failure) >= limits.forget_after {
        entry.failures = 0;
    }
    entry.failures = entry.failures.saturating_add(1);
    entry.last_failure = now;
    entry.blocked_until = wait_for(entry.failures, free, limits).map(|wait| now + wait);
}

fn wait_for(failures: u32, free: u32, limits: &Limits) -> Option<Duration> {
    let over = failures.checked_sub(free)?;
    let doubled = limits
        .first_wait
        .checked_mul(2u32.checked_pow(over.min(20)).unwrap_or(u32::MAX))
        .unwrap_or(limits.max_wait);
    Some(doubled.min(limits.max_wait))
}

/// Drops an entry that is not locked (oldest first); when every entry is locked, the one that
/// unlocks soonest.
fn evict_one(table: &mut HashMap<String, Entry>, now: Instant) {
    let idle = table
        .iter()
        .filter(|(_, entry)| entry.blocked_until.is_none_or(|until| until <= now))
        .min_by_key(|(_, entry)| entry.last_failure)
        .map(|(key, _)| key.clone());
    let victim = idle.or_else(|| {
        table
            .iter()
            .min_by_key(|(_, entry)| entry.blocked_until)
            .map(|(key, _)| key.clone())
    });
    if let Some(key) = victim {
        table.remove(&key);
    }
}

/// The caller's address. The socket peer is authoritative; only when it is this computer (the
/// browser, the dev proxy or the Tailscale gateway) is a forwarded address believed, since only
/// then did a trusted hop add it.
pub(crate) fn client_address(peer: Option<SocketAddr>, headers: &HeaderMap) -> String {
    let Some(peer) = peer else {
        return "unknown".into();
    };
    let peer = peer.ip().to_canonical();
    if !peer.is_loopback() {
        return peer.to_string();
    }
    headers
        .get("x-forwarded-for")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.rsplit(',').next())
        .and_then(|last| last.trim().parse::<IpAddr>().ok())
        .map_or_else(|| peer.to_string(), |ip| ip.to_canonical().to_string())
}

pub(crate) fn wait_text(wait: Duration) -> String {
    let seconds = wait.as_secs() + u64::from(wait.subsec_nanos() > 0);
    if seconds < 60 {
        format!("{seconds} second{}", if seconds == 1 { "" } else { "s" })
    } else {
        let minutes = seconds.div_ceil(60);
        format!("{minutes} minute{}", if minutes == 1 { "" } else { "s" })
    }
}

/// A 429 that tells the caller how long to wait, in the header and in the message.
pub(crate) fn too_many_attempts(wait: Duration) -> Response {
    let seconds = (wait.as_secs() + u64::from(wait.subsec_nanos() > 0)).max(1);
    let mut response = (
        StatusCode::TOO_MANY_REQUESTS,
        Json(json!({
            "error": format!(
                "Too many sign-in attempts. Try again in {}.",
                wait_text(wait)
            ),
            "retryAfterSeconds": seconds,
        })),
    )
        .into_response();
    if let Ok(value) = HeaderValue::from_str(&seconds.to_string()) {
        response.headers_mut().insert(header::RETRY_AFTER, value);
    }
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    const ADDRESS: &str = "203.0.113.7";

    fn throttle() -> SignInThrottle {
        SignInThrottle::default()
    }

    fn fail(throttle: &SignInThrottle, now: Instant, name: &str, address: &str, times: u32) {
        for _ in 0..times {
            throttle.record_failure(now, name, address);
        }
    }

    #[test]
    fn five_failures_are_free_and_the_sixth_attempt_waits_thirty_seconds() {
        let throttle = throttle();
        let now = Instant::now();
        fail(&throttle, now, "owner", ADDRESS, 4);
        assert_eq!(throttle.check(now, "owner", ADDRESS), Ok(()));
        fail(&throttle, now, "owner", ADDRESS, 1);

        assert_eq!(
            throttle.check(now, "owner", ADDRESS),
            Err(Duration::from_secs(30))
        );
    }

    #[test]
    fn each_further_failure_doubles_the_wait_up_to_fifteen_minutes() {
        let throttle = throttle();
        let mut now = Instant::now();
        let mut waits = Vec::new();
        for _ in 0..12 {
            fail(&throttle, now, "owner", ADDRESS, 1);
            let wait = throttle.check(now, "owner", ADDRESS).err();
            waits.push(wait.map(|wait| wait.as_secs()));
            now += wait.unwrap_or_default();
        }

        assert_eq!(
            waits,
            vec![
                None,
                None,
                None,
                None,
                Some(30),
                Some(60),
                Some(120),
                Some(240),
                Some(480),
                Some(900),
                Some(900),
                Some(900)
            ]
        );
    }

    #[test]
    fn the_lock_ends_when_the_wait_has_passed() {
        let throttle = throttle();
        let now = Instant::now();
        fail(&throttle, now, "owner", ADDRESS, 5);

        assert_eq!(
            throttle.check(now + Duration::from_secs(31), "owner", ADDRESS),
            Ok(())
        );
    }

    #[test]
    fn success_clears_that_account_from_that_address_only() {
        let throttle = throttle();
        let now = Instant::now();
        fail(&throttle, now, "owner", ADDRESS, 5);
        fail(&throttle, now, "guest", ADDRESS, 5);
        throttle.record_success("owner", ADDRESS);

        assert_eq!(
            (
                throttle.check(now, "owner", ADDRESS),
                throttle.check(now, "guest", ADDRESS).is_err()
            ),
            (Ok(()), true)
        );
    }

    #[test]
    fn a_lock_on_one_address_does_not_stop_the_owner_signing_in_elsewhere() {
        let throttle = throttle();
        let now = Instant::now();
        fail(&throttle, now, "owner", "198.51.100.9", 8);

        assert_eq!(throttle.check(now, "owner", ADDRESS), Ok(()));
    }

    #[test]
    fn many_account_names_from_one_address_lock_the_address() {
        let throttle = throttle();
        let now = Instant::now();
        for index in 0..20 {
            fail(&throttle, now, &format!("name-{index}"), ADDRESS, 1);
        }

        assert_eq!(
            throttle.check(now, "someone-new", ADDRESS),
            Err(Duration::from_secs(30))
        );
    }

    #[test]
    fn account_names_are_trimmed_case_folded_and_length_capped() {
        let throttle = throttle();
        let now = Instant::now();
        fail(&throttle, now, "  Owner ", ADDRESS, 5);
        let long = "x".repeat(MAX_NAME_CHARS + 50);
        fail(&throttle, now, &long, ADDRESS, 5);

        assert_eq!(
            (
                throttle.check(now, "owner", ADDRESS).is_err(),
                throttle
                    .check(now, &"x".repeat(MAX_NAME_CHARS + 900), ADDRESS)
                    .is_err()
            ),
            (true, true)
        );
    }

    #[test]
    fn idle_failures_are_forgotten() {
        let throttle = throttle();
        let now = Instant::now();
        fail(&throttle, now, "owner", ADDRESS, 4);
        let later = now + FORGET_AFTER + Duration::from_secs(1);
        fail(&throttle, later, "owner", ADDRESS, 1);

        assert_eq!(throttle.check(later, "owner", ADDRESS), Ok(()));
    }

    #[test]
    fn full_tables_stay_bounded_and_keep_active_locks() {
        let throttle = SignInThrottle::with_limits(Limits {
            max_entries: 8,
            ..Limits::default()
        });
        let now = Instant::now();
        fail(&throttle, now, "owner", "198.51.100.1", 5);
        for index in 0..100 {
            throttle.record_failure(
                now + Duration::from_millis(index),
                &format!("junk-{index}"),
                &format!("192.0.2.{index}"),
            );
        }

        assert_eq!(
            (
                throttle.entry_counts(),
                throttle.check(now, "owner", "198.51.100.1").is_err()
            ),
            ((8, 8), true)
        );
    }

    #[test]
    fn a_loopback_peer_may_name_the_real_caller_but_other_peers_may_not() {
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-forwarded-for",
            HeaderValue::from_static("1.1.1.1, 100.64.0.9"),
        );
        let loopback: SocketAddr = "127.0.0.1:5000".parse().unwrap();
        let mapped: SocketAddr = "[::ffff:127.0.0.1]:5000".parse().unwrap();
        let remote: SocketAddr = "203.0.113.9:5000".parse().unwrap();

        assert_eq!(
            (
                client_address(Some(loopback), &headers),
                client_address(Some(mapped), &headers),
                client_address(Some(remote), &headers),
                client_address(Some(loopback), &HeaderMap::new()),
                client_address(None, &headers)
            ),
            (
                "100.64.0.9".to_string(),
                "100.64.0.9".to_string(),
                "203.0.113.9".to_string(),
                "127.0.0.1".to_string(),
                "unknown".to_string()
            )
        );
    }

    #[test]
    fn the_refusal_names_the_wait_in_the_header_and_the_message() {
        let response = too_many_attempts(Duration::from_secs(95));

        assert_eq!(
            (
                response.status(),
                response
                    .headers()
                    .get(header::RETRY_AFTER)
                    .and_then(|value| value.to_str().ok())
                    .map(str::to_string),
                wait_text(Duration::from_secs(95)),
                wait_text(Duration::from_secs(1)),
                wait_text(Duration::from_secs(45))
            ),
            (
                StatusCode::TOO_MANY_REQUESTS,
                Some("95".to_string()),
                "2 minutes".to_string(),
                "1 second".to_string(),
                "45 seconds".to_string()
            )
        );
    }
}
