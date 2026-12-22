import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { Destination, withoutLocation } from './conversationLinks';
import { t } from './i18n';

const run = promisify(execFile);
const mac = process.platform === 'darwin';
const egoLite = '/Applications/ego lite.app';
const openParent = t('打开上级目录', 'Open parent folder');
const copyPath = t('复制路径', 'Copy path');
const copyAddress = t('复制地址', 'Copy address');

async function openPreview(target: string): Promise<void> {
  if (await fs.promises.stat(egoLite).then(s => s.isDirectory(), () => false)) {
    try { await run('/usr/bin/open', ['-a', egoLite, target]); return; }
    catch { /* fall back to the system handler */ }
  }
  await run('/usr/bin/open', /^https?:/.test(target) ? [target] : ['-a', 'Safari', target]);
}
const text = /\.(?:mdx?|markdown|txt|jsonl?|log|toml|conf|ini|cfg|ya?ml|xml|csv|tsv|srt|vtt|css|scss|java|kt|tsx?|jsx?|mjs|cjs|py|rs|swift|sh|zsh|bash|h|c|cc|cpp|go|sql|rb|php|vue|env|plist|rtf)$/i;
const launchable = /\.(?:exe|com|bat|cmd|ps1|vbs|lnk|url|website|reg|msc|msi|jar|dmg|pkg|app|command|terminal|tool|scpt|workflow|action|webloc|desktop|run|appimage|scr|pif|hta|chm|vscode-workspace|vsix|mobileconfig|inetloc)$/i;

export async function resolveLocal(target: string): Promise<string | undefined> {
  const variants = new Set([target, withoutLocation(target)]);
  if (target.includes('%')) {
    try {
      const decoded = decodeURIComponent(target);
      if (!/[\x00-\x1f\x7f]/.test(decoded) && !/^[\\/]{2}/.test(decoded)) {
        variants.add(decoded);
        variants.add(withoutLocation(decoded));
      }
    } catch { /* percent signs are legal filename characters */ }
  }
  for (const file of variants) {
    if (path.isAbsolute(file) && await fs.promises.stat(file).then(() => true, () => false)) { return file; }
  }
  return;
}

async function reveal(file: string): Promise<void> {
  if (mac) { await run('/usr/bin/open', ['-R', file]); return; }
  await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(file));
}

async function systemOpen(uri: vscode.Uri): Promise<void> {
  if (!await vscode.env.openExternal(uri)) { throw new Error(t('系统没有可用的打开方式', 'The system has no app that can open this')); }
}

// Only called from a user gesture. No shell, no server, no command URIs.
// Use Launch Services explicitly: markdown and source files often default to Code.
export async function openOutside(to: Destination, locate = false): Promise<void> {
  let file: string | undefined;
  try {
    if (to.kind === 'web') {
      const url = new URL(to.target);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) { return; }
      if (mac && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) { await openPreview(url.href); }
      else if (mac) { await run('/usr/bin/open', [url.href]); }
      else { await systemOpen(vscode.Uri.parse(url.href, true)); }
      return;
    }
    if (vscode.env.remoteName) {
      vscode.window.showWarningMessage(t('当前是远程窗口，不能把远程文件路径当成本机路径打开。', 'This is a remote window. A remote file path cannot be opened as a local path.'));
      return;
    }
    file = await resolveLocal(to.target);
    if (!file) {
      const parent = path.dirname(to.target);
      const choice = await vscode.window.showWarningMessage(t('找不到文件或文件夹。', 'File or folder not found: ') + to.target, openParent, copyPath);
      if (choice === copyPath) { await vscode.env.clipboard.writeText(to.target); }
      if (choice === openParent && parent !== to.target &&
          await fs.promises.stat(parent).then(s => s.isDirectory(), () => false)) {
        await openOutside({ ...to, target: parent });
      }
      return;
    }
    const real = await fs.promises.realpath(file);
    const stat = await fs.promises.stat(real);
    if (locate || launchable.test(real) || launchable.test(file) || (!stat.isFile() && !stat.isDirectory())) {
      return await reveal(file);
    }
    if (stat.isDirectory()) {
      if (mac) { await run('/usr/bin/open', ['-a', 'Finder', real]); }
      else { await systemOpen(vscode.Uri.file(real)); }
      return;
    }
    if (mac && (text.test(real) || /^(?:README|LICENSE|Makefile|Dockerfile|\.gitignore)$/i.test(path.basename(real)))) {
      await run('/usr/bin/open', ['-a', 'TextEdit', real]);
    } else if (/\.(?:sh|py|pl|ps1|js|wsh|bat|rb|vbe|wsf|jse|cjs)$/i.test(real) ||
               (process.platform !== 'win32' && (stat.mode & 0o111) !== 0)) {
      await reveal(file);
    } else if (mac) {
      if (/\.html?$/i.test(real)) { await openPreview(real); }
      else if (/\.(?:png|jpe?g|webp|heic|gif|pdf|tiff?|bmp)$/i.test(real)) {
        await run('/usr/bin/open', ['-a', 'Preview', real]);
      } else { await run('/usr/bin/open', [real]); }
    } else { await systemOpen(vscode.Uri.file(real)); }
  } catch {
    if (file && !locate) {
      try { await reveal(file); vscode.window.setStatusBarMessage(t('无法直接打开，已定位文件', 'Could not open the file. Showing it in its folder instead'), 3500); return; }
      catch { /* present the copy action below */ }
    }
    if (await vscode.window.showErrorMessage(t('外部应用无法打开此链接。', 'No app could open this link.'), copyAddress) === copyAddress) {
      await vscode.env.clipboard.writeText(to.target);
    }
  }
}
