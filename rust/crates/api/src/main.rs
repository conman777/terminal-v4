use terminal_v4_api::{app, ApiState};
use terminal_v4_core::AppConfig;
use tracing_subscriber::EnvFilter;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    let agent = arguments
        .first()
        .is_some_and(|argument| argument == "agent");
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
    runtime.block_on(serve(config))
}

async fn serve(config: AppConfig) -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| EnvFilter::new("terminal_v4_api=info")),
        )
        .init();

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
    axum::serve(
        listener,
        app(state).into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        shutdown_signal().await;
        terminal_v4_api::shutdown_services(&shutdown_state).await;
    })
    .await?;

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
