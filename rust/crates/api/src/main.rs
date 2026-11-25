use std::time::Duration;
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
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    let result = runtime.block_on(run());
    // Blocking work still running (a stuck file or process call) must not hold the exit.
    runtime.shutdown_timeout(RUNTIME_SHUTDOWN_BUDGET);
    result
}

async fn run() -> Result<(), Box<dyn std::error::Error>> {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    if arguments
        .first()
        .is_some_and(|argument| argument == "agent")
    {
        let config = AppConfig::from_env();
        let outcome = terminal_v4_api::v4_agent::run(&config.data_dir, &arguments[1..]).await;
        let exit_code = match outcome {
            Ok(code) => code,
            Err(message) => {
                eprintln!("{message}");
                1
            }
        };
        std::process::exit(exit_code);
    }
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| EnvFilter::new("terminal_v4_api=info")),
        )
        .init();

    let config = AppConfig::from_env();
    config.validate_runtime()?;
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

    let shutdown_state = state.clone();
    let (cleaned, cleanup_done) = tokio::sync::oneshot::channel();
    let server = axum::serve(listener, app(state)).with_graceful_shutdown(async move {
        shutdown_signal().await;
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
