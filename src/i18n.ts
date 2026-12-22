// Two UI languages, written side by side at the call site: t('中文', 'English').
// No static 'vscode' import: this file also loads in the session worker, which
// has no such module and takes the language from the environment instead.

export type Lang = 'zh' | 'en';

function detect(): Lang {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const vscode = require('vscode');
    const chosen = vscode.workspace.getConfiguration('claudeSessionManager').get('language', 'auto');
    const lang: Lang = chosen === 'zh' || chosen === 'en' ? chosen
      : String(vscode.env.language || 'en').toLowerCase().startsWith('zh') ? 'zh' : 'en';
    process.env.CSM_LANG = lang; // worker threads copy the environment when they start
    return lang;
  } catch {
    return process.env.CSM_LANG === 'zh' ? 'zh' : 'en';
  }
}

export const lang: Lang = detect();
export const t = (zh: string, en: string): string => lang === 'zh' ? zh : en;
/** for <html lang="…"> in webviews; their scripts read it back to pick the language */
export const htmlLang = lang === 'zh' ? 'zh-CN' : 'en';
