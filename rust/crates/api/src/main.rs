use std::time::Duration;
use terminal_v4_api::tailscale_gateway::{self, GatewayConfig};
use terminal_v4_api::{app, ApiState};
use terminal_v4_core::AppConfig;
use tracing_subscriber::EnvFilter;

// The Mac app force-kills the server 15 seconds after SIGTERM. Cleanup,
// connection drain and runtime teardown together stay inside that window, so
// shutdown ends on our terms; agents it cannot stop in time are swept on the
// next start.
const SHUTDOWN_CLEANUP_BUDGET: Duration = Duration::from_secs(10);
const SHUTDOWN_DRAIN_BUDGET: Duration = Duration::from_secs(2);
const RUNTIME_SHUTDOWN_BUDGET: Duration = Duration::from_secs(1);

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    // Before any thread starts: read the phone gateway settings and keep them from children.
    let gateway = GatewayConfig::take_from_env();
    if arguments
        .first()
        .is_some_and(|argument| argument == "tailscale-gateway")
    {
        return run_gateway_only(gateway);
    }
    let agent = arguments
        .first()
        .is_some_and(|argument| argument == "agent");
    #[cfg(unix)]
    if arguments
        .first()
        .is_some_and(|argument| argument == "rebind-identity")
    {
        std::process::exit(terminal_v4_api::rebind::run(
            &arguments[1..],
            &AppConfig::from_env().data_dir,
        ));
    }
    let mut config = AppConfig::from_env();
    if !agent {
        config.jwt_secret = terminal_v4_api::server_secrets::resolve_jwt_secret(&config.data_dir)?;
    }
    // Before any thread starts: terminals, agents and their tools must not inherit secrets.
    terminal_v4_api::server_secrets::withhold_from_children();
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    if agent {
        let outcome = runtime.block_on(terminal_v4_api::v4_agent::run(
            &config.data_dir,
            &arguments[1..],
        ));
        let exit_code = match outcome {
            Ok(code) => code,
            Err(message) => {
                eprintln!("{message}");
                1
            }
        };
        std::process::exit(exit_code);
    }
    let result = runtime.block_on(serve(config, if agent { None } else { gateway }));
    // Blocking work still running (a stuck file or process call) must not hold the exit.
    runtime.shutdown_timeout(RUNTIME_SHUTDOWN_BUDGET);
    result
}

/// `terminal-v4-api tailscale-gateway`: only the phone gateway, for a server the Mac app did
/// not start itself. Forwards to `TAILSCALE_UPSTREAM_PORT` (default 3030) on loopback.
fn run_gateway_only(
    gateway: Option<Result<GatewayConfig, String>>,
) -> Result<(), Box<dyn std::error::Error>> {
    let config = gateway.unwrap_or_else(|| Err(format!("Set {}", tailscale_gateway::BIND_VAR)))?;
    let upstream = std::net::SocketAddr::from((
        std::net::Ipv4Addr::LOCALHOST,
        config.upstream_port().unwrap_or(3030),
    ));
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    runtime.block_on(async move {
        let listener = tokio::net::TcpListener::bind(config.bind_addr())
            .await
            .map_err(|_| {
                "Tailscale app gateway could not start. Check its configuration and loopback ports."
            })?;
        eprintln!(
            "Tailscale app gateway listening on {}",
            listener.local_addr()?
        );
        // Stop at once on a signal instead of draining open streams, as the Node gateway did.
        tokio::select! {
            result = tailscale_gateway::serve(listener, &config, upstream, std::future::pending()) => result?,
            () = shutdown_signal() => {}
        }
        Ok::<_, Box<dyn std::error::Error>>(())
    })?;
    // Open tunnels end with the process, as the Node gateway destroyed its sockets on stop.
    runtime.shutdown_timeout(Duration::ZERO);
    Ok(())
}

async fn serve(
    config: AppConfig,
    gateway: Option<Result<GatewayConfig, String>>,
) -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| EnvFilter::new("terminal_v4_api=info")),
        )
        .init();

    config.validate_runtime()?;
    // Held until this process exits: it is what lets `rebind-identity` and a second server see this one.
    #[cfg(unix)]
    let _instance_lock = terminal_v4_api::rebind::hold_instance_lock(&config.data_dir)?;
    let state = ApiState::new_runtime(config.clone())?;
    #[cfg(all(unix, feature = "supervised-input-preview"))]
    if std::env::var("TERMINAL_V4_SUPERVISED_INPUT_FIXTURE").as_deref() == Ok("1") {
        state.enable_supervised_input_loopback_fixture()?;
    }
    state
        .terminal_manager()
        .recover_orphaned_tmux_sessions()
        .await;
    terminal_v4_api::workspace_tasks::start_worker(state.clone());
    let listener = tokio::net::TcpListener::bind(config.bind_addr()).await?;

    terminal_v4_api::start_services(&state);
    tracing::info!(address = %config.bind_addr(), "Rust API listening");

    let (stop_gateway, gateway_stopping) = tokio::sync::watch::channel(false);
    match gateway {
        Some(Ok(gateway)) => {
            let upstream = tailscale_gateway::upstream_for(listener.local_addr()?);
            tailscale_gateway::spawn(gateway, upstream, gateway_stopping);
        }
        Some(Err(error)) => {
            tracing::error!(%error, "Tailscale app gateway is off: invalid settings")
        }
        None => {}
    }

    let shutdown_state = state.clone();
    let (cleaned, cleanup_done) = tokio::sync::oneshot::channel();
    let server = axum::serve(
        listener,
        app(state).into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        shutdown_signal().await;
        let _ = stop_gateway.send(true);
        if tokio::time::timeout(
            SHUTDOWN_CLEANUP_BUDGET,
            terminal_v4_api::shutdown_services(&shutdown_state),
        )
        .await
        .is_err()
        {
            tracing::warn!("Shutdown cleanup did not finish in time; leftover agents are stopped on the next start");
        }
        let _ = cleaned.send(());
    });
    // Graceful shutdown otherwise waits for every open request, including a
    // stalled client or a long-held approval call.
    let drain_deadline = async {
        if cleanup_done.await.is_ok() {
            tokio::time::sleep(SHUTDOWN_DRAIN_BUDGET).await;
        } else {
            std::future::pending::<()>().await;
        }
    };
    tokio::select! {
        result = server => result?,
        () = drain_deadline => tracing::warn!("Open connections did not close in time; exiting"),
    }

    Ok(())
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        if let Ok(mut terminate) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {}
                _ = terminate.recv() => {}
            }
            return;
        }
    }
    let _ = tokio::signal::ctrl_c().await;
}
