# Terminal v4 - Web-Based Terminal

A browser-based terminal emulator that provides remote access to your system's command line (cmd/PowerShell/bash) through a web interface. Built with full PTY (pseudo-terminal) support for interactive programs like `claude`, `python`, `vim`, and more.

## Features

- 🖥️ **Full PTY Support** - Run interactive programs (Claude CLI, Python REPL, vim, etc.) with optional tmux persistence
- 🎨 **xterm.js Terminal** - Professional terminal UI with ANSI colors and WebGL acceleration
- 🔄 **Multiple Sessions** - Create and manage unlimited terminal sessions with split-pane layouts
- 🤖 **Claude Code Integration** - Native Claude CLI with SSE streaming and multiple sessions
- 🔍 **Preview & DevTools** - Preview local dev servers with console, network, storage, and performance monitoring
- 📁 **File Management** - Upload, download, rename, delete, and unzip files
- 📊 **System Monitoring** - Real-time CPU, RAM, disk I/O stats with historical tracking
- 🎤 **Voice Input** - AI-powered voice-to-text with Groq Whisper
- 📱 **Mobile Optimized** - Touch gestures, mobile keybar, and responsive UI
- 📸 **Screenshots & Recording** - Capture screenshots and record videos of preview panels
- 📝 **Ideas & Bookmarks** - Jot rough ideas per project in the Ideas pad and turn them into plans; save commands as bookmarks
- 🌐 **Remote Access** - Access your terminal from any browser with JWT authentication

See [FEATURES.md](docs/FEATURES.md) for a comprehensive feature catalog.

## Agent workspace

The [Hermes and T3 inspired workspace](docs/features/HERMES_T3_WORKSPACE.md)
uses V4's own agent runtime alongside native Codex and Claude Code sessions. It
includes Git review/worktrees/checkpoints, parallel tasks and schedules,
saved/native history handoff, reviewed project knowledge, and [paired hosts with
native conversation/files rewind](docs/features/PAIRED_ENVIRONMENTS_AND_REWIND.md).
See [V4 runtime](docs/features/V4_RUNTIME.md) for provider setup and runtime
capabilities, and [Hermes compatibility](docs/features/HERMES_RUNTIME.md) for
history migration.

## Remote workspace

The [remote workspace guide](docs/features/REMOTE_WORKSPACE.md) covers named devices,
permission profiles, reconnect recovery, Windows background startup, resumable
transfers, guest invitations, session replay, service tunnels, self-hosted relay
connections and optional Windows desktop viewing/control. Use Environments for
host features and Workspace tools for transfers, sharing and replay.

## Requirements

- Node.js 20.19+ or 22.12+ (Node.js 22 recommended)
- Rust stable toolchain (`cargo`, `rustfmt`)
- On Windows, Strawberry Perl on `PATH` for the passkey/OpenSSL Rust build
- Windows (PowerShell/cmd), macOS, or Linux

## Quick Start

See [Quick Start Guide](docs/QUICK_START.md) for detailed setup instructions.

**TL;DR:**
1. From the repository root, install dependencies: `npm install && npm --prefix frontend install`
2. Set backend environment variables in the shell used to launch the API; see the [setup guide](docs/development/SETUP.md). Direct Rust startup reads the process environment.
3. From the repository root, start the Rust API: `npm run api:dev`
4. In another shell at the repository root, start the frontend: `npm run frontend:dev`
5. Open `http://localhost:5173` and create your first terminal!

For the production-style local path, build the frontend and use the Rust API as
the single app server:

```bash
npm run frontend:build
npm run api:dev
npm run app:verify
```

Then open `http://localhost:3020`. This is the same serving model used by the
desktop/native wrapper and avoids Vite dev-server transforms.

## Windows Desktop (Phase 1)

Terminal v4 now includes a Windows desktop wrapper scaffold using Tauri.

```bash
# From repo root
npm run desktop:dev
```

What this does:
- Stops any stale Windows desktop wrapper process before rebuild so the app binary is not locked
- Builds `frontend/dist` and the Rust API binary
- Starts the Rust backend in desktop local-only mode (`HOST=127.0.0.1`, `PORT=3020`)
- Launches a native Tauri window pointed at `http://localhost:3020`

To expose the desktop backend on your LAN during development, start it with:

```bash
TERMINAL_V4_SHARE_MODE=lan npm run desktop:dev
```

This switches the backend bind to `0.0.0.0:3020`. Set `JWT_SECRET` explicitly if you
want a stable secret across restarts.

Build command:

```bash
npm run desktop:build
```

See [Windows Desktop Development](docs/development/WINDOWS_DESKTOP_DEVELOPMENT.md) for full setup details.

## Project Structure

```
terminal-v4/
├── backend/              # Legacy Fastify server (reference only; not used at runtime)
│   ├── src/
│   │   ├── index.ts      # Main server entry point
│   │   ├── terminal/     # Terminal manager with PTY
│   │   └── routes/       # API route handlers & schemas
│   ├── test/             # Vitest test suite
│   └── package.json
├── frontend/             # React + Vite frontend
│   ├── src/
│   │   ├── App.jsx       # Main app with session sidebar & settings
│   │   ├── styles.css    # Application styles
│   │   └── components/
│   │       └── TerminalChat.jsx  # xterm.js integration
│   └── package.json
├── rust/                 # Axum API rewrite and shared Rust crates
│   ├── crates/api/       # Rust backend routes, preview tooling, auth, PTY orchestration
│   └── crates/core/      # Shared config/domain types
└── docs/
    ├── architecture/     # System architecture docs
    └── development/      # Setup and testing guides
```

## API Endpoints

### Terminal Management
- `POST /api/terminal` - Create new terminal session (accepts `cwd` for working directory)
- `GET /api/terminal` - List all terminal sessions
- `GET /api/terminal/:id/history` - Get terminal output history
- `GET /api/terminal/:id/ws` - WebSocket stream for real-time input/output
- `POST /api/terminal/:id/input` - Send input to terminal
- `DELETE /api/terminal/:id` - Close/terminate terminal session

### Health Check
- `GET /api/health` - Server health status

## Configuration

### Backend Environment Variables

- `PORT` - Backend server port (default: `3020`)
- `HOST` - Backend server host (default: `127.0.0.1`)
- `LOG_LEVEL` - Logging level (default: `info`)
- `TERMINAL_DATA_DIR` - Override backend data directory (default: platform app data, e.g. `%LOCALAPPDATA%/terminal-v4` on Windows)
- `JWT_SECRET` / `JWT_SECRET_FILE` - JWT signing secret; when neither is set the API generates one and keeps it at `<data_dir>/jwt-secret.key`
- `TERMINAL_V4_ALLOWED_ORIGINS` - extra origins allowed to call the API cross-origin (comma-separated)
- `REFRESH_SECRET` - Refresh token signing secret (required in production)
- `ALLOWED_USERNAME` - Only this username is allowed to authenticate
- `UNRESTRICTED_PREVIEW` - When set to `true`, removes preview port limits (use with care on exposed deployments)
- `REBUILD_PROJECT_ROOT` - Override project root used by `/api/system/rebuild` (default: repo root)
- `REBUILD_SCRIPT_PATH` - Override rebuild script path (default: `<project-root>/rebuild.sh`)
- `REBUILD_SCRIPT_WINDOWS_PS1` - Optional Windows PowerShell rebuild script path
- `REBUILD_SCRIPT_WINDOWS_CMD` - Optional Windows cmd rebuild script path

### Default Shell

The terminal automatically detects your system's default shell:
- **Windows**: `cmd.exe` or `PowerShell`
- **macOS/Linux**: `$SHELL` or `/bin/bash`

## Usage Examples

### Basic Commands
```bash
dir                    # List files (Windows)
ls                     # List files (Unix)
cd path/to/folder     # Change directory
python                # Start Python REPL
node                  # Start Node.js REPL
```

### Interactive Programs
```bash
claude                # Start Claude CLI interactive mode
vim file.txt          # Edit files with vim
python script.py      # Run Python scripts
npm install           # Install packages
git status            # Git operations
```

## Architecture Highlights

- **Backend**: Rust Axum API (`rust/crates/api`). The old Fastify code in `backend/` is legacy and no longer used at runtime
- **PTY**: `portable-pty` (ConPTY on Windows) for true terminal emulation
- **Frontend**: React + xterm.js for professional terminal UI
- **Communication**: WebSocket for real-time streaming
- **Session Management**: Terminal and agent sessions persisted in the data directory, with multi-session support

## Security Considerations

⚠️ **Internet Exposure Requires Hardening**

This app provides full shell access to the host. If exposed to the internet:
- Ensure `JWT_SECRET` and `REFRESH_SECRET` are set to strong values
- Set `ALLOWED_USERNAME` so only your account can log in
- Use HTTPS/TLS (terminate at a reverse proxy or load balancer)
- Add rate limiting or a WAF in front of `/api/auth/login`
- Keep host OS and dependencies patched

See `docs/architecture/SYSTEM_ARCHITECTURE.md` for detailed security recommendations.

## Documentation

### Architecture
- 📖 [System Architecture](docs/architecture/SYSTEM_ARCHITECTURE.md) - Complete system design and components
- 🔌 [API Architecture](docs/architecture/API_ARCHITECTURE.md) - API endpoints and patterns
- 🗄️ [Database Schema](docs/architecture/DATABASE_SCHEMA.md) - Data storage structure

### Development
- 🛠️ [Development Setup](docs/development/SETUP.md) - Local development guide
- 🧪 [Testing Guide](docs/development/TESTING_GUIDE.md) - Running and writing tests

### Features & Usage
- ⭐ [Features Catalog](docs/FEATURES.md) - Comprehensive feature list
- ⌨️ [Keyboard Shortcuts](docs/KEYBOARD_SHORTCUTS.md) - Shortcuts and gestures reference
- 📋 [CLAUDE.md](CLAUDE.md) - Universal best practices guide

### Troubleshooting
- 🔧 [Common Issues](docs/troubleshooting/COMMON_ISSUES.md) - Solutions to frequent problems

## Testing And Verification

Run the active Rust runtime and frontend verification from the repo root:
```bash
npm test              # Rust workspace tests + frontend unit tests
npm run verify        # Rust fmt/check/tests + frontend unit tests/build
npm run test:e2e      # Frontend Playwright tests against localhost:3020
```

## Troubleshooting

### Terminal not responding
- Refresh browser and create a new terminal session
- Check backend logs for errors
- Ensure PTY dependencies installed correctly

### ANSI codes showing as text
- Hard refresh browser (`Ctrl+F5`)
- Check xterm.js dependencies loaded
- Clear Vite cache: `rm -rf frontend/node_modules/.vite`

### Node.js version issues
- Supports Node.js 20.19+ or 22.12+ (Node.js 22 recommended)
- Use `nvm` to switch Node versions if needed

## Contributing

1. Follow Conventional Commits format for commit messages
2. Run verification before committing: `npm run verify`
3. Update documentation for significant changes
4. See `CLAUDE.md` for coding standards

## License

MIT

## Acknowledgments

- Built with [xterm.js](https://xtermjs.org/) for terminal emulation
- Uses [portable-pty](https://crates.io/crates/portable-pty) for PTY support
- Powered by [Axum](https://github.com/tokio-rs/axum) and [React](https://reactjs.org/)
