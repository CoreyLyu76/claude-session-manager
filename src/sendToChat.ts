import * as vscode from 'vscode';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { t } from './i18n';
import { cwdOf, isChat, knownBinding, sessionBinding } from './terminalSession';

const exec = promisify(execFile);
const RECENT_MS = 2 * 60 * 1000;
const DIFF_LIMIT = 6000;
const DIAGNOSTIC_LIMIT = 30;

let lastTarget: vscode.Terminal | undefined;
let lastTargetAt = 0;

function chats(): vscode.Terminal[] {
  return vscode.window.terminals.filter(t => t.exitStatus === undefined && isChat(t));
}

function note(terminal: vscode.Terminal): void {
  lastTarget = terminal;
  lastTargetAt = Date.now();
}

async function pickTarget(): Promise<vscode.Terminal | undefined> {
  const list = chats();
  if (!list.length) {
    void vscode.window.showInformationMessage(t('这个窗口里没有打开的对话', 'No conversation is open in this window'));
    return;
  }
  if (list.length === 1) { return list[0]; }
  const remembered = lastTarget && list.includes(lastTarget) ? lastTarget : undefined;
  if (remembered && Date.now() - lastTargetAt < RECENT_MS) { return remembered; }
  const items = list
    .map(terminal => ({
      label: terminal.name,
      description: [terminal === remembered ? t('上次使用', 'Last used') : '', cwdOf(terminal) || ''].filter(Boolean).join('  '),
      iconPath: new vscode.ThemeIcon('comment-discussion'),
      terminal
    }))
    .sort((a, b) => Number(b.terminal === remembered) - Number(a.terminal === remembered));
  const picked = await vscode.window.showQuickPick(items, { placeHolder: t('发给哪个对话', 'Send to which conversation?') });
  return picked?.terminal;
}

/** Types text into the chat prompt. Never appends a newline, so the user submits it. */
function send(terminal: vscode.Terminal, text: string): void {
  // An end-of-paste marker inside the text would end the paste early and
  // let the remaining newlines submit the prompt.
  const clean = text.replace(/\r\n?/g, '\n').replace(/\x1b\[20[01]~/g, '');
  const body = clean.includes('\n') ? `\x1b[200~${clean}\x1b[201~` : clean;
  terminal.sendText(body, false);
  note(terminal);
  terminal.show(false);
}

async function toolOf(terminal: vscode.Terminal): Promise<'claude' | 'codex'> {
  const tool = knownBinding(terminal)?.tool || (await sessionBinding(terminal))?.tool;
  if (tool) { return tool; }
  return /codex/i.test(terminal.name) ? 'codex' : 'claude';
}

function shownPath(file: string, terminal: vscode.Terminal): string {
  const cwd = cwdOf(terminal);
  if (!cwd) { return file; }
  const rel = path.relative(cwd, file);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : file;
}

function fence(code: string, language: string): string {
  const longest = Math.max(2, ...(code.match(/`+/g) || []).map(run => run.length));
  const mark = '`'.repeat(longest + 1);
  return `${mark}${language}\n${code.replace(/\n+$/, '')}\n${mark}`;
}

interface Picked {
  location: string;
  code: string;
  language: string;
}

function selectionOf(editor: vscode.TextEditor, terminal: vscode.Terminal, wholeLineWhenEmpty: boolean): Picked {
  const file = shownPath(editor.document.uri.fsPath, terminal);
  const selection = editor.selection;
  const language = editor.document.languageId === 'plaintext' ? '' : editor.document.languageId;
  if (selection.isEmpty) {
    const line = selection.active.line;
    return {
      location: `${file}:${line + 1}`,
      code: wholeLineWhenEmpty ? editor.document.lineAt(line).text : '',
      language
    };
  }
  // A selection that ends at column 0 does not include that last line.
  const endLine = selection.end.character === 0 && selection.end.line > selection.start.line
    ? selection.end.line - 1 : selection.end.line;
  const start = selection.start.line + 1;
  const end = endLine + 1;
  return {
    location: start === end ? `${file}:${start}` : `${file}:${start}-${end}`,
    code: editor.document.getText(selection),
    language
  };
}

function editorOrWarn(): vscode.TextEditor | undefined {
  const editor = vscode.window.activeTextEditor;
  if (!editor) { void vscode.window.showInformationMessage(t('先打开一个文件', 'Open a file first')); }
  return editor;
}

async function sendSelection(): Promise<void> {
  const editor = editorOrWarn();
  if (!editor) { return; }
  const terminal = await pickTarget();
  if (!terminal) { return; }
  const picked = selectionOf(editor, terminal, false);
  send(terminal, picked.code ? `${picked.location}\n${fence(picked.code, picked.language)}\n` : `${picked.location} `);
}

async function sendComment(): Promise<void> {
  const editor = editorOrWarn();
  if (!editor) { return; }
  const terminal = await pickTarget();
  if (!terminal) { return; }
  const picked = selectionOf(editor, terminal, true);
  const comment = await vscode.window.showInputBox({
    title: t(`对 ${picked.location} 提意见`, `Comment on ${picked.location}`),
    prompt: t('写一句意见。内容只填进对话输入框，不会自动发送', 'Write a comment. It is only typed into the chat input, not sent'),
    placeHolder: t('例如：这里没有处理空数组', 'Example: empty arrays are not handled here')
  });
  if (!comment?.trim()) { return; }
  send(terminal, `${picked.location}\n${comment.trim()}\n${fence(picked.code, picked.language)}\n`);
}

async function sendFile(uri?: vscode.Uri, uris?: vscode.Uri[]): Promise<void> {
  const chosen = Array.isArray(uris) && uris.length ? uris : uri instanceof vscode.Uri ? [uri] : [];
  const active = vscode.window.activeTextEditor?.document.uri;
  const files = (chosen.length ? chosen : active ? [active] : []).filter(u => u.scheme === 'file');
  if (!files.length) {
    void vscode.window.showInformationMessage(t('先选中或打开一个本地文件', 'Select or open a local file first'));
    return;
  }
  const terminal = await pickTarget();
  if (!terminal) { return; }
  const claude = await toolOf(terminal) === 'claude';
  const parts = [...new Set(files.map(u => shownPath(u.fsPath, terminal)))].map(file => {
    const quoted = /[\s"'()&;|<>$`\\*?#]/.test(file) ? `"${file.replace(/(["\\$`])/g, '\\$1')}"` : file;
    return claude ? `@${quoted}` : quoted;
  });
  send(terminal, `${parts.join(' ')} `);
}

async function sendDiagnostics(): Promise<void> {
  const editor = editorOrWarn();
  if (!editor) { return; }
  const all = vscode.languages.getDiagnostics(editor.document.uri)
    .filter(d => d.severity === vscode.DiagnosticSeverity.Error || d.severity === vscode.DiagnosticSeverity.Warning)
    .sort((a, b) => a.severity - b.severity || a.range.start.line - b.range.start.line);
  if (!all.length) {
    void vscode.window.showInformationMessage(t('当前文件没有错误和警告', 'No errors or warnings in this file'));
    return;
  }
  const terminal = await pickTarget();
  if (!terminal) { return; }
  const file = shownPath(editor.document.uri.fsPath, terminal);
  const lines = all.slice(0, DIAGNOSTIC_LIMIT).map(d => {
    const level = d.severity === vscode.DiagnosticSeverity.Error ? t('错误', 'error') : t('警告', 'warning');
    const code = typeof d.code === 'object' ? d.code.value : d.code;
    const source = [d.source, code].filter(v => v !== undefined && v !== '').join(' ');
    const message = d.message.replace(/\s*\n\s*/g, ' ');
    return `${file}:${d.range.start.line + 1} ${level} ${message}${source ? ` (${source})` : ''}`;
  });
  if (all.length > DIAGNOSTIC_LIMIT) {
    lines.push(t(`共 ${all.length} 条，这里只列出前 ${DIAGNOSTIC_LIMIT} 条`, `${all.length} in total, only the first ${DIAGNOSTIC_LIMIT} are listed here`));
  }
  send(terminal, `${lines.join('\n')}\n`);
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await exec('git', ['--no-pager', '-c', 'core.quotepath=false', ...args], {
    cwd, timeout: 15000, maxBuffer: 32 << 20
  });
  return stdout.trimEnd();
}

async function sendDiff(): Promise<void> {
  const terminal = await pickTarget();
  if (!terminal) { return; }
  const cwd = cwdOf(terminal);
  if (!cwd) {
    void vscode.window.showInformationMessage(t('找不到这个对话的工作目录', 'Cannot find the working folder of this conversation'));
    return;
  }
  let unstaged: string, staged: string, untracked: string;
  try {
    [unstaged, staged, untracked] = await Promise.all([
      git(cwd, ['diff', '--no-color', '--no-ext-diff']),
      git(cwd, ['diff', '--staged', '--no-color', '--no-ext-diff']),
      git(cwd, ['ls-files', '--others', '--exclude-standard'])
    ]);
  } catch (error) {
    const reason = error instanceof Error ? error.message.split('\n')[0] : String(error);
    void vscode.window.showWarningMessage(t(`读取改动失败：${reason}`, `Could not read the changes: ${reason}`));
    return;
  }
  if (!unstaged && !staged && !untracked) {
    void vscode.window.showInformationMessage(t('没有未提交的改动', 'No uncommitted changes'));
    return;
  }
  const sections: string[] = [];
  const truncated = unstaged.length + staged.length > DIFF_LIMIT;
  if (truncated) {
    const [stat, stagedStat, names, stagedNames] = await Promise.all([
      unstaged ? git(cwd, ['diff', '--stat', '--no-color']) : '',
      staged ? git(cwd, ['diff', '--staged', '--stat', '--no-color']) : '',
      unstaged ? git(cwd, ['diff', '--name-only']) : '',
      staged ? git(cwd, ['diff', '--staged', '--name-only']) : ''
    ]).catch(() => ['', '', '', '']);
    sections.push(t(`未提交的改动超过 ${DIFF_LIMIT} 个字符，已截断，只列出统计和文件名。需要细节时请运行 git diff。`, `The uncommitted changes are longer than ${DIFF_LIMIT} characters, so only statistics and file names are listed. Run git diff for details.`));
    if (stat) { sections.push(t(`未暂存的改动统计：\n${stat}`, `Unstaged changes, statistics:\n${stat}`)); }
    if (stagedStat) { sections.push(t(`已暂存的改动统计：\n${stagedStat}`, `Staged changes, statistics:\n${stagedStat}`)); }
    const files = [...new Set(`${names}\n${stagedNames}`.split('\n').filter(Boolean))];
    if (files.length) { sections.push(t(`改动的文件：\n${files.join('\n')}`, `Changed files:\n${files.join('\n')}`)); }
  } else {
    if (unstaged) { sections.push(t(`未暂存的改动：\n${fence(unstaged, 'diff')}`, `Unstaged changes:\n${fence(unstaged, 'diff')}`)); }
    if (staged) { sections.push(t(`已暂存的改动：\n${fence(staged, 'diff')}`, `Staged changes:\n${fence(staged, 'diff')}`)); }
  }
  if (untracked) { sections.push(t(`未跟踪的文件：\n${untracked}`, `Untracked files:\n${untracked}`)); }
  send(terminal, `${sections.join('\n\n')}\n`);
}

export function activateSendToChat(context: vscode.ExtensionContext): void {
  const active = vscode.window.activeTerminal;
  if (active && isChat(active)) { note(active); }
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTerminal(terminal => {
      if (terminal && isChat(terminal)) { note(terminal); }
    }),
    vscode.window.onDidCloseTerminal(terminal => {
      if (terminal === lastTarget) { lastTarget = undefined; }
    }),
    vscode.commands.registerCommand('claude-sessions.sendSelection', sendSelection),
    vscode.commands.registerCommand('claude-sessions.sendFile', sendFile),
    vscode.commands.registerCommand('claude-sessions.sendDiagnostics', sendDiagnostics),
    vscode.commands.registerCommand('claude-sessions.sendDiff', sendDiff),
    vscode.commands.registerCommand('claude-sessions.sendComment', sendComment)
  );
}
