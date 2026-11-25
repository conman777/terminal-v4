//! The Mac app force-kills the server 15 seconds after SIGTERM, so graceful
//! shutdown must finish first even while a client holds a request open.
#![cfg(unix)]

use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;

const MAC_APP_GRACE: Duration = Duration::from_secs(15);

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

#[tokio::test]
async fn sigterm_exits_before_the_mac_app_grace_period_with_a_stalled_request() {
    let data = tempfile::tempdir().unwrap();
    let port = free_port();
    let mut server = tokio::process::Command::new(env!("CARGO_BIN_EXE_terminal-v4-api"))
        .env_clear()
        .env("HOST", "127.0.0.1")
        .env("PORT", port.to_string())
        .env("JWT_SECRET", "bounded-shutdown-test-secret")
        .env("TERMINAL_DATA_DIR", data.path())
        .env("HOME", data.path())
        .env("PATH", "/usr/bin:/bin")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(20);
    let mut stalled = loop {
        match tokio::net::TcpStream::connect(("127.0.0.1", port)).await {
            Ok(stream) => break stream,
            Err(_) if Instant::now() < deadline => {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            Err(error) => panic!("server did not start: {error}"),
        }
    };
    // A request whose body never arrives keeps its connection in flight.
    stalled
        .write_all(b"POST /api/auth/login HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{")
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(500)).await;
    let signalled = Instant::now();
    unsafe {
        libc::kill(server.id().unwrap() as i32, libc::SIGTERM);
    }
    let exited = tokio::time::timeout(MAC_APP_GRACE, server.wait()).await;
    let elapsed = signalled.elapsed();
    drop(stalled);
    assert!(
        exited.is_ok_and(|status| status.is_ok()),
        "server was still running {elapsed:?} after SIGTERM"
    );
}
