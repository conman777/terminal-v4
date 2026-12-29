# Additional terminal agents

Open **Settings → Providers → CLI Agents** on the home server. Select **Refresh status**
after installing a tool on the host. Each ready, enabled tool is available in
the terminal agent picker. **Open terminal** starts its interactive interface.

| Agent | Host executable | Sign in |
| --- | --- | --- |
| [GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli) | `copilot` | `copilot login` |
| [Kiro CLI](https://kiro.dev/docs/cli/reference/cli-commands/) | `kiro-cli` | `kiro-cli login` |
| [Pi](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/README.md) | `pi` | Start Pi, then enter `/login` inside Pi. |

Install the CLI separately and put its executable on the server's PATH. On
Windows discovery requires a native executable for these agents. Shell
wrappers alone are insufficient. On hosts with an unrelated program named
`pi`, verify the executable before launching.

These agents run in the terminal with their own accounts, permissions and
model settings. Ready means the executable was found. V4 does not verify
login, offer these agents as Orchestra workers, or send them unattended tasks.
GitHub Copilot CLI is separate from API or ACP configurations.

A custom provider that already uses `copilot-cli`, `kiro-cli` or `pi-cli`
keeps its saved command and settings. After removing the custom entry, select
**Refresh status** to see the corresponding built-in preset.

## GitHub Copilot subscription sessions

In **Settings → Providers → CLI Agents**, find **GitHub Copilot CLI**. Select **Sign in** to run the CLI's login flow with a GitHub account that has Copilot access. After sign-in, reopen the provider and choose **CLI default**, **Auto-select model**, **Use model ID** or **Resume from session list**, then **Open terminal**. These choices apply to one launch. If the provider has configured launch arguments, V4 keeps them and omits the session selector.

In the Copilot terminal, type `/` in the composer to find [GitHub's interactive commands](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference). Use `/user show` or `/user switch` to check or change accounts, `/model` to select an available model, `/usage` for session totals, and `/resume` to select a previous session. Availability depends on the installed CLI and signed-in account. V4 does not read the account's subscription quota or aggregate Copilot usage history.
