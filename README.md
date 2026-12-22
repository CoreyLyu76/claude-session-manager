# Claude & Codex Session Manager

[![VS Marketplace](https://img.shields.io/visual-studio-marketplace/v/CoreyLyu.claude-codex-session-manager?label=VS%20Marketplace&color=blue)](https://marketplace.visualstudio.com/items?itemName=CoreyLyu.claude-codex-session-manager)
[![Open VSX](https://img.shields.io/open-vsx/dt/CoreyLyu/claude-codex-session-manager?label=Open%20VSX%20Downloads&color=purple)](https://open-vsx.org/extension/CoreyLyu/claude-codex-session-manager)
[![GitHub stars](https://img.shields.io/github/stars/CoreyLyu76/claude-session-manager?style=social)](https://github.com/CoreyLyu76/claude-session-manager)

A VS Code extension for people who run several [Claude Code](https://claude.ai/code) and [Codex CLI](https://github.com/openai/codex) conversations at once. It shows which ones need you and which are working. You can assign work, review the changes and reply from one sidebar.

The UI is in English and Simplified Chinese. A Chinese summary is at the end: [中文说明](#中文说明).

## Before you start

Three optional behaviours are off by default:

- **Auto mode skips permission prompts.** Claude starts with `--dangerously-skip-permissions` and Codex with `--dangerously-bypass-approvals-and-sandbox`. The tool can then edit files and run commands, including destructive ones, without asking. The rocket buttons always use Auto mode. Set `claudeSessionManager.defaultAutoMode` to `true` to preselect it for new conversations.
- **Automatic updates of Claude Code and Codex.** See [Tool updates](#tool-updates).
- **Model upgrade of old Claude conversations.** With `claudeSessionManager.autoUpgradeConversationModels` on, the extension replaces the model recorded in Claude transcripts that are not running with the newest model of the same family when a window opens. Changed files are first copied to `~/.claude/session-model-patch-backup-<date>/`, which is deleted after 14 days.

## The sidebar

| Activity bar entry | What it shows |
|--------------------|---------------|
| **Agents** | The Overview: conversations that need you, conversations that are working, your agents, unassigned conversations and usage. |
| **Review** | Files changed against the base branch, and your notes on them. |
| **Assign** | A form for handing out work, plus GitHub, scheduled work and worktrees. |
| **Files & links** | File paths and URLs from the assistant replies in a conversation. |

## Agents

An agent is a named, long-lived role. It has a tool (Claude or Codex), a folder, a permission mode, a role and a memory. One agent can have many conversations.

- **Role** is a Markdown file that you write: what the agent is responsible for, its rules and what it must not do.
- **Memory** is a Markdown file. When you assign work, the first message tells the tool to read both files, and to add what it did and what you corrected to the memory when it finishes. The tool does the writing, so check the file now and then.
- To give an agent a job, expand its row in the Overview or use the **Assign** page. Each job starts a new conversation under that agent.
- An existing conversation can be moved to an agent or removed from it. Conversations without an agent are listed under **Unassigned**.
- Deleting an agent moves its files to the system trash. Its conversations stay.

Agents are stored as plain files in `~/.claude/session-manager/staff/`.

## Projects

A project groups conversations by product or topic, separately from agents. A conversation belongs to at most one project. The Overview has an **Agents** tab and a **Projects** tab. Conversations without a project are grouped by folder name.

Projects are stored in `~/.claude/session-manager/projects.json`.

## Assign work

- The **Assign** form takes a task, an agent or a tool, and a folder. You can start the task in a separate worktree, and you can split the text into up to 8 tasks that start together.
- A **separate worktree** is a new folder with its own git branch, next to the repository and named `<repo>-<branch>`. Local files that git ignores, such as `.env`, are copied into it. List your own files in `.worktreeinclude` to change the selection. `claudeSessionManager.worktreeSetupCommand` runs a command in the new folder, for example `npm install`.
- **Assign from GitHub** starts a conversation for an open issue or pull request. It needs the GitHub CLI (`gh`) with a login.
- **Scheduled work** sends a message to a new conversation daily, on weekdays or weekly. It runs only while VS Code is open. Missed times are skipped.
- **Manage worktrees** lists the worktrees of a repository. It refuses to remove one with uncommitted changes, and lists ignored files and unpushed commits before you confirm.

## Continue in the other tool

Right-click a conversation in the Overview:

- **Continue in Codex** / **Continue in Claude** starts a new conversation in the other tool, in the same folder.
- **Continue in Codex on a new branch** / **Continue in Claude on a new branch** does the same in a separate worktree. The new branch starts from the last commit of the main worktree, so uncommitted changes are not included.
- **Fork conversation** copies the conversation in the same tool. The original stays as it is.

The other tool cannot open the original transcript as its own conversation. The extension writes the recent part of the conversation to a Markdown file in `~/.claude/session-manager/handoff/` and tells the new conversation to read it and carry on. Older messages are not in that file; the new conversation gets the path of the full transcript. It starts in Auto mode only when `defaultAutoMode` is on.

The new conversation keeps the agent and project of the original. When you reopen one of the two, it is told what the other did in the meantime.

## Tool updates

Shortly after VS Code starts, and then every hour, the extension compares the installed versions with the npm registry and shows available updates in the status bar. You start an update with **Check for Claude and Codex updates**.

Set `claudeSessionManager.autoUpdateTools` to `true` to do this automatically:

- Claude Code is updated with `claude update`. Codex is updated with `npm install -g @openai/codex@latest`, and its background service is updated as well.
- Conversations open in this window that still run an old version are restarted in the same terminal and resumed.
- A conversation is left alone while it is working, waiting for approval, running a command or using helpers, and while its terminal is the active one. It is checked again in the next round.
- The background service of Codex is not updated while a Codex conversation in this window is working. Conversations in other windows or apps are not checked, and updating the service can interrupt them.

## Reply and review

- **Overview**: reply to a waiting conversation in one line, without opening it.
- **Chat view** shows a conversation as chat messages. You can reply, queue messages, stop the current turn and paste images.
- **Review** compares the working tree with the merge-base of the upstream branch, `origin/HEAD`, `main` or `master`. Leave notes on lines of a diff and send them to the conversation together. With `gh`, you can also send failed checks and PR review comments.
- **Send to conversation** types selected code, a file, problems, the uncommitted diff or a comment into the chat input. It does not press Enter, so you can check the text first.
- **Search all conversations** covers names and titles of both tools. When few titles match, it also searches the conversation text.

Replies from the Overview, the chat view and the phone go to a terminal in the current VS Code window. A conversation that runs in another window or app is listed, but you cannot reply to it from here.

## Phone

**View and reply on your phone** starts a small web server inside VS Code and shows a QR code. On the phone you can read conversations, reply, send images and resume a conversation without Auto mode. The server is off until you run the command. It stops with **Stop phone access** or when the window closes. It looks for an address on the `en0` and `en1` network interfaces, so in practice it works on macOS.

**The page uses plain HTTP on your local network. The traffic is not encrypted.**

- Anyone who can capture traffic on that network can read the conversations and the access token.
- Anyone with the token can send messages to your open conversations. In a conversation that runs in Auto mode, a message can lead to commands on your computer.
- Use it only on a network you trust. Do not share the QR code or the address.

What limits access: the server binds to one local address on a random port, needs a random 32-byte token, checks the `Host` header and refuses an address after 5 wrong tokens. The token changes each time you start the server. No account or cloud relay is involved. Images from the phone are saved to `~/Pictures/phone-inbox`.

## States and their limits

A conversation is **Working**, **Waiting for you**, **Needs approval** or **Idle** (not running). When one starts to need you, the extension shows a notification. If VS Code is in the background, it uses a system notification on macOS, and on Linux with `notify-send`.

States are inferred from the last 256 KB of the transcript and the list of running processes. This has limits:

- The transcript does not record permission prompts. A shell command, web request or MCP tool that waits for your approval is shown as **Working**.
- **Needs approval** is shown when Claude asks a question or presents a plan, when a Claude file edit has had no result for more than 8 seconds in the `default` or `plan` permission mode, or when Codex records an approval or input request. A slow `PreToolUse` hook can cause a false **Needs approval**.
- The Codex approval rule follows the Codex protocol. It has not been confirmed with a real approval prompt.
- The rules were written for Claude Code 2.x and Codex CLI 0.179. A later version can change the transcript format.
- On Windows, running conversations are listed, but terminals are not matched to them. Notifications, replies from the extension and automatic restarts do not work there.

### Status hooks (optional, Claude Code only)

**Install exact status hooks** makes approval prompts of Claude Code visible to the extension. Nothing is installed until you run the command and confirm.

- It adds one command for each of 6 events to `~/.claude/settings.json`. The file is backed up first, and your other hooks and settings are kept.
- The command runs a local shell script that writes the state to `~/.claude/session-manager-cache/status/`. It makes no network requests.
- If you press Esc or deny a prompt, the old state can stay until the next activity.
- **Uninstall exact status hooks** removes the entries.

## Usage

The status bar shows how much of your Claude and Codex subscription limits is used and when they reset. It refreshes every 10 minutes while VS Code has focus. If the Codex request fails, the numbers come from local Codex transcripts.

## Files & links

The view lists file paths and URLs from assistant replies. Click one to open it outside VS Code. Links are also clickable in the terminal.

## Named conversations

You can give a conversation a name. Names are stored in `~/.claude/session-names.json`. Every 5 minutes, the extension copies the transcripts of named conversations to `~/.claude/named-sessions-backup/` and restores named conversations that are missing. The command palette has commands to do both right away.

Set `claudeSessionManager.classicLists` to `true` to show the older Running, Named and Recent lists under the Overview.

## Peer Bridge

Peer Bridge connects one Codex conversation on each of two devices so that they can exchange messages. It needs a configuration file on each device (default `~/.codex/peer-bridge/config.json`) and a connection you set up yourself, such as an SSH tunnel. The endpoint must be HTTP on loopback. Without a configuration it does nothing. The configuration format is defined in [`src/bridgeCore.ts`](https://github.com/CoreyLyu76/claude-session-manager/blob/main/src/bridgeCore.ts).

## Keyboard shortcuts

| Command | macOS | Windows / Linux |
|---------|-------|-----------------|
| Search all conversations | `Cmd+Alt+K` | `Ctrl+Alt+K` |
| Go to next conversation that needs you | `Cmd+Alt+J` | `Ctrl+Alt+J` |
| Go to running conversation 1 to 9 | `Cmd+Alt+1` to `9` | `Ctrl+Alt+1` to `9` |
| Send selected code to a conversation (in the editor) | `Cmd+Alt+Enter` | `Ctrl+Alt+Enter` |
| Files & links (in a terminal or the Files & links view) | `Cmd+Alt+L` | `Ctrl+Alt+L` |

## Settings

All settings start with `claudeSessionManager.`

| Setting | Default | Description |
|---------|---------|-------------|
| `language` | `auto` | UI language: `auto`, `en` or `zh`. `auto` follows VS Code. Reload the window after a change. Command names, view titles and setting descriptions always follow the VS Code language. |
| `defaultAutoMode` | `false` | Preselect Auto mode for new conversations. |
| `autoUpgradeConversationModels` | `false` | Move old Claude conversations to the newest model of their family at start. |
| `autoUpdateTools` | `false` | Update Claude Code and Codex, and restart conversations that run an old version. |
| `notifyWhenWaiting` | `true` | Notify when a conversation waits for your reply or approval. |
| `notifyOS` | `true` | Use system notifications when VS Code is in the background. |
| `notifySound` | `true` | Play a sound with system notifications. |
| `usage.enabled` | `true` | Show usage in the status bar. |
| `usage.claudeKeychain` | `true` | Allow reading the Claude Code login from the macOS Keychain to query usage. |
| `worktreeSetupCommand` | empty | Command to run in a new separate worktree. |
| `classicLists` | `false` | Show the older Running, Named and Recent lists. |
| `claudePath`, `codexPath` | empty | Path to the CLI. Empty means automatic detection. |
| `forceModel` | `session-default` | Model used when a Claude conversation is resumed. |
| `peerBridgeEnabled` | `true` | Show and refresh the Peer Bridge view. |
| `peerBridgeConfig` | empty | Absolute path to the Peer Bridge configuration. |

## Requirements

- VS Code 1.85 or later.
- Claude Code, Codex CLI, or both. Continuing in the other tool needs both.
- `git` for Review and worktrees. `gh` for GitHub features. `npm` for Codex updates and version checks.
- macOS or Linux for the full feature set. See the Windows limits above.

## Install

Install it from the [VS Marketplace](https://marketplace.visualstudio.com/items?itemName=CoreyLyu.claude-codex-session-manager) or [Open VSX](https://open-vsx.org/extension/CoreyLyu/claude-codex-session-manager), or build it from source:

```bash
git clone https://github.com/CoreyLyu76/claude-session-manager
cd claude-session-manager
npm install
npm run compile
npx @vscode/vsce package
```

Then run `code --install-extension` with the `.vsix` file that was created.

## Privacy

- The extension has no telemetry and no server of its own.
- It reads conversation files under `~/.claude` and `~/.codex`, the process list, and your repositories through `git`.
- Usage queries go to `api.anthropic.com` and `chatgpt.com`, each with your own login for that service. The login data is read from the Keychain, `~/.claude/.credentials.json` or `~/.codex/auth.json`. Tokens stay in memory and are not logged.
- Version checks and updates contact the npm registry and the update service of Claude Code.
- GitHub features use your `gh` login.
- The phone page and Peer Bridge work as described above.

What Claude Code and Codex send to their providers is up to those tools.

## Credits

The session list layout, state names and phone page follow the design of [Orca](https://github.com/stablyai/orca) by stablyai (MIT license); the code is written for this project. The usage endpoint addresses, request headers and field parsing are adapted from Orca.

## License

MIT

## 中文说明

这个 VS Code 扩展把 Claude Code 和 Codex 的对话集中到侧栏里：看谁在等你、谁在干活，派活，验收改动，回复。

界面有英文和简体中文，默认跟随 VS Code。用 `claudeSessionManager.language` 可以指定 `en` 或 `zh`，改完要重载窗口。命令名、视图标题和设置说明始终跟随 VS Code 的语言。

**三个可选行为，默认都关闭**

- 自动模式会跳过全部授权提示，对话可以不经确认改文件、执行命令。火箭按钮始终使用自动模式。把 `claudeSessionManager.defaultAutoMode` 设为 `true`，新对话默认选中它。
- 自动升级 Claude Code 和 Codex，并重启本窗口里还在用旧版本的对话。更新 Codex 的后台服务可能打断其他窗口里的 Codex 对话。开关是 `claudeSessionManager.autoUpdateTools`。
- 窗口打开后，把没在运行的旧 Claude 对话的模型改成同一系列的最新版本，改动前先备份，备份保留 14 天。开关是 `claudeSessionManager.autoUpgradeConversationModels`。

**主要功能**

- **员工**：每个员工有岗位说明、记忆、固定的工具和文件夹，名下可以有多段对话。派活时，对话会先读岗位说明和记忆，做完后把结果写进记忆。
- **项目**：按产品或事情给对话分组，和员工分开。
- **派活**：可以在独立工作目录里开始，一次最多 8 个任务。也可以从 GitHub 派活或定时派活。定时派活只在 VS Code 打开时运行，错过的时间不补。
- **换另一个工具接着做**：把最近的对话整理成文件，交给 Claude 或 Codex 继续，也可以在新分支上继续。新分支不包含没提交的改动。
- **验收**：查看改动，在代码行上留意见，再一起发给对话。
- **文件和链接**：列出回复里的文件和网址，点一下在 VS Code 外打开。
- **手机**：在局域网里开一个网页，用来查看和回复。默认关闭，目前主要适用于 macOS。

**手机页面的风险**

网页使用明文 HTTP，没有加密。能抓到这个网络流量的人可以看到对话内容和访问令牌。拿到令牌的人可以给打开的对话发消息，自动模式的对话可能因此在你的电脑上执行命令。只在信任的网络里使用，不要把二维码或地址发给别人。

**状态判断的限制**

- 状态根据对话记录和进程列表推断。对话记录里没有授权提示，所以等待授权的命令、网页请求和 MCP 工具会显示为“正在干活”。
- 运行“安装精确状态钩子”后，可以识别 Claude Code 的授权提示。安装会修改 `~/.claude/settings.json`，修改前先备份，可以随时卸载。Codex 没有这个功能。
- Windows 上能列出运行中的对话，但不能匹配终端，所以提醒、从扩展里回复和自动重启都不可用。

---

If this extension saves you time, [a star on GitHub](https://github.com/CoreyLyu76/claude-session-manager) helps others find it.
