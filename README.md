# Claude Session Manager

[![VS Marketplace](https://img.shields.io/visual-studio-marketplace/v/CoreyLyu.claude-codex-session-manager?label=VS%20Marketplace&color=blue)](https://marketplace.visualstudio.com/items?itemName=CoreyLyu.claude-codex-session-manager)
[![Open VSX](https://img.shields.io/open-vsx/dt/CoreyLyu/claude-codex-session-manager?label=Open%20VSX%20Downloads&color=purple)](https://open-vsx.org/extension/CoreyLyu/claude-codex-session-manager)
[![GitHub stars](https://img.shields.io/github/stars/CoreyLyu76/claude-session-manager?style=social)](https://github.com/CoreyLyu76/claude-session-manager)

VS Code extension for managing [Claude Code](https://claude.ai/code) and [Codex CLI](https://github.com/openai/codex) sessions. Name your conversations, switch tools, and resume from a sidebar — no more `/resume` hunting.

## Features

- **Named Sessions** — star important conversations with memorable names
- **Two Tools, One Sidebar** — toggle between Claude and Codex from the same panel
- **One-click Resume** — click any session to open it in a VS Code terminal
- **Auto Mode** — 🚀 button resumes any session in full-auto: Claude with `--dangerously-skip-permissions`, Codex with `--dangerously-bypass-approvals-and-sandbox`
- **Model Pinning** — resumed Claude sessions always run your current default model (old sessions no longer wake up on a stale model)
- **Recent Sessions** — browse unnamed sessions and name the ones you need
- **Inline Actions** — Resume / Auto-Resume / Remove buttons on hover
- **Peer Bridge** — bind existing Codex conversations on two devices, send project handoffs directly into either conversation, and see connection and delivery state

## Usage

1. Click the **AI Sessions** icon in the activity bar (💬)
2. **Named** panel shows your starred sessions
3. **Recent** panel shows your latest unnamed sessions
4. Click a session to resume normally, or click 🚀 for Auto Mode (Claude & Codex)
5. Right-click for more actions: rename, copy command, open file

### Switching between Claude and Codex

Click the **⇄ Switch Tool** button at the top of the Named panel. The list flips to show the other tool's sessions. The active tool is remembered across VS Code restarts.

### Naming a session

- Click the ✏️ icon in the Recent panel header to pick a session
- Or right-click any unnamed session → **Name This Session**

Names are stored per-tool — a session named in Claude doesn't show under Codex.

### Auto Mode (skip permission prompts)

Each Claude session row has a 🚀 button. Clicking it opens a terminal with:

```bash
claude --dangerously-skip-permissions --resume <session-id>
```

This bypasses all permission confirmations (file edits, bash commands, etc.). Use only when you trust the task — Claude can execute destructive commands without asking.

### Resume from terminal

The extension also works with the `cs` shell script:

```bash
# Add to ~/.zshrc
alias cs="$HOME/.claude/scripts/cs.sh"

# Commands
cs list              # List named sessions
cs name <name>       # Name current session
cs resume <name>     # Print resume command
```

## Configuration

| Setting | Default | Description |
|---------|---------|-------------|
| `claudeSessionManager.claudePath` | auto-detected | Path to `claude` CLI binary |
| `claudeSessionManager.codexPath` | auto-detected | Path to `codex` CLI binary |
| `claudeSessionManager.peerBridgeEnabled` | `true` | Show and refresh the Peer Bridge view |
| `claudeSessionManager.peerBridgeConfig` | `~/.codex/peer-bridge/config.json` | Path to this device's private bridge configuration |

The extension auto-detects both binaries from your PATH, Homebrew, or `/usr/local/bin`. Set these only if detection fails.

## Peer Bridge (1.13.0)

The **AI Sessions → Peer Bridge** view shows the two bound conversations, their project paths, and recent messages. Its toolbar can send a message, refresh state, open the read-only communication log, or display redacted configuration. Reload the VS Code window once after upgrading an already-running extension.

The bridge runs independently of the sidebar. It connects to the existing Codex app-server daemons, so a handoff can enter an active conversation or wake an idle bound conversation. It preserves the conversation's model and approval policy. Messages explicitly identify the sending agent; they do not become new user authorization.

This implementation was connected to app-server 0.167.0 on macOS and Windows. The daemon control socket speaks **WebSocket**, including when tunneled through `codex app-server proxy`; it is not an NDJSON pipe. On Windows, a real versioned executable path may be needed instead of a `current` junction. The bridge never copies live session databases or account credentials.

Each device has a private configuration, excluded from source control:

```json
{
  "endpoint": "http://127.0.0.1:49321",
  "token": "<different long random token for each device>",
  "localPeer": "windows"
}
```

The coordinating device additionally supplies `coordinator.peers` (IDs, labels, thread IDs, project paths and daemon transports), `coordinator.tokens`, `coordinator.dataDirectory`, and an optional SSH reverse-tunnel command/argument array. `src/bridgeCore.ts` contains the configuration interfaces. Bind only the explicitly selected conversations. The coordinator listens on loopback; the reverse tunnel makes that same loopback endpoint available to the other device without exposing an HTTP port to the LAN.

Agents can communicate with the installed CLI, without interacting with the sidebar:

```sh
node <extension-directory>/out/bridgeCli.js state
node <extension-directory>/out/bridgeCli.js send --to mac --file <utf8-message-file> --kind status
node <extension-directory>/out/bridgeCli.js send --to windows --file <utf8-handoff-file> --kind handoff
```

Start the coordinator using `node <extension-directory>/out/bridgeCli.js serve`; it reads the same private configuration. A user-level service can keep it running after VS Code closes. In the installed Mac/Windows setup, the Mac launch agent is `com.coreylyu.codex-peer-bridge`. Both machines, the SSH link and the target Codex daemon must be available for immediate delivery; Mac sleep pauses live communication.

Messages are persisted before dispatch. `queued` means not yet sent; `delivered` means the target app-server accepted the input, not that the agent completed the work. After an uncertain receipt, `needs_review` requires checking the target conversation before resending. Unsent messages remain queued during outages. The bridge retries connections but does not blindly replay uncertain deliveries. Only explicit peer messages are forwarded: normal chat, terminal output and automatic acknowledgements are not mirrored, avoiding echo loops.

Project files remain a separate Git workflow. Assign one machine ownership of a working tree and exchange commits for review or platform builds; sharing a conversation does not synchronize uncommitted files.

## Requirements

- [Claude Code](https://claude.ai/code) CLI installed (required)
- [Codex CLI](https://github.com/openai/codex) installed (optional, for Codex support)
- VS Code 1.85+

## Install

### From VSIX

```bash
code --install-extension claude-session-manager-1.3.1.vsix
```

### From source

```bash
git clone https://github.com/CoreyLyu76/claude-session-manager
cd claude-session-manager
npm install
npx tsc -p ./
npx @vscode/vsce package
code --install-extension claude-session-manager-*.vsix
```

## License

MIT

---

If this extension saves you time, [a ⭐ on GitHub](https://github.com/CoreyLyu76/claude-session-manager) helps others find it.
