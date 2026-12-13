import MarkdownIt from 'markdown-it';
// @ts-ignore
import taskLists from 'markdown-it-task-lists';
// @ts-ignore
import container from 'markdown-it-container';
// @ts-ignore
import deflist from 'markdown-it-deflist';
// @ts-ignore
import footnote from 'markdown-it-footnote';
// @ts-ignore
import sub from 'markdown-it-sub';
// @ts-ignore
import sup from 'markdown-it-sup';
// @ts-ignore
import ins from 'markdown-it-ins';
// @ts-ignore
import mark from 'markdown-it-mark';
// @ts-ignore
import abbr from 'markdown-it-abbr';
// @ts-ignore
import { full as emoji } from 'markdown-it-emoji';
import katex from '@vscode/markdown-it-katex';

import hljs from 'highlight.js';
import { ThemeManager } from '../shared/themeManager';
import { SettingsManager, SettingDefinition } from '../shared/settingsManager';
import { ToolbarManager } from '../shared/toolbarManager';
import { applyToolbarLayout } from '../shared/toolbarLayout';
import { Utils } from '../shared/utils';
import { MdToPdfExporter } from './mdToPdfExporter';
import { Icons } from '../shared/icons';
import { vscode, debounce } from '../shared/common';
import { FeedbackModal } from '../shared/feedbackModal';
import { ProjectsModal } from '../shared/projectsModal';
import { InfoTooltip } from '../shared/infoTooltip';
import { I18n } from '../shared/i18n';
import TurndownService from 'turndown';
// @ts-ignore
import { gfm } from 'turndown-plugin-gfm';
// @ts-ignore
import mermaid from 'mermaid';

I18n.setVsCodeApi(vscode);
I18n.init();

// Inline custom plugin that mimics the markdown-it-mermaid API and behavior,
// but uses standard ES imports bundled properly by esbuild for the browser.
function markdownItMermaid(md: any) {
    md.mermaid = mermaid;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (mermaid as any).loadPreferences = function (preferences: any) {
        let theme = preferences.get('mermaid-theme');
        if (theme === undefined) {
            theme = 'default';
        }
        let ganttAxisFormat = preferences.get('gantt-axis-format');
        if (ganttAxisFormat === undefined) {
            ganttAxisFormat = '%Y-%m-%d';
        }
        mermaid.initialize({
            theme: theme,
            gantt: {
                axisFormatter: [
                    [
                        ganttAxisFormat,
                        function (date: Date) {
                            return date.getDay() === 1;
                        }
                    ]
                ]
            }
        } as any);
        return {
            'mermaid-theme': theme,
            'gantt-axis-format': ganttAxisFormat
        };
    };
}

// Enhanced task list plugin that reliably detects both empty and populated task items (- [ ], - [x])
function customTaskLists(md: any, options?: { enabled?: boolean }) {
    const disableCheckboxes = options && options.enabled !== undefined ? !options.enabled : false;

    md.core.ruler.after('inline', 'github-task-lists', function (state: any) {
        const tokens = state.tokens;
        for (let i = 2; i < tokens.length; i++) {
            if (isTodoItem(tokens, i)) {
                todoify(tokens[i], state.Token, disableCheckboxes);
                attrSet(tokens[i - 2], 'class', 'task-list-item' + (!disableCheckboxes ? ' enabled' : ''));
                const pIdx = parentToken(tokens, i - 2);
                if (pIdx >= 0) {
                    attrSet(tokens[pIdx], 'class', 'contains-task-list');
                }
            }
        }
    });
}

function attrSet(token: any, name: string, value: string) {
    const index = token.attrIndex(name);
    const attr = [name, value];
    if (index < 0) {
        token.attrPush(attr);
    } else {
        token.attrs[index] = attr;
    }
}

function parentToken(tokens: any[], index: number) {
    const targetLevel = tokens[index].level - 1;
    for (let i = index - 1; i >= 0; i--) {
        if (tokens[i].level === targetLevel) {
            return i;
        }
    }
    return -1;
}

function isTodoItem(tokens: any[], index: number) {
    return tokens[index].type === 'inline' &&
        tokens[index - 1].type === 'paragraph_open' &&
        tokens[index - 2].type === 'list_item_open' &&
        startsWithTodoMarkdown(tokens[index]);
}

function startsWithTodoMarkdown(token: any) {
    const c = token.content || '';
    return c === '[ ]' || c === '[x]' || c === '[X]' ||
        c.startsWith('[ ] ') || c.startsWith('[x] ') || c.startsWith('[X] ');
}

function todoify(token: any, TokenConstructor: any, disableCheckboxes: boolean) {
    const isChecked = token.content.startsWith('[x]') || token.content.startsWith('[X]');

    const checkbox = new TokenConstructor('html_inline', '', 0);
    const disabledAttr = disableCheckboxes ? ' disabled=""' : '';
    checkbox.content = '<input class="task-list-item-checkbox"' + (isChecked ? ' checked=""' : '') + disabledAttr + ' type="checkbox">';

    token.children.unshift(checkbox);
    if (token.children[1]) {
        token.children[1].content = token.children[1].content.slice(3);
    }
    token.content = token.content.slice(3);
}

// ===== Throttle Utility =====
function throttleRAF(fn: () => void): () => void {
    let ticking = false;
    return () => {
        if (!ticking) {
            ticking = true;
            requestAnimationFrame(() => {
                fn();
                ticking = false;
            });
        }
    };
}

// ===== State =====
let isPreviewView = true;
let isEditMode = false;
let isPreviewEditMode = false;
let isVersionPreviewMode = false;
let isSaving = false;
let shouldExitEditMode = false;
type MarkdownMode = 'preview' | 'splitEdit' | 'previewEdit';
let pendingModeSwitch: MarkdownMode | null = null;
let originalContent = '';
let currentContent = '';
let toolbarManager: ToolbarManager | null = null;
let mdSettingsManager: SettingsManager | null = null;
const resolvedImageUriCache = new Map<string, string>();
let documentUri = '';
let documentDirUri = '';
let workspaceFolderUri: string | null = null;

// Turndown (HTML -> Markdown)
const turndownService = new TurndownService({
    headingStyle: 'atx',
    hr: '---',
    bulletListMarker: '-',
    codeBlockStyle: 'fenced',
    emDelimiter: '*',
    strongDelimiter: '**',
});
turndownService.use(gfm);

// Custom Turndown escaping: avoid escaping underscores inside words (e.g. snake_case or file_name.md)
const turndownEscapes: Array<[RegExp, string]> = [
    [/\\/g, '\\\\'],
    [/\*/g, '\\*'],
    [/^-/g, '\\-'],
    [/^\+ /g, '\\+ '],
    [/^(=+)/g, '\\$1'],
    [/^(#{1,6}) /g, '\\$1 '],
    [/`/g, '\\`'],
    [/^~~~/g, '\\~~~'],
    [/\[/g, '\\['],
    [/\]/g, '\\]'],
    [/^>/g, '\\>'],
    [/^(\d+)\. /g, '$1\\. ']
];

turndownService.escape = function (string: string): string {
    return turndownEscapes.reduce((accumulator, escape) => {
        return accumulator.replace(escape[0], escape[1]);
    }, string)
    .replace(/(?<![a-zA-Z0-9])_|_(?![a-zA-Z0-9])/gu, '\\_')
    .replace(/\\\[([ xX]?)\\\]/g, '[$1]')
    .replace(/^\\([*+-]) \[([ xX]?)\]/g, '$1 [$2]');
};

// Custom listItem rule: single space after list marker (- instead of -   ) and normalize task checkboxes
turndownService.addRule('listItem', {
    filter: 'li',
    replacement: function (content, node, options) {
        let prefix = (options.bulletListMarker || '-') + ' ';
        const parent = node.parentNode as HTMLElement | null;
        if (parent && parent.nodeName === 'OL') {
            const start = parent.getAttribute('start');
            const index = Array.prototype.indexOf.call(parent.children, node);
            prefix = (start ? Number(start) + index : index + 1) + '. ';
        }
        content = content.replace(/^(\[[ xX]\])\s+/, '$1 ');
        const isParagraph = /\n$/.test(content);
        let contentStr = content.replace(/^\n+/, '').replace(/\n+$/, '') + (isParagraph ? '\n' : '');
        contentStr = contentStr.replace(/\n/gm, '\n' + ' '.repeat(prefix.length));
        return prefix + contentStr + (node.nextSibling ? '\n' : '');
    }
});

// Custom taskListItems rule: support task checkboxes in both tight and loose lists
turndownService.addRule('taskListItems', {
    filter: function (node) {
        return (node as HTMLInputElement).type === 'checkbox' && Boolean(
            (node.parentNode && node.parentNode.nodeName === 'LI') ||
            (node.parentNode && node.parentNode.nodeName === 'P' && node.parentNode.parentNode && node.parentNode.parentNode.nodeName === 'LI')
        );
    },
    replacement: function (_content, node) {
        return ((node as HTMLInputElement).checked ? '[x]' : '[ ]') + ' ';
    }
});

// Custom tableCell rule: remove aggressive 1\. escaping at the start of table cells
turndownService.addRule('tableCell', {
    filter: ['th', 'td'],
    replacement: function (content, node) {
        const cleanContent = content.replace(/^(\s*)(\d+)\\\./gm, '$1$2.');
        const parent = node.parentNode as HTMLElement | null;
        const isFirst = parent ? (!node.previousElementSibling || Array.prototype.indexOf.call(parent.childNodes, node) === 0) : true;
        return (isFirst ? '| ' : ' ') + cleanContent + ' |';
    }
});

function decodeStoredFenceCode(encoded: string | null): string | null {
    if (!encoded) {
        return null;
    }
    try {
        return decodeURIComponent(encoded);
    } catch {
        return encoded;
    }
}

function formatFencedMarkdown(info: string, code: string): string {
    const normalized = code.replace(/\r\n/g, '\n').replace(/\n+$/, '');
    const longestFence = Math.max(3, ...Array.from(normalized.matchAll(/`+/g), match => match[0].length + 1));
    const fence = '`'.repeat(longestFence);
    return `\n\n${fence}${info}\n${normalized}\n${fence}\n\n`;
}

// Custom Turndown rules to preserve Mermaid diagrams and code blocks without loss
turndownService.addRule('mermaidBlock', {
    filter: (node) => {
        return node.nodeName === 'DIV' && node.classList.contains('mermaid');
    },
    replacement: (_content, node) => {
        const el = node as HTMLElement;
        const code = decodeStoredFenceCode(el.getAttribute('data-mermaid-code')) || el.textContent || '';
        const info = el.getAttribute('data-fence-info') || 'mermaid';
        return formatFencedMarkdown(info, code);
    }
});

turndownService.addRule('fencedCodeBlockContainer', {
    filter: (node) => {
        return node.nodeName === 'DIV' && node.classList.contains('code-block');
    },
    replacement: (_content, node) => {
        const el = node as HTMLElement;
        const info = el.getAttribute('data-fence-info') || '';
        const originalCode = decodeStoredFenceCode(el.getAttribute('data-code'));

        let code = '';
        const codeLines = el.querySelectorAll('.code-line');
        if (codeLines.length > 0) {
            code = Array.from(codeLines).map(line => line.textContent || '').join('\n');
        } else {
            const preCode = el.querySelector('pre > code');
            if (preCode) {
                code = preCode.textContent || '';
            } else if (originalCode !== null) {
                code = originalCode;
            }
        }

        if (originalCode !== null && code.replace(/\r\n/g, '\n').trim() === originalCode.replace(/\r\n/g, '\n').trim()) {
            code = originalCode;
        }

        return formatFencedMarkdown(info, code);
    }
});

turndownService.addRule('katexBlock', {
    filter: (node) => {
        return node.nodeName === 'SPAN' && (node.classList.contains('katex') || node.classList.contains('katex-display'));
    },
    replacement: (content, node) => {
        const el = node as HTMLElement;
        const annotation = el.querySelector('annotation');
        if (annotation && annotation.textContent) {
            const tex = annotation.textContent;
            return el.classList.contains('katex-display') ? `\n\n$$${tex}$$\n\n` : `$${tex}$`;
        }
        return content;
    }
});

import { detectIsRTL } from '../shared/rtlUtils';

// Settings
let currentSettings = {
    stickyToolbar: true,
    wordWrap: true,
    syncScroll: true,
    previewPosition: 'right',
    showOutline: true,
    showLineNumbers: true,
    showDocumentLineNumbers: false,
    moveMdButtonsToEnd: false,
    showPopups: true,
    showScrollToTop: true,
    textSize: 100,
    isMdEnabled: true,
    enableModeToggleShortcut: true,
    modeSwitchBehavior: 'save' as 'save' | 'prompt',
    textDirection: 'auto' as 'auto' | 'ltr' | 'rtl',
    autoSave: false,
    autoSaveDelay: 1000,
    autoSaveDelayOverride: 0,
    editorAutoSaveDelay: 1000
};
let autoSaveTimer: any = null;
let lastSaveContent = '';

const MIN_TEXT_SIZE = 70;
const MAX_TEXT_SIZE = 200;
const TEXT_SIZE_STEP = 10;
let currentTextSize = (() => {
    try {
        const stored = localStorage.getItem('xlsx_viewer_md_text_size');
        if (stored) {
            const val = parseInt(stored, 10);
            if (Number.isFinite(val) && val >= MIN_TEXT_SIZE && val <= MAX_TEXT_SIZE) {
                return val;
            }
        }
    } catch {}
    return 100;
})();

function applyTextSizeToDom(size: number) {
    const scale = size / 100;
    const previewFontSize = (14 * scale).toFixed(1) + 'px';
    const editorFontSize = (13 * scale).toFixed(1) + 'px';
    document.documentElement.style.setProperty('--md-font-scale', String(scale));
    document.documentElement.style.setProperty('--md-preview-font-size', previewFontSize);
    document.documentElement.style.setProperty('--md-editor-font-size', editorFontSize);
}
applyTextSizeToDom(currentTextSize);

let isFocusMode = false;
let searchMatches: Element[] = [];
let searchCurrentIndex = -1;
const previewOnlyTableActions = new Set(['tableAddRowBelow', 'tableRemoveRow', 'tableAddColumnRight', 'tableRemoveColumn']);
const tableControlActions = ['tableAddRowBelow', 'tableRemoveRow', 'tableAddColumnRight', 'tableRemoveColumn'];
let lastTableCellContext: HTMLTableCellElement | null = null;
let lastHoveredTable: HTMLTableElement | null = null;
let forcedTableActionTable: HTMLTableElement | null = null;
const maxPreviewHistoryEntries = 200;
let previewUndoStack: string[] = [];
let previewRedoStack: string[] = [];
let previewHistoryTimer: number | null = null;

// Split Edit: which side the user last clicked, and the debounce timer for pushing
// rendered-side (WYSIWYG) edits back into the plain-markdown textarea.
let activePane: 'editor' | 'preview' = 'editor';
let previewToEditorTimer: number | null = null;

function isPreviewWysiwygTarget(): boolean {
    return isPreviewEditMode || (isEditMode && activePane === 'preview');
}

// ===== Utilities =====
const $ = Utils.$;

function slugify(text: string) {
    return text
        .toLowerCase()
        .trim()
        .replace(/[`~!@#$%^&*()+=\[\]{}|\\;:'",.<>/?]/g, '')
        .replace(/\s+/g, '-')
        .replace(/-+/g, '-');
}

function escapeHtmlAttr(value: string) {
    return value
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function decodeURIComponentSafe(value: string): string {
    try {
        return decodeURIComponent(value);
    } catch {
        try {
            return decodeURI(value);
        } catch {
            return value;
        }
    }
}

function isRemoteOrInlineUri(value: string): boolean {
    return /^(https?:|data:|mailto:|#|vscode-webview:|vscode-resource:)/i.test(value) || value.includes('vscode-cdn.net');
}

function shouldResolveLocalImage(value: string): boolean {
    const src = (value || '').trim();
    if (!src) {
        return false;
    }
    return !isRemoteOrInlineUri(src);
}

function wrapCodeLines(html: string): string {
    const lines = html.split('\n');
    if (lines.length > 0 && lines[lines.length - 1] === '') {
        lines.pop();
    }
    if (lines.length === 0) return '<span class="code-line"> </span>';

    let openStack: string[] = [];

    return lines.map(line => {
        const reopenTags = openStack.join('');
        const tagRegex = /<(\/?)([a-z][a-z0-9]*)[^>]*?>/gi;
        let m;
        while ((m = tagRegex.exec(line)) !== null) {
            if (m[1] === '/') {
                openStack.pop();
            } else {
                openStack.push(m[0]);
            }
        }
        const closeTags = openStack.slice().reverse().map(tag => {
            const nameMatch = tag.match(/<([a-z][a-z0-9]*)/i);
            return nameMatch ? `</${nameMatch[1]}>` : '';
        }).join('');
        return `<span class="code-line">${reopenTags}${line}${closeTags}</span>`;
    }).join('');
}

function setButtonsEnabled(enabled: boolean) {
    const ids = ['enableMdEditorButton', 'disableMdEditorButton', 'toggleViewButton', 'toggleEditModeButton', 'previewEditButton', 'saveEditsButton',
        'cancelEditsButton', 'toggleBackgroundButton', 'openSettingsButton', 'versionHistoryButton'];
    ids.forEach((id) => {
        const el = $(id) as HTMLButtonElement;
        if (el) el.disabled = !enabled;
    });
}

function getPreviewSnapshot(): string {
    const preview = $('markdownPreview');
    return preview ? preview.innerHTML : '';
}

function trimPreviewHistory() {
    if (previewUndoStack.length > maxPreviewHistoryEntries) {
        previewUndoStack = previewUndoStack.slice(previewUndoStack.length - maxPreviewHistoryEntries);
    }
    if (previewRedoStack.length > maxPreviewHistoryEntries) {
        previewRedoStack = previewRedoStack.slice(previewRedoStack.length - maxPreviewHistoryEntries);
    }
}

function pushPreviewUndoSnapshot(snapshot: string, clearRedo = true) {
    const last = previewUndoStack[previewUndoStack.length - 1];
    if (last === snapshot) {
        return;
    }

    previewUndoStack.push(snapshot);
    if (clearRedo) {
        previewRedoStack = [];
    }
    trimPreviewHistory();
}

function capturePreviewHistory() {
    if (!isEditMode) {
        return;
    }
    pushPreviewUndoSnapshot(getPreviewSnapshot(), true);
}

function schedulePreviewHistoryCapture() {
    if (!isEditMode) {
        return;
    }

    if (previewHistoryTimer !== null) {
        window.clearTimeout(previewHistoryTimer);
    }

    previewHistoryTimer = window.setTimeout(() => {
        previewHistoryTimer = null;
        capturePreviewHistory();
    }, 200);
}

function initializePreviewHistory() {
    previewUndoStack = [];
    previewRedoStack = [];
    const initial = getPreviewSnapshot();
    previewUndoStack.push(initial);
    trimPreviewHistory();
}

function restorePreviewSnapshot(snapshot: string) {
    const preview = $('markdownPreview');
    if (!preview) {
        return;
    }

    preview.innerHTML = snapshot;
    preview.contentEditable = 'true';
    enhancePreviewTablesForEditing();
    refreshSyncMetrics();
    requestAnimationFrame(() => {
        updateScrollSpy();
        updateProgressBar();
        reapplySearch();
        requestLocalImageResolution();
    });

    // In Split Edit, mirror the restored rendered side back into the markdown textarea
    if (!isPreviewEditMode) {
        schedulePreviewToEditorSync();
    }
}

function performPreviewUndo() {
    if (!isEditMode || previewUndoStack.length <= 1) {
        return;
    }

    const current = previewUndoStack.pop();
    if (!current) {
        return;
    }

    previewRedoStack.push(current);
    trimPreviewHistory();

    const previous = previewUndoStack[previewUndoStack.length - 1];
    if (previous !== undefined) {
        restorePreviewSnapshot(previous);
    }
}

function performPreviewRedo() {
    if (!isEditMode || previewRedoStack.length === 0) {
        return;
    }

    const next = previewRedoStack.pop();
    if (!next) {
        return;
    }

    pushPreviewUndoSnapshot(next, false);
    restorePreviewSnapshot(next);
}

function capturePreviewMutation(beforeSnapshot: string) {
    if (!isEditMode) {
        return;
    }

    const afterSnapshot = getPreviewSnapshot();
    if (afterSnapshot === beforeSnapshot) {
        return;
    }

    const last = previewUndoStack[previewUndoStack.length - 1];
    if (last !== beforeSnapshot) {
        previewUndoStack.push(beforeSnapshot);
    }

    pushPreviewUndoSnapshot(afterSnapshot, true);
}

// ===== Markdown-it Setup =====
const md = new MarkdownIt({
    html: true,
    linkify: true,
    typographer: false,
    breaks: true, // GFM style line breaks
    highlight: function (str, lang) {
        if (lang && hljs.getLanguage(lang)) {
            try {
                return hljs.highlight(str, { language: lang }).value;
            } catch (__) { }
        }
        return ''; // use external default escaping
    }
});
md.use(customTaskLists, { enabled: true });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
md.use(container as any, 'warning');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
md.use(container as any, 'info');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
md.use(container as any, 'error');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
md.use(container as any, 'success');

md.use(deflist);
md.use(footnote);
md.use(katex);
md.use(sub);
md.use(sup);
md.use(ins);
md.use(mark);
md.use(abbr);
md.use(emoji);
md.use(markdownItMermaid);

// Support link & image destinations with unencoded spaces (e.g. Typora Windows file paths)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const originalParseLinkDestination = (md.helpers as any).parseLinkDestination;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(md.helpers as any).parseLinkDestination = function (str: string, start: number, max: number) {
    if (str.charCodeAt(start) === 0x3C /* < */) {
        return originalParseLinkDestination(str, start, max);
    }

    const res = originalParseLinkDestination(str, start, max);
    let isValidEnd = false;
    if (res.ok) {
        let p = res.pos;
        while (p < max && (str.charCodeAt(p) === 0x20 || str.charCodeAt(p) === 0x09)) {
            p++;
        }
        if (p < max && str.charCodeAt(p) === 0x29 /* ) */) {
            isValidEnd = true;
        } else if (p < max) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const titleRes = (md.helpers as any).parseLinkTitle(str, p, max);
            if (titleRes.ok) {
                let afterTitle = titleRes.pos;
                while (afterTitle < max && (str.charCodeAt(afterTitle) === 0x20 || str.charCodeAt(afterTitle) === 0x09)) {
                    afterTitle++;
                }
                if (afterTitle < max && str.charCodeAt(afterTitle) === 0x29 /* ) */) {
                    isValidEnd = true;
                }
            }
        }
    }

    if (res.ok && isValidEnd) {
        return res;
    }

    // Fallback: allow spaces in path until closing ')' or valid title quote
    let pos = start;
    let level = 0;
    while (pos < max) {
        const code = str.charCodeAt(pos);
        if (code === 0x0A /* \n */) {
            break;
        }

        if (pos > start && (str.charCodeAt(pos - 1) === 0x20 || str.charCodeAt(pos - 1) === 0x09)) {
            if (code === 0x22 /* " */ || code === 0x27 /* ' */) {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                const titleRes = (md.helpers as any).parseLinkTitle(str, pos, max);
                if (titleRes.ok) {
                    let after = titleRes.pos;
                    while (after < max && (str.charCodeAt(after) === 0x20 || str.charCodeAt(after) === 0x09)) {
                        after++;
                    }
                    if (after < max && str.charCodeAt(after) === 0x29 /* ) */) {
                        let destEnd = pos - 1;
                        while (destEnd > start && (str.charCodeAt(destEnd - 1) === 0x20 || str.charCodeAt(destEnd - 1) === 0x09)) {
                            destEnd--;
                        }
                        return {
                            ok: true,
                            pos: destEnd,
                            str: str.slice(start, destEnd)
                        };
                    }
                }
            }
        }

        if (code === 0x28 /* ( */) {
            level++;
        } else if (code === 0x29 /* ) */) {
            if (level === 0) {
                break;
            }
            level--;
        }
        pos++;
    }

    if (pos > start && level === 0) {
        let destEnd = pos;
        while (destEnd > start && (str.charCodeAt(destEnd - 1) === 0x20 || str.charCodeAt(destEnd - 1) === 0x09)) {
            destEnd--;
        }
        return {
            ok: true,
            pos: destEnd,
            str: str.slice(start, destEnd)
        };
    }

    return res;
};

// Inline code styling
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const defaultInlineCode = md.renderer.rules.code_inline || function (tokens: any, idx: number, options: any, env: any, self: any) {
    return self.renderToken(tokens, idx, options);
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
md.renderer.rules.code_inline = function (tokens: any, idx: number, options: any, env: any, self: any) {
    tokens[idx].attrJoin('class', 'inline-code');
    return defaultInlineCode(tokens, idx, options, env, self);
};

// Inject line numbers for sync scroll
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function injectLineNumbers(tokens: any, idx: number, options: any, env: any, self: any) {
    const token = tokens[idx];
    if (token.map && token.level === 0) {
        token.attrSet('data-line', String(token.map[0]));
        token.attrSet('data-doc-line', String(token.map[0] + 1));
    }
    return self.renderToken(tokens, idx, options, env, self);
}

// Apply to block-level elements
md.renderer.rules.paragraph_open = injectLineNumbers;
md.renderer.rules.heading_open = injectLineNumbers;
md.renderer.rules.bullet_list_open = injectLineNumbers;
md.renderer.rules.ordered_list_open = injectLineNumbers;
md.renderer.rules.list_item_open = injectLineNumbers;
md.renderer.rules.blockquote_open = injectLineNumbers;
md.renderer.rules.hr = injectLineNumbers;

md.renderer.rules.table_open = function (tokens: any, idx: number, options: any, env: any, self: any) {
    tokens[idx].attrJoin('class', 'md-table');
    return injectLineNumbers(tokens, idx, options, env, self);
};

// Heading close: inject anchor links for copyable heading URLs
md.renderer.rules.heading_close = function (tokens: any, idx: number, options: any, env: any, self: any) {
    const openToken = tokens[idx - 2];
    const id = openToken && openToken.type === 'heading_open' ? openToken.attrGet('id') : null;
    let anchor = '';
    if (id) {
        anchor = `<a class="heading-anchor" href="#${md.utils.escapeHtml(id)}" data-heading-id="${escapeHtmlAttr(encodeURIComponent(id))}" title="Copy link">#</a>`;
    }
    return anchor + self.renderToken(tokens, idx, options);
};

// Image renderer: add zoomable class for lightbox
const defaultImageRender = md.renderer.rules.image || function (tokens: any, idx: number, options: any, env: any, self: any) {
    return self.renderToken(tokens, idx, options);
};
md.renderer.rules.image = function (tokens: any, idx: number, options: any, env: any, self: any) {
    tokens[idx].attrJoin('class', 'md-image zoomable');
    tokens[idx].attrSet('loading', 'lazy');
    const src = (tokens[idx].attrGet('src') || '').trim();
    if (shouldResolveLocalImage(src)) {
        const resolved = resolvedImageUriCache.get(src) || resolvedImageUriCache.get(decodeURIComponentSafe(src));
        if (resolved) {
            tokens[idx].attrSet('src', resolved);
        } else {
            tokens[idx].attrSet('data-md-src', src);
        }
    }
    return defaultImageRender(tokens, idx, options, env, self);
};

// Local image path resolution: batching, viewport prioritization & concurrency control
const IMAGE_BATCH_SIZE = 100;
const MAX_CONCURRENT_IMAGE_BATCHES = 3;

const inFlightImageSources = new Set<string>();
const failedImageSources = new Set<string>();
let pendingImageBatches: string[][] = [];
let activeImageBatchRequests = 0;
let imageResolutionDebounceTimer: any = null;

function isElementNearPreviewViewport(el: Element, margin: number = 800): boolean {
    const preview = $('markdownPreview');
    if (!preview) {
        return false;
    }
    const rect = el.getBoundingClientRect();
    const previewRect = preview.getBoundingClientRect();
    return rect.bottom >= (previewRect.top - margin) && rect.top <= (previewRect.bottom + margin);
}

function resetImageResolutionState() {
    resolvedImageUriCache.clear();
    inFlightImageSources.clear();
    failedImageSources.clear();
    pendingImageBatches = [];
    activeImageBatchRequests = 0;
    if (imageResolutionDebounceTimer) {
        clearTimeout(imageResolutionDebounceTimer);
        imageResolutionDebounceTimer = null;
    }
}

function requestLocalImageResolution(immediate: boolean = false) {
    if (!immediate) {
        if (imageResolutionDebounceTimer) {
            clearTimeout(imageResolutionDebounceTimer);
        }
        imageResolutionDebounceTimer = setTimeout(() => {
            imageResolutionDebounceTimer = null;
            executeLocalImageResolution();
        }, 20);
        return;
    }
    executeLocalImageResolution();
}

function executeLocalImageResolution() {
    const preview = $('markdownPreview');
    if (!preview) {
        return;
    }

    const prioritySources = new Set<string>();
    const regularSources = new Set<string>();

    const checkAndCollect = (node: Element, rawSrc: string) => {
        const trimmed = (rawSrc || '').trim();
        if (!trimmed || !shouldResolveLocalImage(trimmed)) {
            return;
        }

        const cached = resolvedImageUriCache.get(trimmed) || resolvedImageUriCache.get(decodeURIComponentSafe(trimmed));
        if (cached) {
            node.setAttribute('src', cached);
            node.removeAttribute('data-md-src');
            return;
        }

        if (failedImageSources.has(trimmed) || failedImageSources.has(decodeURIComponentSafe(trimmed))) {
            return;
        }

        if (!node.hasAttribute('data-md-src')) {
            node.setAttribute('data-md-src', trimmed);
        }

        if (inFlightImageSources.has(trimmed) || inFlightImageSources.has(decodeURIComponentSafe(trimmed))) {
            return;
        }

        if (isElementNearPreviewViewport(node)) {
            prioritySources.add(trimmed);
        } else {
            regularSources.add(trimmed);
        }
    };

    preview.querySelectorAll('img[data-md-src]').forEach((node) => {
        const src = node.getAttribute('data-md-src') || '';
        checkAndCollect(node, src);
    });

    preview.querySelectorAll('img:not([data-md-src])').forEach((node) => {
        const src = node.getAttribute('src') || '';
        checkAndCollect(node, src);
    });

    prioritySources.forEach(src => regularSources.delete(src));

    const alreadyQueued = new Set<string>();
    for (const b of pendingImageBatches) {
        for (const s of b) {
            alreadyQueued.add(s);
        }
    }

    const newPriority: string[] = [];
    prioritySources.forEach(src => {
        if (!alreadyQueued.has(src)) {
            newPriority.push(src);
        }
    });

    const newRegular: string[] = [];
    regularSources.forEach(src => {
        if (!alreadyQueued.has(src)) {
            newRegular.push(src);
        }
    });

    if (newPriority.length > 0) {
        const priorityChunks: string[][] = [];
        for (let i = 0; i < newPriority.length; i += IMAGE_BATCH_SIZE) {
            priorityChunks.push(newPriority.slice(i, i + IMAGE_BATCH_SIZE));
        }
        pendingImageBatches.unshift(...priorityChunks);
    }

    if (newRegular.length > 0) {
        for (let i = 0; i < newRegular.length; i += IMAGE_BATCH_SIZE) {
            pendingImageBatches.push(newRegular.slice(i, i + IMAGE_BATCH_SIZE));
        }
    }

    processNextImageBatches();
}

function processNextImageBatches() {
    while (activeImageBatchRequests < MAX_CONCURRENT_IMAGE_BATCHES && pendingImageBatches.length > 0) {
        const batch = pendingImageBatches.shift();
        if (!batch || batch.length === 0) {
            continue;
        }

        for (const src of batch) {
            inFlightImageSources.add(src);
        }
        activeImageBatchRequests++;

        vscode.postMessage({
            command: 'resolveImageUris',
            sources: batch
        });
    }
}

function applyResolvedImageUris(resolved: Record<string, string>, requestedSources?: string[]) {
    activeImageBatchRequests = Math.max(0, activeImageBatchRequests - 1);

    if (resolved && typeof resolved === 'object') {
        Object.entries(resolved).forEach(([source, uri]) => {
            if (!source || !uri) {
                return;
            }
            resolvedImageUriCache.set(source, uri);
            inFlightImageSources.delete(source);
            const decoded = decodeURIComponentSafe(source);
            if (decoded !== source) {
                resolvedImageUriCache.set(decoded, uri);
                inFlightImageSources.delete(decoded);
            }
        });
    }

    if (Array.isArray(requestedSources)) {
        for (const req of requestedSources) {
            inFlightImageSources.delete(req);
            const decoded = decodeURIComponentSafe(req);
            inFlightImageSources.delete(decoded);
            if (!resolved || (!resolved[req] && !resolved[decoded])) {
                failedImageSources.add(req);
            }
        }
    }

    const preview = $('markdownPreview');
    if (preview) {
        preview.querySelectorAll('img[data-md-src]').forEach((node) => {
            const source = (node.getAttribute('data-md-src') || '').trim();
            const uri = resolvedImageUriCache.get(source) || resolvedImageUriCache.get(decodeURIComponentSafe(source));
            if (!uri) {
                return;
            }
            node.addEventListener('load', refreshDataLineCache, { once: true });
            node.setAttribute('src', uri);
            node.removeAttribute('data-md-src');
        });
    }

    refreshDataLineCache();
    processNextImageBatches();
}

// Fence (code blocks) needs special handling as it's a self-closing block token in terms of rendering
// eslint-disable-next-line @typescript-eslint/no-explicit-any
// eslint-disable-next-line @typescript-eslint/no-explicit-any
md.renderer.rules.fence = function (tokens: any, idx: number, options: any, env: any, self: any) {
    const token = tokens[idx];
    const info = token.info ? md.utils.unescapeAll(token.info).trim() : '';
    const langName = info ? info.split(/\s+/g)[0] : '';
    const code = token.content || '';

    const firstLine = code.trim().split(/\n/)[0].trim();
    if (langName === 'mermaid' || langName === 'flowchart' || (langName === '' && (firstLine === 'gantt' || firstLine === 'sequenceDiagram' || /^graph (?:TB|BT|RL|LR|TD);?$/.test(firstLine)))) {
        const dataLine = token.map && token.level === 0 ? ` data-line="${token.map[0]}" data-doc-line="${token.map[0] + 1}"` : '';
        const encoded = encodeURIComponent(code);
        const fenceInfo = info || 'mermaid';
        return `<div class="mermaid"${dataLine} data-mermaid-code="${escapeHtmlAttr(encoded)}" data-fence-info="${escapeHtmlAttr(fenceInfo)}" contenteditable="false">${md.utils.escapeHtml(code)}</div>`;
    }

    let highlighted = '';
    if (langName && hljs.getLanguage(langName)) {
        try {
            highlighted = hljs.highlight(code, { language: langName }).value;
        } catch {
            highlighted = md.utils.escapeHtml(code);
        }
    } else {
        highlighted = md.utils.escapeHtml(code);
    }

    const dataLine = token.map && token.level === 0 ? ` data-line="${token.map[0]}" data-doc-line="${token.map[0] + 1}"` : '';
    const langLabel = langName ? `<div class="code-lang">${md.utils.escapeHtml(langName)}</div>` : `<div class="code-lang muted">text</div>`;
    const encoded = encodeURIComponent(code);
    const copyLabel = I18n.t('table.copy', 'Copy');
    const copyButton = `<button class="code-copy" data-code="${escapeHtmlAttr(encoded)}" title="${copyLabel}">${Icons.Copy}<span>${copyLabel}</span></button>`;
    const langClass = langName ? ` class="language-${langName}"` : '';

    // Wrap each line for line numbers
    const numberedCode = wrapCodeLines(highlighted);

    return `<div class="code-block"${dataLine} data-code="${escapeHtmlAttr(encoded)}" data-fence-info="${escapeHtmlAttr(info)}"><div class="code-block-header" contenteditable="false">${langLabel}${copyButton}</div><pre><code${langClass}>${numberedCode}</code></pre></div>`;
};

function addHeadingIds(tokens: any[]) {
    const slugCounts: Record<string, number> = {};
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        if (token.type === 'heading_open') {
            const inline = tokens[i + 1];
            const text = inline && inline.type === 'inline' ? normalizeHeadingText(inline.content) : '';
            const baseSlug = slugify(text);
            if (!baseSlug) continue;

            const count = (slugCounts[baseSlug] || 0) + 1;
            slugCounts[baseSlug] = count;
            const id = count > 1 ? `${baseSlug}-${count}` : baseSlug;
            token.attrSet('id', id);
            token.attrJoin('class', 'md-heading');
        }
    }
}

function stripHeadingCopyLinkArtifacts(text: string): string {
    if (!text) {
        return '';
    }

    return text
        .replace(/\s*\[#\]\(#[^)\s]+(?:\s+"Copy link")?\)/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function normalizeHeadingText(text: string): string {
    const stripped = stripHeadingCopyLinkArtifacts(text);
    return md.utils.unescapeAll(stripped);
}

function sanitizeMarkdownCopyLinkArtifacts(markdown: string): string {
    if (!markdown) {
        return '';
    }

    return markdown.split('\n').map((line) => {
        if (!/^\s{0,3}#{1,6}\s+/.test(line)) {
            return line;
        }
        return stripHeadingCopyLinkArtifacts(line);
    }).join('\n');
}

function buildToc(tokens: any[]) {
    const items: Array<{ id: string; level: number; text: string }> = [];
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        if (token.type === 'heading_open') {
            const inline = tokens[i + 1];
            const text = inline && inline.type === 'inline' ? normalizeHeadingText(inline.content) : '';
            const id = token.attrGet('id');
            const level = parseInt((token.tag || 'h2').replace('h', ''), 10);
            if (id && text) {
                items.push({ id, level, text });
            }
        }
    }

    if (!items.length) {
        return `<div class="toc-empty">${I18n.t('toc.empty', 'No headings found')}</div>`;
    }

    return items.map((item, idx) => {
        const safeText = md.utils.escapeHtml(item.text);
        const depth = Math.max(0, item.level - 1);

        let guidesHtml = '';
        if (depth > 0) {
            const guides: string[] = [];
            for (let c = 0; c < depth; c++) {
                if (c === depth - 1) {
                    // Own connector column: check if a subsequent sibling at the same level exists under the same parent
                    let hasSibling = false;
                    for (let k = idx + 1; k < items.length; k++) {
                        if (items[k].level < item.level) {
                            break; // Parent boundary reached
                        }
                        if (items[k].level === item.level) {
                            hasSibling = true;
                            break;
                        }
                    }
                    guides.push(hasSibling ? 'tee' : 'corner');
                } else {
                    // Ancestor column: check if an ancestor branch at level (c + 2) continues past this item
                    const ancestorLevel = c + 2;
                    let hasContinuation = false;
                    for (let k = idx + 1; k < items.length; k++) {
                        if (items[k].level < ancestorLevel) {
                            break; // Higher ancestor boundary reached
                        }
                        if (items[k].level === ancestorLevel) {
                            hasContinuation = true;
                            break;
                        }
                    }
                    guides.push(hasContinuation ? 'line' : 'space');
                }
            }
            guidesHtml = `<span class="toc-guides" aria-hidden="true">${guides.map(g => `<span class="toc-guide toc-guide-${g}"></span>`).join('')}</span>`;
        }

        return `<div class="toc-item toc-level-${item.level}" data-level="${item.level}">${guidesHtml}<a href="#${item.id}" data-target="${item.id}" class="toc-link" title="${safeText}"><span class="toc-text">${safeText}</span></a></div>`;
    }).join('');
}

// ===== Rendering =====
function renderMermaidFlowcharts() {
    const mermaidLib = (md as any).mermaid;
    if (!mermaidLib) return;

    const nodes = document.querySelectorAll('.mermaid');
    if (nodes.length === 0) return;

    const isDark = document.body.classList.contains('dark-mode') ||
        document.body.classList.contains('dark-theme') ||
        document.body.classList.contains('vscode-dark') ||
        (document.body.classList.contains('vscode-theme') && document.body.classList.contains('vscode-dark'));

    mermaidLib.initialize({
        startOnLoad: false,
        theme: isDark ? 'dark' : 'default'
    });

    mermaidLib.run({
        nodes: Array.from(nodes) as any
    }).catch((err: any) => {
        console.error('Mermaid render error:', err);
    });
}

let isRenderingMarkdown = false;

function renderMarkdown(content: string) {
    I18n.detectAndApplyFromContent(content);
    const preview = $('markdownPreview');
    if (preview) {
        isRenderingMarkdown = true;
        const editor = $('markdownEditor') as HTMLTextAreaElement | null;
        const isEditorFocused = !!editor && document.activeElement === editor;
        const savedScrollTop = preview.scrollTop;
        const savedScrollLeft = preview.scrollLeft;
        const env: any = {};
        const normalizedContent = sanitizeMarkdownCopyLinkArtifacts(content || '');
        const tokens = md.parse(normalizedContent, env);
        addHeadingIds(tokens);
        preview.innerHTML = md.renderer.render(tokens, md.options, env);

        refreshSyncMetrics();

        // In split edit mode with sync scroll active and editor focused, synchronize preview smoothly without feedback loops
        if (isEditMode && !isPreviewEditMode && currentSettings.syncScroll && isEditorFocused && editor) {
            const editorMax = editor.scrollHeight - editor.clientHeight;
            const previewMax = preview.scrollHeight - preview.clientHeight;
            if (editorMax > 0 && previewMax > 0) {
                if (cachedEditorLineMap.length >= 2 && cachedPreviewLineMap.length >= 2) {
                    const sourceLine = interpolateLineFromTop(cachedEditorLineMap, editor.scrollTop);
                    preview.scrollTop = Math.max(0, Math.min(previewMax, interpolateTopFromLine(cachedPreviewLineMap, sourceLine)));
                } else {
                    preview.scrollTop = (editor.scrollTop / editorMax) * previewMax;
                }
            }
        } else if (savedScrollTop > 0 || savedScrollLeft > 0) {
            preview.scrollTop = savedScrollTop;
            preview.scrollLeft = savedScrollLeft;
        }

        preview.querySelectorAll('img').forEach((node) => {
            if (!(node instanceof HTMLImageElement)) return;
            if (!node.complete) {
                node.addEventListener('load', refreshDataLineCache, { once: true });
            }
        });
        updateToc(tokens);
        requestAnimationFrame(() => {
            // Any edit mode: keep the rendered side editable (WYSIWYG) with table tools
            if (isEditMode) {
                preview.contentEditable = 'true';
                enhancePreviewTablesForEditing();
                if (!isPreviewEditMode) {
                    // Render came from the markdown textarea: reset rendered-side undo history
                    initializePreviewHistory();
                }
            }
            updateScrollSpy();
            updateProgressBar();
            reapplySearch();
            requestLocalImageResolution();
            renderMermaidFlowcharts();
            requestAnimationFrame(() => {
                isRenderingMarkdown = false;
            });
        });
    }
}

let lastTocHtml = '';
function updateToc(tokens: any[]) {
    const tocBody = $('tocBody');
    if (!tocBody) return;
    const newHtml = buildToc(tokens);
    if (newHtml === lastTocHtml) return;
    lastTocHtml = newHtml;
    tocBody.innerHTML = newHtml;
}

function updateFormattingToolbarHeight() {
    const fmtToolbar = $('formattingToolbar');
    if (fmtToolbar && !fmtToolbar.classList.contains('hidden')) {
        const rect = fmtToolbar.getBoundingClientRect();
        const height = Math.max(28, Math.ceil(rect.height || 37));
        document.documentElement.style.setProperty('--formatting-height', `${height}px`);
    } else {
        document.documentElement.style.setProperty('--formatting-height', '0px');
    }
}

// ===== Edit Mode (Split View) =====
function setEditMode(enabled: boolean) {
    isEditMode = enabled;
    isPreviewEditMode = false;
    document.body.classList.toggle('edit-mode', enabled);
    document.body.classList.remove('preview-edit-mode');

    const editBtn = $('toggleEditModeButton');
    const previewEditBtn = $('previewEditButton');
    const saveBtn = $('saveEditsButton');
    const cancelBtn = $('cancelEditsButton');
    const container = $('markdownContainer');
    const editor = $('markdownEditor') as HTMLTextAreaElement;
    const preview = $('markdownPreview');

    const saveTarget = (saveBtn?.closest('.tooltip') as HTMLElement | null) || saveBtn;
    const cancelTarget = (cancelBtn?.closest('.tooltip') as HTMLElement | null) || cancelBtn;
    const editTarget = (editBtn?.closest('.tooltip') as HTMLElement | null) || editBtn;
    const previewEditTarget = (previewEditBtn?.closest('.tooltip') as HTMLElement | null) || previewEditBtn;

    if (editTarget) editTarget.classList.toggle('hidden', enabled);
    if (previewEditTarget) previewEditTarget.classList.toggle('hidden', enabled);

    if (saveTarget) saveTarget.classList.toggle('hidden', !enabled);
    if (cancelTarget) cancelTarget.classList.toggle('hidden', !enabled);

    // Toggle formatting toolbar
    const fmtToolbar = $('formattingToolbar');
    if (fmtToolbar) fmtToolbar.classList.toggle('hidden', !enabled);
    updateFormattingToolbarHeight();

    // In Split Edit the rendered side is editable too (WYSIWYG)
    if (preview) preview.contentEditable = enabled ? 'true' : 'false';

    if (enabled) {
        originalContent = currentContent;
        activePane = 'editor';

        container?.classList.add('split-view');
        container?.classList.remove('preview-edit');
        // Apply preview position (left or right)
        if (currentSettings.previewPosition === 'left') {
            container?.classList.add('preview-left');
        } else {
            container?.classList.remove('preview-left');
        }

        if (editor) editor.value = currentContent;

        // Cache line height and lock outer scroll after entering edit mode
        requestAnimationFrame(() => {
            updateCachedLineHeight();
            updateFormattingToolbarHeight();

            enhancePreviewTablesForEditing();
            initializePreviewHistory();

            // Lock outer scroll containers completely
            window.scrollTo(0, 0);
            document.body.scrollTop = 0;
            const content = $('content');
            if (content) {
                content.scrollTop = 0;
                content.scrollLeft = 0;
            }
            if (container) {
                container.scrollTop = 0;
                container.scrollLeft = 0;
            }

            if (editor) {
                editor.scrollTop = 0;
                editor.scrollLeft = 0;
                editor.focus({ preventScroll: true });
                editor.setSelectionRange(0, 0);
            }
            if (preview) preview.scrollTop = 0;

            refreshSyncMetrics();
            requestAnimationFrame(refreshSyncMetrics);
        });
    } else {
        // Exit edit mode
        previewUndoStack = [];
        previewRedoStack = [];
        if (previewToEditorTimer !== null) {
            window.clearTimeout(previewToEditorTimer);
            previewToEditorTimer = null;
        }
        container?.classList.remove('split-view');
        container?.classList.remove('preview-edit');
        container?.classList.remove('preview-left');
        updateFormattingToolbarHeight();
        renderMarkdown(currentContent);
    }

    updateStatusInfo();
}

// ===== Preview Edit Mode (WYSIWYG) =====
function setPreviewEditMode(enabled: boolean) {
    isPreviewEditMode = enabled;
    isEditMode = enabled;
    document.body.classList.toggle('edit-mode', enabled);
    document.body.classList.toggle('preview-edit-mode', enabled);

    const editBtn = $('toggleEditModeButton');
    const previewEditBtn = $('previewEditButton');
    const saveBtn = $('saveEditsButton');
    const cancelBtn = $('cancelEditsButton');
    const container = $('markdownContainer');
    const preview = $('markdownPreview');

    const saveTarget = (saveBtn?.closest('.tooltip') as HTMLElement | null) || saveBtn;
    const cancelTarget = (cancelBtn?.closest('.tooltip') as HTMLElement | null) || cancelBtn;
    const editTarget = (editBtn?.closest('.tooltip') as HTMLElement | null) || editBtn;
    const previewEditTarget = (previewEditBtn?.closest('.tooltip') as HTMLElement | null) || previewEditBtn;

    if (editTarget) editTarget.classList.toggle('hidden', enabled);
    if (previewEditTarget) previewEditTarget.classList.toggle('hidden', enabled);

    if (saveTarget) saveTarget.classList.toggle('hidden', !enabled);
    if (cancelTarget) cancelTarget.classList.toggle('hidden', !enabled);

    // Show formatting toolbar in preview edit mode
    const fmtToolbar = $('formattingToolbar');
    if (fmtToolbar) fmtToolbar.classList.toggle('hidden', !enabled);
    updateFormattingToolbarHeight();

    if (enabled) {
        originalContent = currentContent;

        container?.classList.remove('split-view');
        container?.classList.add('preview-edit');
        container?.classList.remove('preview-left');

        // Render the markdown then make preview editable
        renderMarkdown(currentContent);

        if (preview) {
            preview.contentEditable = 'true';
            enhancePreviewTablesForEditing();
            initializePreviewHistory();
            preview.focus({ preventScroll: true });
        }
    } else {
        // Exit preview edit mode
        if (preview) {
            preview.contentEditable = 'false';
        }
        previewUndoStack = [];
        previewRedoStack = [];
        if (previewHistoryTimer !== null) {
            window.clearTimeout(previewHistoryTimer);
            previewHistoryTimer = null;
        }
        container?.classList.remove('split-view');
        container?.classList.remove('preview-edit');
        container?.classList.remove('preview-left');
        updateFormattingToolbarHeight();
        renderMarkdown(currentContent);
    }

    updateStatusInfo();
}

function ensureVersionPreviewBanner(): HTMLElement {
    let banner = $('versionPreviewBanner');
    if (!banner) {
        banner = document.createElement('div');
        banner.id = 'versionPreviewBanner';
        banner.className = 'version-preview-banner hidden';
        banner.innerHTML = `
            <span id="versionPreviewText" class="version-preview-text"></span>
            <div class="version-preview-actions">
                <button id="restoreVersionButton" class="toggle-button" type="button">Restore</button>
                <button id="cancelVersionPreviewButton" class="toggle-button" type="button">Cancel</button>
            </div>
        `;

        const target = $('content') || document.body;
        target.insertBefore(banner, target.firstChild || null);

        const restoreBtn = $('restoreVersionButton') as HTMLButtonElement | null;
        const cancelBtn = $('cancelVersionPreviewButton') as HTMLButtonElement | null;
        restoreBtn?.addEventListener('click', () => {
            vscode.postMessage({ command: 'restoreVersion' });
        });
        cancelBtn?.addEventListener('click', () => {
            vscode.postMessage({ command: 'cancelVersionPreview' });
        });
    }

    return banner;
}

function setVersionPreviewMode(enabled: boolean, label?: string) {
    isVersionPreviewMode = enabled;
    document.body.classList.toggle('version-preview-mode', enabled);
    const preview = $('markdownPreview');
    if (preview) {
        preview.querySelectorAll('input.task-list-item-checkbox').forEach(cb => {
            (cb as HTMLInputElement).disabled = enabled;
        });
    }
    if (enabled) {
        isPreviewView = true;
        setEditMode(false);
        setPreviewEditMode(false);
        const banner = ensureVersionPreviewBanner();
        const text = $('versionPreviewText');
        if (text) {
            text.textContent = label || 'Previewing selected version (read-only)';
        }
        banner.classList.remove('hidden');
    } else {
        const banner = $('versionPreviewBanner');
        if (banner) {
            banner.classList.add('hidden');
        }
    }
}

let lastEditorScrollTop = 0;
let lastEditorScrollLeft = 0;
let lastEditorSelStart = 0;
let lastEditorSelEnd = 0;
let pendingPreviewEditScrollRestore: { top: number; left: number } | null = null;
let pendingPreviewEditScrollClearTimer: number | null = null;

function capturePreviewEditScroll() {
    const preview = $('markdownPreview');
    if (!preview) {
        return null;
    }

    return {
        top: preview.scrollTop,
        left: preview.scrollLeft
    };
}

function rememberPreviewEditScroll() {
    pendingPreviewEditScrollRestore = capturePreviewEditScroll();
    if (pendingPreviewEditScrollClearTimer !== null) {
        window.clearTimeout(pendingPreviewEditScrollClearTimer);
    }
    pendingPreviewEditScrollClearTimer = window.setTimeout(() => {
        pendingPreviewEditScrollRestore = null;
        pendingPreviewEditScrollClearTimer = null;
    }, 1500);
}

function restorePreviewEditScroll(scrollState: { top: number; left: number } | null = pendingPreviewEditScrollRestore) {
    if (!scrollState) {
        return;
    }

    const preview = $('markdownPreview') as HTMLElement | null;
    if (!preview) {
        return;
    }

    const applyScroll = () => {
        preview.scrollTop = scrollState.top;
        preview.scrollLeft = scrollState.left;
        if (isPreviewEditMode) {
            preview.focus({ preventScroll: true });
        }
    };

    applyScroll();
    requestAnimationFrame(() => {
        applyScroll();
        requestAnimationFrame(applyScroll);
    });
}

// ===== Rendered side (HTML) -> Markdown =====
function previewToMarkdown(): string {
    const preview = $('markdownPreview');
    if (!preview) {
        return currentContent;
    }

    // Sync checkbox checked state to attributes before cloning for Turndown
    preview.querySelectorAll('input[type="checkbox"]').forEach(cb => {
        const input = cb as HTMLInputElement;
        if (input.checked) {
            input.setAttribute('checked', '');
        } else {
            input.removeAttribute('checked');
        }
    });

    const clone = preview.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('.table-hover-tools').forEach(node => node.remove());
    clone.querySelectorAll('.heading-anchor').forEach(node => node.remove());
    clone.querySelectorAll('.code-block-header').forEach(node => node.remove());
    clone.querySelectorAll('.code-copy').forEach(node => node.remove());
    clone.querySelectorAll('td, th').forEach((cellNode) => {
        const cell = cellNode as HTMLTableCellElement;
        if ((cell.textContent || '').replace(/\u00a0/g, '').trim() === '') {
            cell.innerHTML = '';
        }
    });
    return turndownService.turndown(clone.innerHTML);
}

// Split Edit: schedule pushing rendered-side edits into the markdown textarea
function schedulePreviewToEditorSync() {
    if (!isEditMode || isPreviewEditMode) {
        return;
    }
    if (previewToEditorTimer !== null) {
        window.clearTimeout(previewToEditorTimer);
    }
    previewToEditorTimer = window.setTimeout(pushPreviewEditsToEditor, 250);
}

// Split Edit: write the rendered side back into the textarea WITHOUT re-rendering the preview
// (re-rendering would reset the caret while the user is typing there).
function pushPreviewEditsToEditor() {
    if (previewToEditorTimer !== null) {
        window.clearTimeout(previewToEditorTimer);
        previewToEditorTimer = null;
    }
    if (!isEditMode || isPreviewEditMode) {
        return;
    }
    const editor = $('markdownEditor') as HTMLTextAreaElement | null;
    if (!editor) {
        return;
    }

    const markdown = sanitizeMarkdownCopyLinkArtifacts(previewToMarkdown());
    if (markdown === editor.value) {
        return;
    }

    // Let Ctrl+Z in the text side undo this change
    pushUndoState(editor);

    // Stop scroll-sync from moving the preview while the user types there
    activeScrollSource = 'preview';
    if (scrollTimeout) clearTimeout(scrollTimeout);
    scrollTimeout = setTimeout(() => { activeScrollSource = null; }, 400);

    editor.value = markdown; // programmatic set: no 'input' event, so no re-render
    currentContent = markdown;
    refreshEditorLineCache();
    updateStatusInfo();
    scheduleMarkdownAutoSave();
}

function performSave(exitAfterSave = false, silent = false) {
    if (isSaving || !isEditMode) return;
    flushLivePreviewRender();
    pushPreviewEditsToEditor();
    isSaving = true;
    shouldExitEditMode = exitAfterSave;
    setButtonsEnabled(false);

    const editorEl = $('markdownEditor') as HTMLTextAreaElement | null;
    if (editorEl) {
        lastEditorScrollTop = editorEl.scrollTop;
        lastEditorScrollLeft = editorEl.scrollLeft;
        lastEditorSelStart = editorEl.selectionStart;
        lastEditorSelEnd = editorEl.selectionEnd;
    }

    if (isPreviewEditMode) {
        rememberPreviewEditScroll();
        currentContent = previewToMarkdown();
    } else if (editorEl) {
        currentContent = editorEl.value;
    }

    currentContent = sanitizeMarkdownCopyLinkArtifacts(currentContent);
    if (editorEl && editorEl.value !== currentContent) {
        editorEl.value = currentContent;
    }

    lastSaveContent = currentContent;
    if (autoSaveTimer) {
        clearTimeout(autoSaveTimer);
        autoSaveTimer = null;
    }
    vscode.postMessage({ command: 'saveMarkdown', text: currentContent, silent });
}

function getEditedMarkdown(): string {
    flushLivePreviewRender();
    if (isPreviewEditMode) {
        return sanitizeMarkdownCopyLinkArtifacts(previewToMarkdown());
    }
    if (isEditMode) {
        pushPreviewEditsToEditor();
        const editor = $('markdownEditor') as HTMLTextAreaElement | null;
        return sanitizeMarkdownCopyLinkArtifacts(editor?.value ?? currentContent);
    }
    return currentContent;
}

function switchMarkdownMode(mode: MarkdownMode) {
    if (mode === 'preview') {
        if (isPreviewEditMode) {
            setPreviewEditMode(false);
        } else if (isEditMode) {
            setEditMode(false);
        }
        return;
    }

    if (mode === 'splitEdit') {
        if (isPreviewEditMode) {
            setPreviewEditMode(false);
        }
        if (!isEditMode) {
            setEditMode(true);
        }
        return;
    }

    if (isEditMode && !isPreviewEditMode) {
        setEditMode(false);
    }
    if (!isPreviewEditMode) {
        setPreviewEditMode(true);
    }
}

function requestModeSwitch(mode: 'splitEdit' | 'previewEdit') {
    if (isVersionPreviewMode || isSaving || pendingModeSwitch) return;
    const targetMode: MarkdownMode = mode === 'splitEdit'
        ? (isEditMode && !isPreviewEditMode ? 'preview' : 'splitEdit')
        : (isPreviewEditMode ? 'preview' : 'previewEdit');

    if (!isEditMode) {
        switchMarkdownMode(targetMode);
        return;
    }

    currentContent = getEditedMarkdown();
    const editor = $('markdownEditor') as HTMLTextAreaElement | null;
    if (editor && !isPreviewEditMode) {
        editor.value = currentContent;
    }
    if (currentContent === originalContent) {
        switchMarkdownMode(targetMode);
        return;
    }

    pendingModeSwitch = targetMode;
    if (currentSettings.modeSwitchBehavior === 'save') {
        performSave(false);
    } else {
        if (autoSaveTimer) {
            clearTimeout(autoSaveTimer);
            autoSaveTimer = null;
        }
        showModeSwitchPrompt();
    }
}

function showModeSwitchPrompt() {
    let overlay = $('modeSwitchDialog');
    if (!overlay) {
        overlay = document.createElement('div');
        overlay.id = 'modeSwitchDialog';
        overlay.className = 'mode-switch-overlay';
        overlay.setAttribute('role', 'presentation');
        overlay.innerHTML = `
            <section class="mode-switch-dialog" role="dialog" aria-modal="true" aria-labelledby="modeSwitchTitle" aria-describedby="modeSwitchMessage">
                <h2 id="modeSwitchTitle"></h2>
                <p id="modeSwitchMessage"></p>
                <div class="mode-switch-actions">
                    <button type="button" class="mode-switch-button mode-switch-cancel" data-decision="cancel"></button>
                    <button type="button" class="mode-switch-button mode-switch-discard" data-decision="discard"></button>
                    <button type="button" class="mode-switch-button mode-switch-save" data-decision="save"></button>
                </div>
            </section>`;
        document.body.appendChild(overlay);
        overlay.addEventListener('click', event => {
            if (event.target === overlay) {
                handleModeSwitchDecision('cancel');
            }
        });
        overlay.querySelectorAll<HTMLButtonElement>('[data-decision]').forEach(button => {
            button.addEventListener('click', () => {
                const decision = button.dataset.decision;
                handleModeSwitchDecision(decision === 'save' || decision === 'discard' ? decision : 'cancel');
            });
        });
        document.addEventListener('keydown', event => {
            if (event.key === 'Escape' && overlay?.classList.contains('visible')) {
                event.preventDefault();
                handleModeSwitchDecision('cancel');
            }
        });
    }

    const text: Record<string, string> = {
        modeSwitchTitle: I18n.t('modeSwitch.title', 'Unsaved Markdown Changes'),
        modeSwitchMessage: I18n.t('modeSwitch.message', 'Save your changes before switching modes?')
    };
    for (const [id, value] of Object.entries(text)) {
        const element = $(id);
        if (element) element.textContent = value;
    }
    overlay.querySelector('[data-decision="save"]')!.textContent = I18n.t('modeSwitch.save', 'Save');
    overlay.querySelector('[data-decision="discard"]')!.textContent = I18n.t('modeSwitch.discard', 'Discard');
    overlay.querySelector('[data-decision="cancel"]')!.textContent = I18n.t('modeSwitch.cancel', 'Cancel');
    overlay.classList.add('visible');
    overlay.querySelector<HTMLButtonElement>('[data-decision="save"]')?.focus();
}

function handleModeSwitchDecision(decision: 'save' | 'discard' | 'cancel') {
    const targetMode = pendingModeSwitch;
    if (!targetMode) return;
    $('modeSwitchDialog')?.classList.remove('visible');

    if (decision === 'cancel') {
        pendingModeSwitch = null;
        if (currentSettings.autoSave && currentContent !== originalContent) {
            scheduleMarkdownAutoSave();
        }
        return;
    }

    if (decision === 'save') {
        performSave(false);
        return;
    }

    if (autoSaveTimer) {
        clearTimeout(autoSaveTimer);
        autoSaveTimer = null;
    }
    currentContent = originalContent;
    const editor = $('markdownEditor') as HTMLTextAreaElement | null;
    if (editor) editor.value = originalContent;
    pendingModeSwitch = null;
    switchMarkdownMode(targetMode);
}

function scheduleMarkdownAutoSave() {
    if (autoSaveTimer) clearTimeout(autoSaveTimer);
    if (!currentSettings.autoSave || !isEditMode || isVersionPreviewMode) return;
    const configuredDelay = Number(currentSettings.autoSaveDelay);
    const delay = Number.isFinite(configuredDelay) ? Math.max(0, configuredDelay) : 1000;
    autoSaveTimer = setTimeout(() => {
        autoSaveTimer = null;
        if (isSaving) { scheduleMarkdownAutoSave(); return; }
        if (isPreviewEditMode || currentContent !== originalContent) performSave(false, true);
    }, delay);
}

function cancelEdit() {
    if (livePreviewTimer) {
        clearTimeout(livePreviewTimer);
        livePreviewTimer = null;
    }
    if (previewToEditorTimer !== null) {
        window.clearTimeout(previewToEditorTimer);
        previewToEditorTimer = null;
    }
    currentContent = originalContent;
    const editor = $('markdownEditor') as HTMLTextAreaElement;
    if (editor) {
        editor.value = originalContent;
    }
    const preview = $('markdownPreview');
    if (preview) preview.contentEditable = 'false';
    renderMarkdown(originalContent);
    if (isPreviewEditMode) {
        setPreviewEditMode(false);
    } else {
        setEditMode(false);
    }
}

// ===== Live Preview =====
let livePreviewTimer: any = null;

function getAdaptiveRenderDebounceMs(contentLength: number): number {
    if (contentLength > 1_500_000) { // > 1.5MB (~40k+ lines)
        return 1000;
    }
    if (contentLength > 400_000) { // > 400KB (~10k+ lines)
        return 500;
    }
    if (contentLength > 100_000) { // > 100KB (~2.5k lines)
        return 300;
    }
    return 150; // Snappy default for normal files
}

function scheduleLivePreviewRender(content: string) {
    if (livePreviewTimer) {
        clearTimeout(livePreviewTimer);
    }
    const delay = getAdaptiveRenderDebounceMs(content.length);
    livePreviewTimer = setTimeout(() => {
        livePreviewTimer = null;
        renderMarkdown(content);
    }, delay);
}

function flushLivePreviewRender() {
    if (livePreviewTimer) {
        clearTimeout(livePreviewTimer);
        livePreviewTimer = null;
        renderMarkdown(currentContent);
    }
}

function onEditorInput() {
    const editor = $('markdownEditor') as HTMLTextAreaElement;
    if (!editor) return;

    activeScrollSource = 'editor';
    if (scrollTimeout) clearTimeout(scrollTimeout);
    scrollTimeout = setTimeout(() => { activeScrollSource = null; }, 300);

    currentContent = editor.value;
    updateEditorLineNumbers();
    scheduleMarkdownAutoSave();

    // Adaptive debounced live preview (scales with document size)
    scheduleLivePreviewRender(currentContent);

    updateStatusInfo();
}

// ===== Sync Scroll (proportional with line-based interpolation) =====
let activeScrollSource: string | null = null; // 'editor' or 'preview' or null
let scrollTimeout: any = null;
let cachedDataLineElements: HTMLElement[] = [];
let cachedPreviewLineMap: Array<{ line: number, top: number }> = [];
let cachedEditorLineMap: Array<{ line: number, top: number }> = [];
let cachedEditorLineHeight = 21;
let editorLineMeasureHost: HTMLDivElement | null = null;

function normalizeLineMap(entries: Array<{ line: number, top: number }>): Array<{ line: number, top: number }> {
    const sorted = entries
        .filter(entry => Number.isFinite(entry.line) && Number.isFinite(entry.top))
        .sort((a, b) => a.line - b.line || a.top - b.top);

    const deduped: Array<{ line: number, top: number }> = [];
    for (const entry of sorted) {
        const last = deduped[deduped.length - 1];
        if (!last || last.line !== entry.line) {
            deduped.push(entry);
        }
    }

    return deduped;
}

function findAnchorsForTop(map: Array<{ line: number, top: number }>, top: number) {
    let before = map[0];
    let after = map[map.length - 1];

    for (let i = 0; i < map.length; i++) {
        if (map[i].top <= top) {
            before = map[i];
        }
        if (map[i].top >= top) {
            after = map[i];
            break;
        }
    }

    return { before, after };
}

function findAnchorsForLine(map: Array<{ line: number, top: number }>, line: number) {
    let before = map[0];
    let after = map[map.length - 1];

    for (let i = 0; i < map.length; i++) {
        if (map[i].line <= line) {
            before = map[i];
        }
        if (map[i].line >= line) {
            after = map[i];
            break;
        }
    }

    return { before, after };
}

function interpolateLineFromTop(map: Array<{ line: number, top: number }>, top: number): number {
    if (map.length === 0) {
        return 0;
    }
    if (map.length === 1) {
        return map[0].line;
    }

    const { before, after } = findAnchorsForTop(map, top);
    if (after.top > before.top) {
        const frac = (top - before.top) / (after.top - before.top);
        return before.line + frac * (after.line - before.line);
    }

    return before.line;
}

function interpolateTopFromLine(map: Array<{ line: number, top: number }>, line: number): number {
    if (map.length === 0) {
        return 0;
    }
    if (map.length === 1) {
        return map[0].top;
    }

    const { before, after } = findAnchorsForLine(map, line);
    if (after.line > before.line) {
        const frac = (line - before.line) / (after.line - before.line);
        return before.top + frac * (after.top - before.top);
    }

    return before.top;
}

function ensureEditorLineMeasureHost(editor: HTMLTextAreaElement): HTMLDivElement {
    if (!editorLineMeasureHost) {
        editorLineMeasureHost = document.createElement('div');
        editorLineMeasureHost.id = 'editorLineMeasureHost';
        document.body.appendChild(editorLineMeasureHost);
    }

    const style = getComputedStyle(editor);
    editorLineMeasureHost.style.position = 'fixed';
    editorLineMeasureHost.style.visibility = 'hidden';
    editorLineMeasureHost.style.pointerEvents = 'none';
    editorLineMeasureHost.style.left = '-100000px';
    editorLineMeasureHost.style.top = '0';
    editorLineMeasureHost.style.zIndex = '-1';
    editorLineMeasureHost.style.boxSizing = 'border-box';
    editorLineMeasureHost.style.overflow = 'hidden';
    editorLineMeasureHost.style.height = '0';
    editorLineMeasureHost.style.maxHeight = '0';
    editorLineMeasureHost.style.contain = 'strict';
    editorLineMeasureHost.style.width = `${editor.clientWidth}px`;
    editorLineMeasureHost.style.padding = style.padding;
    editorLineMeasureHost.style.border = '0';
    editorLineMeasureHost.style.fontFamily = style.fontFamily;
    editorLineMeasureHost.style.fontSize = style.fontSize;
    editorLineMeasureHost.style.fontWeight = style.fontWeight;
    editorLineMeasureHost.style.fontStyle = style.fontStyle;
    editorLineMeasureHost.style.letterSpacing = style.letterSpacing;
    editorLineMeasureHost.style.lineHeight = style.lineHeight;
    editorLineMeasureHost.style.tabSize = style.tabSize;
    editorLineMeasureHost.style.whiteSpace = currentSettings.wordWrap ? 'pre-wrap' : 'pre';
    editorLineMeasureHost.style.wordWrap = currentSettings.wordWrap ? 'break-word' : 'normal';
    editorLineMeasureHost.style.overflowWrap = currentSettings.wordWrap ? 'break-word' : 'normal';

    return editorLineMeasureHost;
}

let lastEditorGutterLineCount = -1;

function syncEditorLineNumbersScroll() {
    const editor = $('markdownEditor') as HTMLTextAreaElement | null;
    const gutter = $('editorLineNumbers');
    if (editor && gutter && currentSettings.showDocumentLineNumbers) {
        gutter.scrollTop = editor.scrollTop;
    }
}

function updateEditorLineNumbers() {
    const gutter = $('editorLineNumbers');
    const editor = $('markdownEditor') as HTMLTextAreaElement | null;
    if (!gutter || !editor) {
        return;
    }
    if (!currentSettings.showDocumentLineNumbers) {
        return;
    }
    const lineCount = editor.value ? editor.value.split('\n').length : 1;
    if (lineCount !== lastEditorGutterLineCount) {
        lastEditorGutterLineCount = lineCount;
        const lines: string[] = new Array(lineCount);
        for (let i = 0; i < lineCount; i++) {
            lines[i] = String(i + 1);
        }
        gutter.textContent = lines.join('\n');
    }
    gutter.scrollTop = editor.scrollTop;
}

function refreshEditorLineCache() {
    updateEditorLineNumbers();
    const editor = $('markdownEditor') as HTMLTextAreaElement | null;
    if (!editor || editor.clientWidth <= 0) {
        cachedEditorLineMap = [];
        return;
    }

    const measureHost = ensureEditorLineMeasureHost(editor);
    measureHost.replaceChildren();

    const fragment = document.createDocumentFragment();
    const lines = editor.value.split('\n');

    lines.forEach((line, index) => {
        const row = document.createElement('div');
        row.textContent = line.length > 0 ? line : '\u200b';
        row.setAttribute('data-editor-line', String(index));
        fragment.appendChild(row);
    });

    measureHost.appendChild(fragment);
    const rows = Array.from(measureHost.querySelectorAll('[data-editor-line]')) as HTMLElement[];
    cachedEditorLineMap = rows.map((row, index) => ({
        line: index,
        top: row.offsetTop
    }));
}

function refreshSyncMetrics() {
    refreshDataLineCache();
    refreshEditorLineCache();
    updateCachedLineHeight();
}

function refreshDataLineCache() {
    const preview = $('markdownPreview');
    if (!preview) {
        cachedDataLineElements = [];
        cachedPreviewLineMap = [];
        return;
    }
    cachedDataLineElements = Array.from(preview.querySelectorAll('[data-line]')) as HTMLElement[];
    const previewTop = preview.getBoundingClientRect().top;
    const scrollOffset = preview.scrollTop;
    cachedPreviewLineMap = normalizeLineMap(cachedDataLineElements.map(el => ({
        line: parseInt(el.getAttribute('data-line') || '0'),
        top: el.getBoundingClientRect().top - previewTop + scrollOffset
    })));
}

function getEditorLineHeight(): number {
    return cachedEditorLineHeight;
}

function updateCachedLineHeight() {
    const editor = $('markdownEditor') as HTMLTextAreaElement | null;
    if (!editor) return;
    const computed = parseFloat(getComputedStyle(editor).lineHeight);
    cachedEditorLineHeight = isNaN(computed) ? 21 : computed;
}

function syncEditorToPreview() {
    if (!currentSettings.syncScroll || isPreviewEditMode || isRenderingMarkdown) return;
    if (activeScrollSource === 'preview') return;

    activeScrollSource = 'editor';
    if (scrollTimeout) clearTimeout(scrollTimeout);

    const editor = $('markdownEditor') as HTMLTextAreaElement;
    const preview = $('markdownPreview');
    if (!editor || !preview) return;

    const editorMax = editor.scrollHeight - editor.clientHeight;
    const previewMax = preview.scrollHeight - preview.clientHeight;

    if (editorMax > 0 && previewMax > 0) {
        if (cachedEditorLineMap.length >= 2 && cachedPreviewLineMap.length >= 2) {
            const sourceLine = interpolateLineFromTop(cachedEditorLineMap, editor.scrollTop);
            preview.scrollTop = Math.max(0, Math.min(previewMax, interpolateTopFromLine(cachedPreviewLineMap, sourceLine)));
        } else {
            preview.scrollTop = (editor.scrollTop / editorMax) * previewMax;
        }
    }

    scrollTimeout = setTimeout(() => { activeScrollSource = null; }, 200);
}

function syncPreviewToEditor() {
    if (!currentSettings.syncScroll || isPreviewEditMode || isRenderingMarkdown) return;
    if (activeScrollSource === 'editor') return;

    const editor = $('markdownEditor') as HTMLTextAreaElement | null;
    if (editor && document.activeElement === editor) return;

    activeScrollSource = 'preview';
    if (scrollTimeout) clearTimeout(scrollTimeout);

    const preview = $('markdownPreview');
    if (!editor || !preview) return;

    const editorMax = editor.scrollHeight - editor.clientHeight;
    const previewMax = preview.scrollHeight - preview.clientHeight;

    if (editorMax > 0 && previewMax > 0) {
        if (cachedEditorLineMap.length >= 2 && cachedPreviewLineMap.length >= 2) {
            const sourceLine = interpolateLineFromTop(cachedPreviewLineMap, preview.scrollTop);
            editor.scrollTop = Math.max(0, Math.min(editorMax, interpolateTopFromLine(cachedEditorLineMap, sourceLine)));
        } else {
            editor.scrollTop = (preview.scrollTop / previewMax) * editorMax;
        }
    }

    scrollTimeout = setTimeout(() => { activeScrollSource = null; }, 200);
}

const throttledSyncEditorToPreview = throttleRAF(syncEditorToPreview);
const throttledSyncPreviewToEditor = throttleRAF(syncPreviewToEditor);

// ===== UI Helpers =====
function showToast(message: string) {
    let toast = $('toastNotification');
    if (!toast) {
        toast = document.createElement('div');
        toast.id = 'toastNotification';
        toast.className = 'toast-notification';
        toast.innerHTML = `
            <div class="toast-icon-wrapper">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
                    <polyline points="20 6 9 17 4 12"></polyline>
                </svg>
            </div>
            <span class="toast-text"></span>
        `;
        document.body.appendChild(toast);
    }
    if (toast) {
        const toastText = toast.querySelector('.toast-text') || $('toastText');
        if (toastText) toastText.textContent = message;
        toast.classList.add('show');
        setTimeout(() => toast!.classList.remove('show'), 2000);
    }
}

function updateStatusInfo() {
    const statusInfo = $('statusInfo');
    if (!statusInfo) return;

    const lines = currentContent.split('\n').length;
    const chars = currentContent.length;
    const words = currentContent.trim().split(/\s+/).filter(w => w).length;
    const readingTime = Math.max(1, Math.ceil(words / 200));
    statusInfo.textContent = `${lines} lines \u00B7 ${words} words \u00B7 ${chars} chars \u00B7 ~${readingTime} min read`;
    statusInfo.style.display = 'block';
}

// ===== Reading Progress Bar =====
function updateProgressBar() {
    const preview = $('markdownPreview');
    const bar = $('readingProgressBar');
    if (!preview || !bar) return;
    const scrollTop = preview.scrollTop;
    const scrollHeight = preview.scrollHeight - preview.clientHeight;
    const progress = scrollHeight > 0 ? (scrollTop / scrollHeight) * 100 : 0;
    bar.style.width = progress + '%';
}

// ===== Scroll Spy (Active TOC Tracking) =====
function updateScrollSpy() {
    const preview = $('markdownPreview');
    const tocBody = $('tocBody');
    if (!preview || !tocBody) return;

    const headings = Array.from(preview.querySelectorAll('.md-heading'));
    let current = '';
    const scrollTop = preview.scrollTop;

    for (const heading of headings) {
        const el = heading as HTMLElement;
        if (el.offsetTop - 16 <= scrollTop + 100) {
            current = heading.id;
        }
    }

    const items = tocBody.querySelectorAll('.toc-item');
    let activeLink: HTMLElement | null = null;
    items.forEach(item => {
        const a = item.querySelector('a[data-target]');
        const isActive = a ? a.getAttribute('data-target') === current : false;
        item.classList.toggle('active', isActive);
        if (a) {
            a.classList.toggle('active', isActive);
            if (isActive) activeLink = a as HTMLElement;
        }
    });

    // Auto-scroll TOC body to keep active item visible
    if (activeLink && tocBody) {
        const tocRect = tocBody.getBoundingClientRect();
        const linkRect = (activeLink as HTMLElement).getBoundingClientRect();
        const linkTop = linkRect.top - tocRect.top;
        const linkBot = linkRect.bottom - tocRect.top;
        const tocHeight = tocBody.clientHeight;

        if (linkTop < 0) {
            tocBody.scrollTop += linkTop - 16;
        } else if (linkBot > tocHeight) {
            tocBody.scrollTop += linkBot - tocHeight + 16;
        }
    }
}

const throttledScrollSpy = throttleRAF(() => {
    updateScrollSpy();
    updateProgressBar();
    updateMdScrollToTopVisibility();
    if (pendingImageBatches.length > 0 || document.querySelector('img[data-md-src]')) {
        requestLocalImageResolution(false);
    }
});

function updateMdScrollToTopVisibility() {
    const btn = $('scrollToTopBtn');
    if (!btn) return;
    if ((currentSettings as any).showScrollToTop === false) {
        if (btn.classList.contains('visible')) {
            btn.classList.remove('visible');
        }
        return;
    }
    const preview = $('markdownPreview');
    const editor = $('markdownEditor');
    const previewScroll = preview ? preview.scrollTop : 0;
    const editorScroll = editor ? editor.scrollTop : 0;
    const maxScroll = Math.max(previewScroll, editorScroll);
    const shouldBeVisible = maxScroll > 200;
    const isCurrentlyVisible = btn.classList.contains('visible');

    if (shouldBeVisible !== isCurrentlyVisible) {
        btn.classList.toggle('visible', shouldBeVisible);
    }
}

function initMdScrollToTop() {
    let btn = $('scrollToTopBtn') as HTMLButtonElement | null;
    if (!btn) {
        btn = document.createElement('button');
        btn.id = 'scrollToTopBtn';
        btn.className = 'scroll-to-top-btn';
        btn.setAttribute('aria-label', I18n.t('toolbar.scrollToTop', 'Scroll to top'));
        btn.title = I18n.t('toolbar.scrollToTop', 'Scroll to top');
        btn.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="18 15 12 9 6 15"></polyline></svg>`;
        document.body.appendChild(btn);
    }

    btn.addEventListener('click', () => {
        const preview = $('markdownPreview');
        const editor = $('markdownEditor');
        if (preview) {
            preview.scrollTo({ top: 0, behavior: 'smooth' });
        }
        if (editor) {
            editor.scrollTo({ top: 0, behavior: 'smooth' });
        }
    });

    const editor = $('markdownEditor');
    if (editor) {
        editor.addEventListener('scroll', throttledScrollSpy, { passive: true });
    }
    updateMdScrollToTopVisibility();
}

function initScrollSpy() {
    const preview = $('markdownPreview');
    if (!preview) return;

    preview.addEventListener('scroll', throttledScrollSpy, { passive: true });
}

// ===== Lightbox =====
function initLightbox() {
    const overlay = $('lightboxOverlay');
    const closeBtn = $('lightboxClose');
    if (!overlay) return;

    overlay.addEventListener('click', (e) => {
        if (e.target === overlay) closeLightbox();
    });
    if (closeBtn) {
        closeBtn.addEventListener('click', () => closeLightbox());
    }
}

function showLightbox(src: string, alt: string) {
    const overlay = $('lightboxOverlay');
    const img = $('lightboxImage') as HTMLImageElement;
    if (!overlay || !img) return;
    img.src = src;
    img.alt = alt || '';
    overlay.classList.add('active');
    document.body.classList.add('lightbox-open');
}

function closeLightbox() {
    const overlay = $('lightboxOverlay');
    if (!overlay) return;
    overlay.classList.remove('active');
    document.body.classList.remove('lightbox-open');
}

// ===== Search in Preview =====
const debouncedSearch = debounce((query: string) => {
    doSearch(query);
}, 200);

function toggleSearchOverlay() {
    const overlay = $('searchOverlay');
    if (!overlay) return;
    if (overlay.classList.contains('active')) {
        closeSearch();
    } else {
        openSearch();
    }
}

function openSearch() {
    const overlay = $('searchOverlay');
    const input = $('searchInput') as HTMLInputElement;
    if (!overlay) return;

    const focusInput = () => {
        if (!overlay.classList.contains('active') || !input) return;
        input.focus();
        input.select();
    };
    const onTransitionEnd = (event: TransitionEvent) => {
        if (event.target !== overlay || event.propertyName !== 'visibility') return;
        overlay.removeEventListener('transitionend', onTransitionEnd);
        window.clearTimeout(focusTimeout);
        focusInput();
    };

    let focusTimeout: number;
    overlay.classList.add('active');
    overlay.addEventListener('transitionend', onTransitionEnd);
    focusTimeout = window.setTimeout(() => {
        overlay.removeEventListener('transitionend', onTransitionEnd);
        focusInput();
    }, 250);
}

function closeSearch() {
    const overlay = $('searchOverlay');
    if (!overlay) return;
    overlay.classList.remove('active');
    clearSearchHighlights();
    searchMatches = [];
    searchCurrentIndex = -1;
    updateSearchCount();
}

function doSearch(query: string) {
    clearSearchHighlights();
    searchMatches = [];
    searchCurrentIndex = -1;

    if (!query || query.length < 2) {
        updateSearchCount();
        return;
    }

    const preview = $('markdownPreview');
    if (!preview) return;

    const lowerQuery = query.toLowerCase();
    const walker = document.createTreeWalker(preview, NodeFilter.SHOW_TEXT, null);
    const nodesToProcess: { node: Text; indices: number[] }[] = [];

    let textNode: Text | null;
    while ((textNode = walker.nextNode() as Text | null)) {
        const text = textNode.textContent || '';
        const lowerText = text.toLowerCase();
        const indices: number[] = [];
        let idx = 0;
        while ((idx = lowerText.indexOf(lowerQuery, idx)) !== -1) {
            indices.push(idx);
            idx += lowerQuery.length;
        }
        if (indices.length > 0) {
            nodesToProcess.push({ node: textNode, indices });
        }
    }

    for (let i = nodesToProcess.length - 1; i >= 0; i--) {
        const { node, indices } = nodesToProcess[i];
        for (let j = indices.length - 1; j >= 0; j--) {
            const startIdx = indices[j];
            const range = document.createRange();
            range.setStart(node, startIdx);
            range.setEnd(node, startIdx + query.length);
            const highlightMark = document.createElement('mark');
            highlightMark.className = 'search-highlight';
            range.surroundContents(highlightMark);
            searchMatches.unshift(highlightMark);
        }
    }

    if (searchMatches.length > 0) {
        searchCurrentIndex = 0;
        highlightCurrentMatch();
    }
    updateSearchCount();
}

function clearSearchHighlights() {
    const preview = $('markdownPreview');
    if (!preview) return;
    preview.querySelectorAll('.search-highlight').forEach(mark => {
        const parent = mark.parentNode;
        if (parent) {
            parent.replaceChild(document.createTextNode(mark.textContent || ''), mark);
            parent.normalize();
        }
    });
}

function highlightCurrentMatch() {
    searchMatches.forEach((m, i) => {
        m.classList.toggle('current', i === searchCurrentIndex);
    });
    if (searchMatches[searchCurrentIndex]) {
        searchMatches[searchCurrentIndex].scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
}

function navigateSearch(direction: 'next' | 'prev') {
    if (searchMatches.length === 0) return;
    if (direction === 'next') {
        searchCurrentIndex = (searchCurrentIndex + 1) % searchMatches.length;
    } else {
        searchCurrentIndex = (searchCurrentIndex - 1 + searchMatches.length) % searchMatches.length;
    }
    highlightCurrentMatch();
    updateSearchCount();
}

function updateSearchCount() {
    const countEl = $('searchCount');
    if (!countEl) return;
    if (searchMatches.length === 0) {
        countEl.textContent = 'No results';
    } else {
        countEl.textContent = `${searchCurrentIndex + 1} / ${searchMatches.length}`;
    }
}

function reapplySearch() {
    const overlay = $('searchOverlay');
    const input = $('searchInput') as HTMLInputElement;
    if (overlay && overlay.classList.contains('active') && input && input.value.length >= 2) {
        doSearch(input.value);
    }
}

function initSearchOverlay() {
    updateSearchOverlayTranslations();
    const input = $('searchInput') as HTMLInputElement;
    const prevBtn = $('searchPrev');
    const nextBtn = $('searchNext');
    const closeBtn = $('searchClose');

    if (input) {
        input.addEventListener('input', () => {
            debouncedSearch(input.value);
        });
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                navigateSearch(e.shiftKey ? 'prev' : 'next');
            }
            if (e.key === 'Escape') {
                e.preventDefault();
                closeSearch();
            }
        });
    }
    if (prevBtn) prevBtn.addEventListener('click', () => navigateSearch('prev'));
    if (nextBtn) nextBtn.addEventListener('click', () => navigateSearch('next'));
    if (closeBtn) closeBtn.addEventListener('click', () => closeSearch());
}

// ===== Focus Mode =====
function toggleFocusMode() {
    isFocusMode = !isFocusMode;
    document.body.classList.toggle('focus-mode', isFocusMode);
    if (toolbarManager) {
        const btn = toolbarManager.getButton('focusModeButton');
        if (btn) btn.classList.toggle('active', isFocusMode);
    }
}

function updateTextDirection(sampleText?: string) {
    const dirSetting = currentSettings.textDirection || 'auto';
    let isRtl = false;
    if (dirSetting === 'rtl') {
        isRtl = true;
    } else if (dirSetting === 'ltr') {
        isRtl = false;
    } else {
        const sample = sampleText || currentContent || (document.body ? document.body.textContent : '') || '';
        isRtl = detectIsRTL(sample);
    }

    const preview = $('markdownPreview');
    const editor = $('markdownEditor');
    const container = $('markdownContainer');

    if (preview) preview.setAttribute('dir', isRtl ? 'rtl' : 'ltr');
    if (editor) editor.setAttribute('dir', isRtl ? 'rtl' : 'ltr');
    if (container) container.classList.toggle('rtl-mode', isRtl);

    document.body.setAttribute('dir', isRtl ? 'rtl' : 'ltr');
    document.body.classList.toggle('rtl-mode', isRtl);

    if (toolbarManager) {
        const rtlBtn = toolbarManager.getButton('toggleRtlButton');
        if (rtlBtn) {
            rtlBtn.classList.toggle('rtl-active', isRtl);
            rtlBtn.classList.toggle('active', isRtl);
            const statusStr = isRtl ? 'RTL' : 'LTR';
            const modeStr = dirSetting === 'auto' ? ' (Auto-detected)' : ` (${dirSetting.toUpperCase()})`;
            toolbarManager.setButtonTooltip('toggleRtlButton', `Text Direction: ${statusStr}${modeStr}. Click to toggle.`);
        }
    }
}

// ===== Settings =====
function applySettings(settings: any, persist = false) {
    if (!settings) return;
    currentSettings = { ...currentSettings, ...settings };

    Utils.showPopupsEnabled = (currentSettings as any).showPopups !== false;

    if (typeof (currentSettings as any).textSize === 'number') {
        setTextSize((currentSettings as any).textSize, false, false);
    } else {
        applyTextSizeToDom(currentTextSize);
        updateTextSizeButtonsState();
    }

    updateTextDirection();

    const container = $('markdownContainer');
    const editor = $('markdownEditor');

    // Word wrap
    if (container) {
        container.classList.toggle('word-wrap', currentSettings.wordWrap);
    }
    if (editor) {
        editor.style.whiteSpace = currentSettings.wordWrap ? 'pre-wrap' : 'pre';
    }

    refreshSyncMetrics();

    // Sticky toolbar
    applyToolbarLayout(toolbarManager, {
        stickyToolbar: currentSettings.stickyToolbar,
        scrollTarget: '#content'
    });

    if (toolbarManager) {
        // Handle formatting toolbar specifically for MD so it scrolls with the content
        const fmtToolbar = $('formattingToolbar');
        const contentArea = $('content');
        const mainToolbar = $('toolbar');
        if (fmtToolbar && contentArea) {
            if (currentSettings.stickyToolbar) {
                if (mainToolbar && mainToolbar.parentNode) {
                    mainToolbar.parentNode.insertBefore(fmtToolbar, mainToolbar.nextSibling);
                } else {
                    document.body.insertBefore(fmtToolbar, contentArea);
                }
            } else {
                if (mainToolbar && mainToolbar.parentNode === contentArea) {
                    contentArea.insertBefore(fmtToolbar, mainToolbar.nextSibling);
                } else {
                    contentArea.insertBefore(fmtToolbar, contentArea.firstChild);
                }
            }
        }
    }

    // Preview position (left or right) - only affects split-view, not outline
    if (container && isEditMode && !isPreviewEditMode) {
        if (currentSettings.previewPosition === 'left') {
            container.classList.add('preview-left');
        } else {
            container.classList.remove('preview-left');
        }
    }

    // Update checkbox UI
    const chkWordWrap = $('chkWordWrap') as HTMLInputElement;
    const chkStickyToolbar = $('chkStickyToolbar') as HTMLInputElement;
    const chkAutoSave = $('chkAutoSave') as HTMLInputElement;
    const numAutoSaveDelay = $('numAutoSaveDelay') as HTMLInputElement;
    const chkSyncScroll = $('chkSyncScroll') as HTMLInputElement;
    const chkPreviewLeft = $('chkPreviewLeft') as HTMLInputElement;
    const chkShowOutline = $('chkShowOutline') as HTMLInputElement;
    const chkShowLineNumbers = $('chkShowLineNumbers') as HTMLInputElement;
    const chkShowDocumentLineNumbers = $('chkShowDocumentLineNumbers') as HTMLInputElement;
    const chkModeToggleShortcut = $('chkModeToggleShortcut') as HTMLInputElement | null;
    const radioModeSwitchSave = $('radioModeSwitchSave') as HTMLInputElement | null;
    const radioModeSwitchPrompt = $('radioModeSwitchPrompt') as HTMLInputElement | null;

    if (chkWordWrap) chkWordWrap.checked = currentSettings.wordWrap;
    if (chkStickyToolbar) chkStickyToolbar.checked = currentSettings.stickyToolbar;
    if (chkAutoSave) chkAutoSave.checked = currentSettings.autoSave;
    if (numAutoSaveDelay) {
        numAutoSaveDelay.value = String(currentSettings.autoSaveDelayOverride ?? 0);
    }
    if (chkSyncScroll) chkSyncScroll.checked = currentSettings.syncScroll;
    if (chkPreviewLeft) chkPreviewLeft.checked = currentSettings.previewPosition === 'left';
    if (chkShowOutline) chkShowOutline.checked = currentSettings.showOutline;
    if (chkShowLineNumbers) chkShowLineNumbers.checked = currentSettings.showLineNumbers;
    if (chkShowDocumentLineNumbers) chkShowDocumentLineNumbers.checked = !!currentSettings.showDocumentLineNumbers;
    if (chkModeToggleShortcut) chkModeToggleShortcut.checked = currentSettings.enableModeToggleShortcut;
    if (radioModeSwitchSave) radioModeSwitchSave.checked = currentSettings.modeSwitchBehavior === 'save';
    if (radioModeSwitchPrompt) radioModeSwitchPrompt.checked = currentSettings.modeSwitchBehavior === 'prompt';
    const chkShowScrollToTop = $('chkShowScrollToTop') as HTMLInputElement | null;
    if (chkShowScrollToTop) chkShowScrollToTop.checked = (currentSettings as any).showScrollToTop !== false;
    updateMdScrollToTopVisibility();

    // Line numbers
    document.body.classList.toggle('show-line-numbers', !!currentSettings.showLineNumbers);
    document.body.classList.toggle('show-doc-line-numbers', !!currentSettings.showDocumentLineNumbers);
    updateEditorLineNumbers();

    const tocPanel = $('tocPanel');
    if (container) container.classList.toggle('toc-open', !!currentSettings.showOutline);
    if (tocPanel) tocPanel.classList.toggle('hidden', !currentSettings.showOutline);

    if (toolbarManager) {
        reorderMdToolbarButtons();
        const btn = toolbarManager.getButton('toggleTocButton');
        if (btn) btn.classList.toggle('active', !!currentSettings.showOutline);
    }

    if (toolbarManager) {
        toolbarManager.setButtonVisibility('disableMdEditorButton', !!currentSettings.isMdEnabled);
        toolbarManager.setButtonVisibility('enableMdEditorButton', !currentSettings.isMdEnabled);
    }

    if (persist) {
        vscode.postMessage({ command: 'updateSettings', settings: currentSettings });
    }
}

function updateTextSizeButtonsState() {
    if (!toolbarManager) return;
    const decBtn = toolbarManager.getButton('decreaseTextSizeButton');
    const incBtn = toolbarManager.getButton('increaseTextSizeButton');
    const resetBtn = toolbarManager.getButton('resetTextSizeButton');

    if (decBtn) {
        decBtn.disabled = currentTextSize <= MIN_TEXT_SIZE;
        decBtn.style.opacity = currentTextSize <= MIN_TEXT_SIZE ? '0.4' : '1';
        decBtn.style.cursor = currentTextSize <= MIN_TEXT_SIZE ? 'not-allowed' : 'pointer';
    }
    if (incBtn) {
        incBtn.disabled = currentTextSize >= MAX_TEXT_SIZE;
        incBtn.style.opacity = currentTextSize >= MAX_TEXT_SIZE ? '0.4' : '1';
        incBtn.style.cursor = currentTextSize >= MAX_TEXT_SIZE ? 'not-allowed' : 'pointer';
    }
    if (resetBtn) {
        toolbarManager.setButtonLabel('resetTextSizeButton', I18n.t('toolbar.reset', 'Reset'));
        toolbarManager.setButtonTooltip('resetTextSizeButton', `${I18n.t('toolbar.resetTextSize', 'Reset Text Size (Ctrl+0)')} (${currentTextSize}%)`);
        resetBtn.disabled = currentTextSize === 100;
        resetBtn.style.opacity = currentTextSize === 100 ? '0.6' : '1';
        resetBtn.style.cursor = currentTextSize === 100 ? 'default' : 'pointer';
    }

    const fmtVal = document.querySelector('.fmt-text-size-val');
    if (fmtVal) {
        fmtVal.textContent = `${currentTextSize}%`;
    }
}

function setTextSize(size: number, persist: boolean = true, notify: boolean = true) {
    const clamped = Math.max(MIN_TEXT_SIZE, Math.min(MAX_TEXT_SIZE, Math.round(size / 5) * 5));
    currentTextSize = clamped;
    currentSettings.textSize = clamped;

    applyTextSizeToDom(clamped);
    updateTextSizeButtonsState();

    cachedEditorLineMap = [];
    cachedPreviewLineMap = [];

    try {
        localStorage.setItem('xlsx_viewer_md_text_size', String(clamped));
    } catch {}

    if (persist) {
        vscode.postMessage({ command: 'updateSettings', settings: currentSettings });
    }

    if (notify) {
        showToast(I18n.t('toast.textSize', 'Text Size: {0}%').replace('{0}', String(clamped)));
    }
}

function increaseTextSize() {
    if (currentTextSize >= MAX_TEXT_SIZE) return;
    setTextSize(currentTextSize + TEXT_SIZE_STEP, true, true);
}

function decreaseTextSize() {
    if (currentTextSize <= MIN_TEXT_SIZE) return;
    setTextSize(currentTextSize - TEXT_SIZE_STEP, true, true);
}

function resetTextSize() {
    if (currentTextSize === 100) return;
    setTextSize(100, true, true);
}

function adjustHeadingLevel(editor: HTMLTextAreaElement, delta: number) {
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    const value = editor.value;

    const lineStart = value.lastIndexOf('\n', start - 1) + 1;
    let lineEnd = value.indexOf('\n', end);
    if (lineEnd === -1) lineEnd = value.length;

    const lineText = value.substring(lineStart, lineEnd);
    const match = lineText.match(/^(#{1,6})\s*(.*)$/);
    let newText = lineText;

    if (match) {
        const currentLevel = match[1].length;
        const targetLevel = currentLevel - delta;
        if (targetLevel <= 0) {
            newText = match[2];
        } else if (targetLevel <= 6) {
            newText = '#'.repeat(targetLevel) + ' ' + match[2];
        }
    } else {
        if (delta > 0) {
            newText = '# ' + lineText;
        } else {
            newText = '### ' + lineText;
        }
    }

    editor.focus();
    editor.setRangeText(newText, lineStart, lineEnd, 'end');
    editor.dispatchEvent(new Event('input', { bubbles: true }));
}

function adjustPreviewHeadingLevel(delta: number) {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    let node = range.commonAncestorContainer as HTMLElement | null;
    if (node && node.nodeType === Node.TEXT_NODE) node = node.parentElement;
    const headingBlock = node ? (node.closest('h1, h2, h3, h4, h5, h6, p') as HTMLElement | null) : null;
    if (!headingBlock) {
        if (delta > 0) document.execCommand('formatBlock', false, 'H1');
        return;
    }

    const tag = headingBlock.tagName.toUpperCase();
    if (tag.startsWith('H')) {
        const currentLevel = parseInt(tag.substring(1), 10);
        const targetLevel = currentLevel - delta;
        if (targetLevel <= 0) {
            document.execCommand('formatBlock', false, 'P');
        } else if (targetLevel <= 6) {
            document.execCommand('formatBlock', false, 'H' + targetLevel);
        }
    } else if (tag === 'P') {
        if (delta > 0) {
            document.execCommand('formatBlock', false, 'H1');
        } else {
            document.execCommand('formatBlock', false, 'H3');
        }
    }
}

function createMdSettingsDefinitions(): SettingDefinition[] {
    return [
        {
            id: 'chkWordWrap',
            section: I18n.t('settings.sectionEditing', 'Editing'),
            label: I18n.t('settings.wordWrap', 'Word Wrap'),
            tooltip: I18n.t('settings.wordWrapTip', 'Wrap long lines in the Markdown preview/editor instead of horizontal scrolling.'),
            defaultValue: currentSettings.wordWrap,
            onChange: (val: boolean) => {
                currentSettings.wordWrap = val;
                applySettings(currentSettings, true);
            }
        },
        {
            id: 'chkStickyToolbar',
            section: I18n.t('settings.sectionAppearance', 'Appearance'),
            label: I18n.t('settings.stickyToolbar', 'Sticky Toolbar'),
            tooltip: I18n.t('settings.stickyToolbarTip', 'Keep the Markdown toolbar pinned at the top while you scroll.'),
            defaultValue: currentSettings.stickyToolbar,
            onChange: (val: boolean) => {
                currentSettings.stickyToolbar = val;
                applySettings(currentSettings, true);
            }
        },
        {
            id: 'chkAutoSave',
            section: I18n.t('settings.sectionEditing', 'Editing'),
            label: I18n.t('settings.autoSave', 'Auto Save'),
            tooltip: I18n.t('settings.autoSaveMdTip', 'Save Markdown edits after typing stops. Off by default.'),
            defaultValue: currentSettings.autoSave,
            onChange: (val: boolean) => {
                currentSettings.autoSave = val;
                applySettings(currentSettings, true);
            }
        },
        {
            id: 'chkModeToggleShortcut',
            section: I18n.t('settings.sectionEditing', 'Editing'),
            label: I18n.t('settings.modeToggleShortcut', 'Markdown Mode Shortcuts'),
            tooltip: I18n.t('settings.modeToggleShortcutTip', 'Enable Ctrl+Shift+E for split edit and Ctrl+Shift+P for preview edit (Cmd on macOS).'),
            defaultValue: currentSettings.enableModeToggleShortcut,
            onChange: (val: boolean) => {
                currentSettings.enableModeToggleShortcut = val;
                applySettings(currentSettings, true);
            }
        },
        {
            id: 'radioModeSwitchSave',
            section: I18n.t('settings.sectionEditing', 'Editing'),
            label: I18n.t('settings.modeSwitchSave', 'Save changes automatically'),
            tooltip: I18n.t('settings.modeSwitchSaveTip', 'Save unsaved Markdown changes before switching modes.'),
            inputType: 'radio',
            groupName: 'mdModeSwitchBehavior',
            value: 'save',
            defaultValue: currentSettings.modeSwitchBehavior === 'save',
            onChange: (value: string) => {
                currentSettings.modeSwitchBehavior = value === 'prompt' ? 'prompt' : 'save';
                applySettings(currentSettings, true);
            }
        },
        {
            id: 'radioModeSwitchPrompt',
            section: I18n.t('settings.sectionEditing', 'Editing'),
            label: I18n.t('settings.modeSwitchPrompt', 'Ask to save or discard'),
            tooltip: I18n.t('settings.modeSwitchPromptTip', 'Prompt to save, discard, or cancel when switching modes with unsaved changes.'),
            inputType: 'radio',
            groupName: 'mdModeSwitchBehavior',
            value: 'prompt',
            defaultValue: currentSettings.modeSwitchBehavior === 'prompt',
            onChange: (value: string) => {
                currentSettings.modeSwitchBehavior = value === 'prompt' ? 'prompt' : 'save';
                applySettings(currentSettings, true);
            }
        },
        {
            id: 'numAutoSaveDelay',
            section: I18n.t('settings.sectionEditing', 'Editing'),
            label: I18n.t('settings.autoSaveDelay', 'Save delay (ms)'),
            tooltip: I18n.t('settings.autoSaveDelayTip', 'Use 0 to follow this editor’s Auto Save delay. Enter a number to use a custom delay for Markdown.'),
            inputType: 'number',
            min: 0,
            max: 30000,
            step: 100,
            onChange: (val: number) => {
                const override = Math.max(0, Math.min(30000, Math.round(Number.isFinite(val) ? val : 0)));
                currentSettings.autoSaveDelayOverride = override;
                currentSettings.autoSaveDelay = override > 0 ? override : (currentSettings.editorAutoSaveDelay || 1000);
                applySettings(currentSettings, true);
            },
            defaultValue: currentSettings.autoSaveDelayOverride ?? 0
        },
        {
            id: 'chkSyncScroll',
            section: I18n.t('settings.sectionPreview', 'Preview'),
            label: I18n.t('settings.syncScroll', 'Sync Scrolling'),
            tooltip: I18n.t('settings.syncScrollTip', 'Synchronize editor and preview scroll positions in split mode.'),
            defaultValue: currentSettings.syncScroll,
            onChange: (val: boolean) => {
                currentSettings.syncScroll = val;
                applySettings(currentSettings, true);
            }
        },
        {
            id: 'chkPreviewLeft',
            section: I18n.t('settings.sectionPreview', 'Preview'),
            label: I18n.t('settings.previewLeft', 'Preview on Left'),
            tooltip: I18n.t('settings.previewLeftTip', 'Show preview on the left side instead of the right in split mode.'),
            defaultValue: currentSettings.previewPosition === 'left',
            onChange: (val: boolean) => {
                currentSettings.previewPosition = val ? 'left' : 'right';
                applySettings(currentSettings, true);
            }
        },
        {
            id: 'chkShowOutline',
            section: I18n.t('settings.sectionPreview', 'Preview'),
            label: I18n.t('settings.showOutline', 'Show Outline'),
            tooltip: I18n.t('settings.showOutlineTip', 'Display the document outline panel for heading navigation.'),
            defaultValue: currentSettings.showOutline,
            onChange: (val: boolean) => {
                currentSettings.showOutline = val;
                applySettings(currentSettings, true);
            }
        },
        {
            id: 'chkShowLineNumbers',
            section: I18n.t('settings.sectionPreview', 'Preview'),
            label: I18n.t('settings.lineNumbers', 'Line Numbers'),
            tooltip: I18n.t('settings.lineNumbersTip', 'Show line numbers in fenced code block previews.'),
            defaultValue: currentSettings.showLineNumbers,
            onChange: (val: boolean) => {
                currentSettings.showLineNumbers = val;
                applySettings(currentSettings, true);
            }
        },
        {
            id: 'chkShowDocumentLineNumbers',
            section: I18n.t('settings.sectionPreview', 'Preview'),
            label: I18n.t('settings.documentLineNumbers', 'Document Line Numbers'),
            tooltip: I18n.t('settings.documentLineNumbersTip', 'Show line numbers in the left gutter for Markdown documents.'),
            defaultValue: currentSettings.showDocumentLineNumbers,
            onChange: (val: boolean) => {
                currentSettings.showDocumentLineNumbers = val;
                applySettings(currentSettings, true);
            }
        },
        {
            id: 'chkMoveMdButtonsToEnd',
            section: I18n.t('settings.sectionAppearance', 'Appearance'),
            label: I18n.t('settings.moveMdButtonsToEnd', 'Move Enable/Disable MD Buttons Near Help'),
            tooltip: I18n.t('settings.moveMdButtonsToEndTip', 'Place the Enable/Disable MD buttons just before Help & Feedback instead of at the start of the toolbar.'),
            defaultValue: currentSettings.moveMdButtonsToEnd,
            onChange: (val: boolean) => {
                currentSettings.moveMdButtonsToEnd = val;
                applySettings(currentSettings, true);
            }
        },
        {
            id: 'chkRTLTextDirection',
            section: I18n.t('settings.sectionAppearance', 'Appearance'),
            label: I18n.t('settings.rtlTextDirection', 'RTL Text Direction'),
            tooltip: I18n.t('settings.rtlTextDirectionTip', 'Force Right-to-Left (RTL) text direction for Markdown preview and editor.'),
            defaultValue: currentSettings.textDirection === 'rtl',
            onChange: (val: boolean) => {
                currentSettings.textDirection = val ? 'rtl' : 'ltr';
                applySettings(currentSettings, true);
            }
        },
        {
            id: 'chkShowPopups',
            section: I18n.t('settings.sectionGeneral', 'General'),
            label: I18n.t('settings.showPopups', 'Show Notification Popups'),
            tooltip: I18n.t('settings.showPopupsTip', 'Show popup notifications (such as save toasts) during editor usage. Uncheck to disable.'),
            defaultValue: (currentSettings as any).showPopups !== false,
            onChange: (val: boolean) => {
                (currentSettings as any).showPopups = val;
                applySettings(currentSettings, true);
            }
        },
        {
            id: 'chkShowScrollToTop',
            section: I18n.t('settings.sectionGeneral', 'General'),
            label: I18n.t('settings.showScrollToTop', 'Scroll to Top Button'),
            tooltip: I18n.t('settings.showScrollToTopTip', 'Show a button to scroll to the top when scrolling down.'),
            defaultValue: (currentSettings as any).showScrollToTop !== false,
            onChange: (val: boolean) => {
                (currentSettings as any).showScrollToTop = val;
                applySettings(currentSettings, true);
            }
        },
        {
            id: 'radioLangAuto',
            section: I18n.t('settings.sectionGeneral', 'General'),
            label: I18n.t('settings.langAuto', 'Auto (Detect)'),
            tooltip: I18n.t('settings.languageTip', 'Auto-detect language'),
            inputType: 'radio' as const,
            groupName: 'uiLanguageMode',
            value: 'auto',
            onChange: () => {
                I18n.setLanguage('auto', true);
            },
            defaultValue: I18n.getLanguageSetting() === 'auto'
        },
        {
            id: 'radioLangEn',
            section: I18n.t('settings.sectionGeneral', 'General'),
            label: I18n.t('settings.langEn', 'English'),
            tooltip: 'English',
            inputType: 'radio' as const,
            groupName: 'uiLanguageMode',
            value: 'en',
            onChange: () => {
                I18n.setLanguage('en', true);
            },
            defaultValue: I18n.getLanguageSetting() === 'en'
        },
        {
            id: 'radioLangZh',
            section: I18n.t('settings.sectionGeneral', 'General'),
            label: I18n.t('settings.langZh', '中文 (Simplified Chinese)'),
            tooltip: '简体中文',
            inputType: 'radio' as const,
            groupName: 'uiLanguageMode',
            value: 'zh',
            onChange: () => {
                I18n.setLanguage('zh', true);
            },
            defaultValue: I18n.getLanguageSetting() === 'zh'
        }
    ];
}

function syncMdLanguageRadios() {
    const setting = I18n.getLanguageSetting();
    const autoRadio = document.getElementById('radioLangAuto') as HTMLInputElement | null;
    const enRadio = document.getElementById('radioLangEn') as HTMLInputElement | null;
    const zhRadio = document.getElementById('radioLangZh') as HTMLInputElement | null;
    if (autoRadio) autoRadio.checked = setting === 'auto';
    if (enRadio) enRadio.checked = setting === 'en';
    if (zhRadio) zhRadio.checked = setting === 'zh';
}

function updateFormattingToolbarTranslations() {
    const fmtToolbar = $('formattingToolbar');
    if (!fmtToolbar) return;
    const buttons = fmtToolbar.querySelectorAll('.fmt-btn');
    buttons.forEach(btn => {
        const format = btn.getAttribute('data-format');
        if (!format) return;
        const key = 'fmt.' + format;
        const translation = I18n.t(key);
        if (translation && translation !== key) {
            btn.setAttribute('title', translation);
        }
    });
}

function updateSearchOverlayTranslations() {
    const input = $('searchInput') as HTMLInputElement | null;
    const prevBtn = $('searchPrev');
    const nextBtn = $('searchNext');
    const closeBtn = $('searchClose');
    if (input) {
        input.placeholder = I18n.t('find.mdPlaceholder', 'Search in preview...');
    }
    if (prevBtn) {
        prevBtn.setAttribute('title', I18n.t('find.prevMatch', 'Previous match (Shift+Enter)'));
    }
    if (nextBtn) {
        nextBtn.setAttribute('title', I18n.t('find.nextMatch', 'Next match (Enter)'));
    }
    if (closeBtn) {
        closeBtn.setAttribute('title', I18n.t('find.mdClose', 'Close (Esc)'));
    }
}

function updateTocTranslations() {
    const emptyToc = document.querySelector('#tocPanel .toc-empty');
    if (emptyToc) {
        emptyToc.textContent = I18n.t('toc.empty', 'No headings found');
    }
}

function updateAllMdTranslations() {
    if (toolbarManager) {
        toolbarManager.setButtonLabel('enableMdEditorButton', I18n.t('toolbar.enableMd', 'Enable MD'));
        toolbarManager.setButtonTooltip('enableMdEditorButton', I18n.t('toolbar.enableMdTooltip', 'Enable Markdown Viewer for all Markdown files (Make Default)'));
        toolbarManager.setButtonTooltip('refreshButton', I18n.t('toolbar.refresh', 'Reload file from disk'));
        toolbarManager.setButtonLabel('disableMdEditorButton', I18n.t('toolbar.disableMd', 'Disable MD'));
        toolbarManager.setButtonTooltip('disableMdEditorButton', I18n.t('toolbar.disableMdTooltip', 'Disable Markdown Viewer for all Markdown files'));
        toolbarManager.setButtonLabel('toggleViewButton', I18n.t('toolbar.editFile', 'Edit File'));
        toolbarManager.setButtonTooltip('toggleViewButton', I18n.t('toolbar.editFileMdTooltip', 'Edit File in Vscode Default Editor'));
        toolbarManager.setButtonLabel('toggleEditModeButton', I18n.t('toolbar.splitEdit', 'Split Edit'));
        toolbarManager.setButtonTooltip('toggleEditModeButton', I18n.t('toolbar.splitEditTooltip', 'Edit Markdown side-by-side'));
        toolbarManager.setButtonLabel('previewEditButton', I18n.t('toolbar.previewEdit', 'Preview Edit'));
        toolbarManager.setButtonTooltip('previewEditButton', I18n.t('toolbar.previewEditTooltip', 'Edit directly in preview (WYSIWYG)'));
        toolbarManager.setButtonTooltip('saveEditsButton', I18n.t('toolbar.saveMdTooltip', 'Save Changes (Ctrl+S)'));
        toolbarManager.setButtonLabel('cancelEditsButton', I18n.t('toolbar.cancel', 'Cancel'));
        toolbarManager.setButtonTooltip('cancelEditsButton', I18n.t('toolbar.cancelMdTooltip', 'Cancel Changes (Esc)'));
        toolbarManager.setButtonTooltip('toggleTocButton', I18n.t('toolbar.outline', 'Toggle Outline'));
        toolbarManager.setButtonLabel('toggleRtlButton', I18n.t('toolbar.rtl', 'RTL'));
        toolbarManager.setButtonTooltip('increaseTextSizeButton', I18n.t('toolbar.increaseTextSize', 'Increase Text Size (Ctrl++)'));
        toolbarManager.setButtonTooltip('decreaseTextSizeButton', I18n.t('toolbar.decreaseTextSize', 'Decrease Text Size (Ctrl+-)'));
        toolbarManager.setButtonTooltip('resetTextSizeButton', `${I18n.t('toolbar.resetTextSize', 'Reset Text Size (Ctrl+0)')} (${currentTextSize}%)`);
        toolbarManager.setButtonLabel('resetTextSizeButton', I18n.t('toolbar.reset', 'Reset'));
        toolbarManager.setButtonTooltip('searchButton', I18n.t('toolbar.searchMd', 'Search in Preview (Ctrl/Cmd+F)'));
        toolbarManager.setButtonTooltip('openSettingsButton', I18n.t('toolbar.settingsMd', 'Settings'));
        toolbarManager.setButtonTooltip('toggleBackgroundButton', I18n.t('toolbar.theme', 'Toggle Theme'));
        toolbarManager.setButtonLabel('toggleLanguageButton', I18n.getLanguageButtonLabel());
        toolbarManager.setButtonTooltip('toggleLanguageButton', I18n.t('toolbar.languageTooltip', 'Switch Language (English / 中文)'));
        toolbarManager.setButtonTooltip('focusModeButton', I18n.t('toolbar.focus', 'Focus Mode'));
        toolbarManager.setButtonTooltip('copyHtmlButton', I18n.t('toolbar.copyHtml', 'Copy as HTML'));
        toolbarManager.setButtonTooltip('exportPdfButton', I18n.t('toolbar.exportPdf', 'Export to PDF'));
        toolbarManager.setButtonTooltip('versionHistoryButton', I18n.t('toolbar.versionHistory', 'Version history'));
        toolbarManager.setButtonTooltip('projectsButton', I18n.t('toolbar.projects', 'Other Projects'));
        toolbarManager.setButtonTooltip('helpButton', I18n.t('toolbar.help', 'Help & Feedback'));
    }

    if (mdSettingsManager) {
        mdSettingsManager.updateTranslations(createMdSettingsDefinitions());
    }
    syncMdLanguageRadios();
    updateTextSizeButtonsState();

    ProjectsModal.updateTranslations();
    FeedbackModal.updateTranslations();
    updateFormattingToolbarTranslations();
    updateSearchOverlayTranslations();
    updateTocTranslations();

    const scrollBtn = $('scrollToTopBtn');
    if (scrollBtn) {
        const title = I18n.t('toolbar.scrollToTop', 'Scroll to top');
        scrollBtn.title = title;
        scrollBtn.setAttribute('aria-label', title);
    }
}

function initializeSettings() {
    const settingsDefs = createMdSettingsDefinitions();

    // Render panel
    SettingsManager.renderPanel(document.body, 'settingsPanel', 'settingsCancelButton', settingsDefs);

    // Initialize manager
    mdSettingsManager = new SettingsManager('openSettingsButton', 'settingsPanel', 'settingsCancelButton', settingsDefs);
}

function reorderMdToolbarButtons() {
    if (!toolbarManager) return;

    const toolbar = document.getElementById('toolbar');
    const enableBtn = toolbarManager.getButton('enableMdEditorButton');
    const disableBtn = toolbarManager.getButton('disableMdEditorButton');
    const toggleViewBtn = toolbarManager.getButton('toggleViewButton');
    const helpBtn = toolbarManager.getButton('helpButton');

    if (!toolbar || !enableBtn || !disableBtn || !toggleViewBtn || !helpBtn) {
        return;
    }

    const enableWrap = enableBtn.closest('.tooltip') as HTMLElement | null;
    const disableWrap = disableBtn.closest('.tooltip') as HTMLElement | null;
    const toggleViewWrap = toggleViewBtn.closest('.tooltip') as HTMLElement | null;
    const helpWrap = helpBtn.closest('.tooltip') as HTMLElement | null;

    if (!enableWrap || !disableWrap || !toggleViewWrap || !helpWrap) {
        return;
    }

    if (currentSettings.moveMdButtonsToEnd) {
        toolbar.insertBefore(enableWrap, helpWrap);
        toolbar.insertBefore(disableWrap, helpWrap);
    } else {
        toolbar.insertBefore(enableWrap, toggleViewWrap);
        toolbar.insertBefore(disableWrap, toggleViewWrap);
    }
}

// ===== Header Height =====
function updateHeaderHeight() {
    if (toolbarManager) {
        toolbarManager.updateHeaderHeight();
    }
}

// ===== Message Handler =====
window.addEventListener('message', (event) => {
    const m = event.data;

    switch (m.command) {
        case 'toggleEditMode':
            requestModeSwitch(m.mode === 'previewEdit' ? 'previewEdit' : 'splitEdit');
            break;

        case 'initMarkdown':
            const wasPreviewEditMode = isPreviewEditMode;
            const previewEditScrollState = wasPreviewEditMode
                ? (pendingPreviewEditScrollRestore || capturePreviewEditScroll())
                : null;
            const loading = $('loadingIndicator');
            if (loading) loading.style.display = 'none';

            currentContent = m.content || '';
            originalContent = currentContent;
            lastSaveContent = currentContent;
            documentUri = m.documentUri || '';
            documentDirUri = m.documentDirUri || '';
            workspaceFolderUri = m.workspaceFolderUri || null;
            resetImageResolutionState();
            renderMarkdown(currentContent);
            if (wasPreviewEditMode) {
                const preview = $('markdownPreview');
                if (preview) {
                    preview.contentEditable = 'true';
                    enhancePreviewTablesForEditing();
                    initializePreviewHistory();
                }
                restorePreviewEditScroll(previewEditScrollState);
            }
            updateTextDirection(currentContent);
            updateStatusInfo();
            break;

        case 'initSettings':
        case 'settingsUpdated':
            if (m.settings) {
                I18n.init(m.settings.language, m.settings.vscodeLanguage);
            }
            applySettings(m.settings, false);
            break;

        case 'saveResult':
            isSaving = false;
            setButtonsEnabled(true);
            if (m.ok) {
                if (m.silent) {
                    Utils.showToast(I18n.t('toast.autosaved', 'Autosaved'), true, 1000);
                } else {
                    showToast(I18n.t('toast.saved', 'Saved'));
                }
                originalContent = lastSaveContent;
                if (currentContent !== originalContent) scheduleMarkdownAutoSave();
                if (pendingModeSwitch) {
                    const targetMode = pendingModeSwitch;
                    pendingModeSwitch = null;
                    shouldExitEditMode = false;
                    switchMarkdownMode(targetMode);
                } else if (shouldExitEditMode) {
                    if (isPreviewEditMode) {
                        setPreviewEditMode(false);
                    } else {
                        setEditMode(false);
                    }
                } else {
                    const editorEl = $('markdownEditor') as HTMLTextAreaElement | null;
                    if (isPreviewEditMode) {
                        restorePreviewEditScroll();
                    } else if (editorEl && (lastEditorScrollTop > 0 || lastEditorScrollLeft > 0 || lastEditorSelStart > 0)) {
                        editorEl.scrollTop = lastEditorScrollTop;
                        editorEl.scrollLeft = lastEditorScrollLeft;
                        try { editorEl.setSelectionRange(lastEditorSelStart, lastEditorSelEnd); } catch {}
                    }
                }
                shouldExitEditMode = false;
            } else {
                showToast(I18n.t('toast.errorSaving', 'Error saving'));
                pendingModeSwitch = null;
                shouldExitEditMode = false;
            }
            break;

        case 'versionHistoryError':
            showToast(m.message || I18n.t('toast.versionHistoryFailed', 'Version history failed'));
            break;

        case 'versionPreviewMd':
            setVersionPreviewMode(true, m.timestamp ? `Previewing ${new Date(m.timestamp).toLocaleString()} (read-only)` : 'Previewing selected version (read-only)');
            showToast(I18n.t('toast.previewingVersion', 'Previewing version'));
            break;

        case 'versionPreviewCancelledMd':
            setVersionPreviewMode(false);
            showToast(I18n.t('toast.previewCanceled', 'Preview canceled'));
            break;

        case 'versionRestoredMd':
            setVersionPreviewMode(false);
            showToast(I18n.t('toast.versionRestored', 'Version restored'));
            break;

        case 'resolvedImageUris':
            applyResolvedImageUris(m.resolved || {}, m.requestedSources);
            break;
    }
});

// ===== Button Handlers =====
function wireButtons() {
    toolbarManager = new ToolbarManager('toolbar');

    toolbarManager.setButtons(buildToolbarButtons());
    reorderMdToolbarButtons();

    I18n.onLanguageChange(() => {
        updateAllMdTranslations();
    });

    // Inject tooltip if variables are present
    InfoTooltip.inject('toolbar', (window as any).viewImgUri, (window as any).logoSvgUri, 'GitHub Flavored Markdown');

    // Theme manager
    new ThemeManager('toggleBackgroundButton', {
        onBeforeCycle: () => true
    }, vscode);
}

function buildToolbarButtons() {
    const buttons = [
        {
            id: 'enableMdEditorButton',
            icon: Icons.Zap,
            label: I18n.t('toolbar.enableMd', 'Enable MD'),
            tooltip: I18n.t('toolbar.enableMdTooltip', 'Enable Markdown Viewer for all Markdown files (Make Default)'),
            cls: 'edit-mode-hide',
            hidden: true,
            onClick: () => {
                vscode.postMessage({ command: 'enableMdEditor' });
            }
        },
        {
            id: 'refreshButton',
            icon: Icons.Refresh,
            tooltip: I18n.t('toolbar.refresh', 'Reload file from disk'),
            cls: 'icon-only edit-mode-hide',
            onClick: () => {
                vscode.postMessage({ command: 'requestFreshData' });
            }
        },
        {
            id: 'disableMdEditorButton',
            icon: Icons.ZapOff,
            label: I18n.t('toolbar.disableMd', 'Disable MD'),
            tooltip: I18n.t('toolbar.disableMdTooltip', 'Disable Markdown Viewer for all Markdown files'),
            cls: 'edit-mode-hide',
            onClick: () => {
                vscode.postMessage({ command: 'disableMdEditor' });
            }
        },
        {
            id: 'toggleViewButton',
            icon: Icons.EditFile,
            label: I18n.t('toolbar.editFile', 'Edit File'),
            tooltip: I18n.t('toolbar.editFileMdTooltip', 'Edit File in Vscode Default Editor'),
            onClick: () => {
                isPreviewView = !isPreviewView;
                vscode.postMessage({ command: 'toggleView', isPreviewView });
            }
        },
        {
            id: 'toggleEditModeButton',
            icon: Icons.SplitEdit,
            label: I18n.t('toolbar.splitEdit', 'Split Edit'),
            tooltip: I18n.t('toolbar.splitEditTooltip', 'Edit Markdown side-by-side'),
            onClick: () => setEditMode(true)
        },
        {
            id: 'previewEditButton',
            icon: Icons.ReviewOnly,
            label: I18n.t('toolbar.previewEdit', 'Preview Edit'),
            tooltip: I18n.t('toolbar.previewEditTooltip', 'Edit directly in preview (WYSIWYG)'),
            onClick: () => setPreviewEditMode(true)
        },
        {
            id: 'saveEditsButton',
            icon: Icons.Save,
            tooltip: I18n.t('toolbar.saveMdTooltip', 'Save Changes (Ctrl+S)'),
            cls: 'icon-only',
            hidden: true,
            onClick: () => performSave(true)
        },
        {
            id: 'cancelEditsButton',
            icon: Icons.Cancel,
            label: I18n.t('toolbar.cancel', 'Cancel'),
            tooltip: I18n.t('toolbar.cancelMdTooltip', 'Cancel Changes (Esc)'),
            hidden: true,
            onClick: () => cancelEdit()
        },
        {
            id: 'toggleTocButton',
            icon: Icons.Outline,
            tooltip: I18n.t('toolbar.outline', 'Toggle Outline'),
            cls: 'icon-only',
            onClick: () => {
                currentSettings.showOutline = !currentSettings.showOutline;
                applySettings(currentSettings, true);
            }
        },
        {
            id: 'increaseTextSizeButton',
            icon: Icons.Plus,
            tooltip: I18n.t('toolbar.increaseTextSize', 'Increase Text Size (Ctrl++)'),
            cls: 'icon-only',
            onClick: () => increaseTextSize()
        },
        {
            id: 'decreaseTextSizeButton',
            icon: Icons.Minus,
            tooltip: I18n.t('toolbar.decreaseTextSize', 'Decrease Text Size (Ctrl+-)'),
            cls: 'icon-only',
            onClick: () => decreaseTextSize()
        },
        {
            id: 'resetTextSizeButton',
            icon: '',
            label: I18n.t('toolbar.reset', 'Reset'),
            tooltip: I18n.t('toolbar.resetTextSize', 'Reset Text Size (Ctrl+0)'),
            onClick: () => resetTextSize()
        },
        {
            id: 'toggleRtlButton',
            icon: Icons.TextDirection,
            label: I18n.t('toolbar.rtl', 'RTL'),
            tooltip: I18n.t('toolbar.rtlTooltip', 'Toggle Right-to-Left (RTL) / LTR text direction'),
            onClick: () => {
                let nextDir: 'auto' | 'ltr' | 'rtl' = 'rtl';
                const current = currentSettings.textDirection || 'auto';
                const isCurrentlyRtl = document.body.getAttribute('dir') === 'rtl';
                if (current === 'auto') {
                    nextDir = isCurrentlyRtl ? 'ltr' : 'rtl';
                } else if (current === 'rtl') {
                    nextDir = 'ltr';
                } else {
                    nextDir = 'rtl';
                }
                applySettings({ textDirection: nextDir }, true);
            }
        },
        {
            id: 'searchButton',
            icon: Icons.Search,
            tooltip: I18n.t('toolbar.searchMd', 'Search in Preview (Ctrl/Cmd+F)'),
            cls: 'icon-only',
            onClick: () => toggleSearchOverlay()
        },
        {
            id: 'openSettingsButton',
            icon: Icons.Settings,
            tooltip: I18n.t('toolbar.settingsMd', 'Settings'),
            cls: 'icon-only',
            onClick: () => { /* Handled by wireSettingsUI */ }
        },
        {
            id: 'toggleBackgroundButton',
            icon: Icons.ThemeLight + Icons.ThemeDark + Icons.ThemeVSCode,
            tooltip: I18n.t('toolbar.theme', 'Toggle Theme'),
            cls: 'edit-mode-hide',
            onClick: () => { /* Handled by ThemeManager */ }
        },
        {
            id: 'toggleLanguageButton',
            icon: Icons.Globe,
            label: I18n.getLanguageButtonLabel(),
            tooltip: I18n.t('toolbar.languageTooltip', 'Switch Language (English / 中文)'),
            cls: 'language-switcher-btn edit-mode-hide',
            onClick: () => {
                I18n.toggleLanguage();
            }
        },
        {
            id: 'focusModeButton',
            icon: Icons.Focus,
            tooltip: I18n.t('toolbar.focus', 'Focus Mode'),
            cls: 'icon-only',
            onClick: () => toggleFocusMode()
        },
        {
            id: 'copyHtmlButton',
            icon: Icons.CopyHtml,
            tooltip: I18n.t('toolbar.copyHtml', 'Copy as HTML'),
            cls: 'icon-only edit-mode-hide',
            onClick: () => {
                const preview = $('markdownPreview');
                if (preview && navigator.clipboard) {
                    navigator.clipboard.writeText(preview.innerHTML)
                        .then(() => showToast(I18n.t('toast.htmlCopied', 'HTML copied')))
                        .catch(() => showToast(I18n.t('toast.copyFailed', 'Copy failed')));
                }
            }
        },
        {
            id: 'exportPdfButton',
            icon: Icons.ExportPdf,
            tooltip: I18n.t('toolbar.exportPdf', 'Export to PDF'),
            cls: 'icon-only edit-mode-hide',
            onClick: () => {
                const preview = $('markdownPreview');
                if (!preview) {
                    showToast(I18n.t('toast.previewUnavailable', 'Preview not available.'));
                    return;
                }

                showToast(I18n.t('toast.pdfGenerating', 'Generating PDF... Please wait.'));

                setTimeout(async () => {
                    try {
                        const blob = await MdToPdfExporter.exportToPdf(preview);
                        const reader = new FileReader();
                        reader.onloadend = () => {
                            const base64Data = (reader.result as string).split(',')[1];
                            vscode.postMessage({ command: 'savePdfData', data: base64Data });
                        };
                        reader.readAsDataURL(blob);
                    } catch (err: any) {
                        console.error('PDF export error:', err);
                        showToast(I18n.t('toast.pdfFailed', 'Failed to generate PDF: {0}', (err?.message || err)));
                    }
                }, 50);
            }
        },
        {
            id: 'versionHistoryButton',
            icon: Icons.VersionHistory,
            tooltip: I18n.t('toolbar.versionHistory', 'Version history'),
            cls: 'icon-only edit-mode-hide',
            onClick: () => {
                vscode.postMessage({ command: 'showVersionHistory' });
            }
        },
        {
            id: 'projectsButton',
            icon: Icons.Link,
            tooltip: I18n.t('toolbar.projects', 'Other Projects'),
            cls: 'icon-only edit-mode-hide',
            onClick: () => {
                ProjectsModal.show();
            }
        },
        {
            id: 'helpButton',
            icon: Icons.Help,
            tooltip: I18n.t('toolbar.help', 'Help & Feedback'),
            cls: 'icon-only edit-mode-hide',
            onClick: () => {
                FeedbackModal.show();
            }
        },
    ];

    if (currentSettings.moveMdButtonsToEnd) {
        const enableIndex = buttons.findIndex((b) => b.id === 'enableMdEditorButton');
        const enableButton = enableIndex >= 0 ? buttons.splice(enableIndex, 1)[0] : undefined;
        const disableIndex = buttons.findIndex((b) => b.id === 'disableMdEditorButton');
        const disableButton = disableIndex >= 0 ? buttons.splice(disableIndex, 1)[0] : undefined;
        const helpIndex = buttons.findIndex((button) => button.id === 'helpButton');
        if (enableButton && disableButton) {
            if (helpIndex >= 0) {
                buttons.splice(helpIndex, 0, enableButton, disableButton);
            } else {
                buttons.push(enableButton, disableButton);
            }
        }
    }

    return buttons;
}

// ===== Keyboard Shortcuts =====
document.addEventListener('keydown', (e) => {
    const isCmdOrCtrl = e.ctrlKey || e.metaKey;

    // True in Preview Edit mode, or in Split Edit while the rendered side has focus
    const previewEditing = isPreviewEditMode || (isEditMode && document.activeElement === $('markdownPreview'));

    if (previewEditing && isCmdOrCtrl && e.key.toLowerCase() === 'z' && !e.shiftKey) {
        e.preventDefault();
        performPreviewUndo();
        return;
    }

    if (previewEditing && isCmdOrCtrl && (e.key.toLowerCase() === 'y' || (e.key.toLowerCase() === 'z' && e.shiftKey))) {
        e.preventDefault();
        performPreviewRedo();
        return;
    }

    if (isCmdOrCtrl && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (isEditMode) {
            performSave(false);
        } else if (currentContent !== originalContent) {
            vscode.postMessage({ command: 'saveMarkdown', text: currentContent });
        }
        return;
    }

    if (isCmdOrCtrl && (e.key === '=' || e.key === '+' || e.code === 'Equal' || e.code === 'NumpadAdd')) {
        e.preventDefault();
        increaseTextSize();
        return;
    }

    if (isCmdOrCtrl && (e.key === '-' || e.key === '_' || e.code === 'Minus' || e.code === 'NumpadSubtract')) {
        e.preventDefault();
        decreaseTextSize();
        return;
    }

    if (isCmdOrCtrl && (e.key === '0' || e.code === 'Digit0' || e.code === 'Numpad0')) {
        e.preventDefault();
        resetTextSize();
        return;
    }

    if (isCmdOrCtrl && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        toggleSearchOverlay();
        return;
    }

    if (e.key === 'Escape') {
        // Close lightbox first, then search, then edit mode
        const lightbox = $('lightboxOverlay');
        if (lightbox && lightbox.classList.contains('active')) {
            e.preventDefault();
            closeLightbox();
            return;
        }
        const searchOverlay = $('searchOverlay');
        if (searchOverlay && searchOverlay.classList.contains('active')) {
            e.preventDefault();
            closeSearch();
            return;
        }
        if (isEditMode) {
            e.preventDefault();
            cancelEdit();
            return;
        }
    }
});

window.addEventListener('wheel', (e) => {
    if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        if (e.deltaY < 0) {
            increaseTextSize();
        } else if (e.deltaY > 0) {
            decreaseTextSize();
        }
    }
}, { passive: false });

// ===== Formatting Utilities =====
function wrapSelection(editor: HTMLTextAreaElement, before: string, after: string) {
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    const value = editor.value;
    const selected = value.substring(start, end);

    // If already wrapped, unwrap
    const bLen = before.length;
    const aLen = after.length;
    if (start >= bLen && value.substring(start - bLen, start) === before && value.substring(end, end + aLen) === after) {
        editor.value = value.substring(0, start - bLen) + selected + value.substring(end + aLen);
        editor.selectionStart = start - bLen;
        editor.selectionEnd = end - bLen;
    } else {
        editor.value = value.substring(0, start) + before + selected + after + value.substring(end);
        editor.selectionStart = start + bLen;
        editor.selectionEnd = end + bLen;
    }
    editor.focus({ preventScroll: true });
    onEditorInput();
}

function toggleLinePrefix(editor: HTMLTextAreaElement, prefix: string) {
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    const value = editor.value;
    const lineStart = value.lastIndexOf('\n', start - 1) + 1;
    const lineEnd = value.indexOf('\n', end);
    const lineEndFix = lineEnd === -1 ? value.length : lineEnd;
    const lineContent = value.substring(lineStart, lineEndFix);

    if (lineContent.startsWith(prefix)) {
        editor.value = value.substring(0, lineStart) + lineContent.substring(prefix.length) + value.substring(lineEndFix);
        editor.selectionStart = Math.max(lineStart, start - prefix.length);
        editor.selectionEnd = Math.max(lineStart, end - prefix.length);
    } else {
        // Remove other heading prefixes if applying a heading
        let cleaned = lineContent;
        if (prefix.startsWith('#')) {
            cleaned = lineContent.replace(/^#{1,6}\s/, '');
        }
        editor.value = value.substring(0, lineStart) + prefix + cleaned + value.substring(lineEndFix);
        const diff = prefix.length + cleaned.length - lineContent.length;
        editor.selectionStart = start + diff;
        editor.selectionEnd = end + diff;
    }
    editor.focus({ preventScroll: true });
    onEditorInput();
}

function insertAtCursor(editor: HTMLTextAreaElement, text: string, cursorOffset?: number) {
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    const value = editor.value;
    editor.value = value.substring(0, start) + text + value.substring(end);
    const pos = cursorOffset !== undefined ? start + cursorOffset : start + text.length;
    editor.selectionStart = editor.selectionEnd = pos;
    editor.focus({ preventScroll: true });
    onEditorInput();
}

function insertLink(editor: HTMLTextAreaElement) {
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    const selected = editor.value.substring(start, end);
    if (selected) {
        wrapSelection(editor, '[', '](url)');
        // Place cursor at "url"
        editor.selectionStart = end + 3;
        editor.selectionEnd = end + 6;
    } else {
        insertAtCursor(editor, '[text](url)', 1);
        editor.selectionStart = start + 1;
        editor.selectionEnd = start + 5;
    }
    editor.focus({ preventScroll: true });
}

function insertImage(editor: HTMLTextAreaElement) {
    const start = editor.selectionStart;
    const selected = editor.value.substring(start, editor.selectionEnd);
    const alt = selected || 'alt text';
    const snippet = `![${alt}](image-url)`;
    const value = editor.value;
    editor.value = value.substring(0, start) + snippet + value.substring(editor.selectionEnd);
    // Select "image-url"
    editor.selectionStart = start + alt.length + 4;
    editor.selectionEnd = start + alt.length + 13;
    editor.focus({ preventScroll: true });
    onEditorInput();
}

function insertTable(editor: HTMLTextAreaElement) {
    const table = '\n| Header 1 | Header 2 | Header 3 |\n| -------- | -------- | -------- |\n| Cell 1   | Cell 2   | Cell 3   |\n';
    insertAtCursor(editor, table);
}

function toggleCheckboxList(editor: HTMLTextAreaElement) {
    toggleLinePrefix(editor, '- [ ] ');
}

function toggleBlockquote(editor: HTMLTextAreaElement) {
    toggleLinePrefix(editor, '> ');
}

function insertHorizontalRule(editor: HTMLTextAreaElement) {
    const start = editor.selectionStart;
    const value = editor.value;
    const lineStart = value.lastIndexOf('\n', start - 1) + 1;
    const before = lineStart === 0 && start === 0 ? '' : '\n';
    insertAtCursor(editor, before + '---\n');
}

function toggleCodeBlock(editor: HTMLTextAreaElement) {
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    const selected = editor.value.substring(start, end);
    const value = editor.value;

    if (selected.startsWith('```') && selected.endsWith('```')) {
        // Unwrap
        const inner = selected.slice(3, -3).replace(/^\n/, '').replace(/\n$/, '');
        editor.value = value.substring(0, start) + inner + value.substring(end);
        editor.selectionStart = start;
        editor.selectionEnd = start + inner.length;
    } else {
        const wrapped = '```\n' + (selected || 'code') + '\n```';
        editor.value = value.substring(0, start) + wrapped + value.substring(end);
        editor.selectionStart = start + 4;
        editor.selectionEnd = start + 4 + (selected || 'code').length;
    }
    editor.focus();
    onEditorInput();
}

// Multi-line indent/outdent
function multiLineIndent(editor: HTMLTextAreaElement, outdent: boolean) {
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    const value = editor.value;

    const firstLineStart = value.lastIndexOf('\n', start - 1) + 1;
    const lastLineEnd = value.indexOf('\n', end - 1);
    const blockEnd = lastLineEnd === -1 ? value.length : lastLineEnd;
    const block = value.substring(firstLineStart, blockEnd);
    const lines = block.split('\n');

    let totalShift = 0;
    let firstLineShift = 0;
    const newLines = lines.map((line, i) => {
        if (outdent) {
            if (line.startsWith('    ')) {
                if (i === 0) firstLineShift = -4;
                totalShift -= 4;
                return line.substring(4);
            } else if (line.startsWith('\t')) {
                if (i === 0) firstLineShift = -1;
                totalShift -= 1;
                return line.substring(1);
            }
            return line;
        } else {
            if (i === 0) firstLineShift = 4;
            totalShift += 4;
            return '    ' + line;
        }
    });

    const newBlock = newLines.join('\n');
    editor.value = value.substring(0, firstLineStart) + newBlock + value.substring(blockEnd);
    editor.selectionStart = Math.max(firstLineStart, start + firstLineShift);
    editor.selectionEnd = end + totalShift;
    editor.focus();
    onEditorInput();
}

// Undo/Redo history
interface HistoryEntry { text: string; selStart: number; selEnd: number; }
const undoStack: HistoryEntry[] = [];
const redoStack: HistoryEntry[] = [];
let lastSavedHistoryText = '';

function pushUndoState(editor: HTMLTextAreaElement) {
    const text = editor.value;
    if (text === lastSavedHistoryText) return;
    undoStack.push({ text, selStart: editor.selectionStart, selEnd: editor.selectionEnd });
    if (undoStack.length > 200) undoStack.shift();
    redoStack.length = 0;
    lastSavedHistoryText = text;
}

function performUndo(editor: HTMLTextAreaElement) {
    if (undoStack.length === 0) return;
    redoStack.push({ text: editor.value, selStart: editor.selectionStart, selEnd: editor.selectionEnd });
    const state = undoStack.pop()!;
    editor.value = state.text;
    editor.selectionStart = state.selStart;
    editor.selectionEnd = state.selEnd;
    lastSavedHistoryText = state.text;
    editor.focus();
    onEditorInput();
}

function performRedo(editor: HTMLTextAreaElement) {
    if (redoStack.length === 0) return;
    undoStack.push({ text: editor.value, selStart: editor.selectionStart, selEnd: editor.selectionEnd });
    const state = redoStack.pop()!;
    editor.value = state.text;
    editor.selectionStart = state.selStart;
    editor.selectionEnd = state.selEnd;
    lastSavedHistoryText = state.text;
    editor.focus();
    onEditorInput();
}

// ===== Line Operations =====
function duplicateLine(editor: HTMLTextAreaElement) {
    const value = editor.value;
    const start = editor.selectionStart;
    const lineStart = value.lastIndexOf('\n', start - 1) + 1;
    const lineEnd = value.indexOf('\n', start);
    const lineEndFix = lineEnd === -1 ? value.length : lineEnd;
    const line = value.substring(lineStart, lineEndFix);
    editor.value = value.substring(0, lineEndFix) + '\n' + line + value.substring(lineEndFix);
    // Place cursor on duplicated line at same offset
    const offset = start - lineStart;
    editor.selectionStart = editor.selectionEnd = lineEndFix + 1 + offset;
    editor.focus();
    onEditorInput();
}

function deleteLine(editor: HTMLTextAreaElement) {
    const value = editor.value;
    const start = editor.selectionStart;
    const lineStart = value.lastIndexOf('\n', start - 1) + 1;
    const lineEnd = value.indexOf('\n', start);
    if (lineEnd === -1) {
        // Last line — remove from prev newline
        editor.value = value.substring(0, Math.max(0, lineStart - 1));
        editor.selectionStart = editor.selectionEnd = editor.value.length;
    } else {
        editor.value = value.substring(0, lineStart) + value.substring(lineEnd + 1);
        editor.selectionStart = editor.selectionEnd = lineStart;
    }
    editor.focus();
    onEditorInput();
}

function moveLineUp(editor: HTMLTextAreaElement) {
    const value = editor.value;
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    const lineStart = value.lastIndexOf('\n', start - 1) + 1;
    const lineEnd = value.indexOf('\n', end - (end > start && value[end - 1] === '\n' ? 1 : 0));
    const lineEndFix = lineEnd === -1 ? value.length : lineEnd;

    if (lineStart === 0) return; // Already at top

    const prevLineStart = value.lastIndexOf('\n', lineStart - 2) + 1;
    const currentBlock = value.substring(lineStart, lineEndFix);
    const prevLine = value.substring(prevLineStart, lineStart - 1);

    editor.value = value.substring(0, prevLineStart) + currentBlock + '\n' + prevLine + value.substring(lineEndFix);
    const shift = lineStart - prevLineStart;
    editor.selectionStart = start - shift;
    editor.selectionEnd = end - shift;
    editor.focus();
    onEditorInput();
}

function moveLineDown(editor: HTMLTextAreaElement) {
    const value = editor.value;
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    const lineStart = value.lastIndexOf('\n', start - 1) + 1;
    const lineEnd = value.indexOf('\n', end - (end > start && value[end - 1] === '\n' ? 1 : 0));
    const lineEndFix = lineEnd === -1 ? value.length : lineEnd;

    if (lineEndFix >= value.length) return; // Already at bottom

    const nextLineEnd = value.indexOf('\n', lineEndFix + 1);
    const nextLineEndFix = nextLineEnd === -1 ? value.length : nextLineEnd;
    const currentBlock = value.substring(lineStart, lineEndFix);
    const nextLine = value.substring(lineEndFix + 1, nextLineEndFix);

    editor.value = value.substring(0, lineStart) + nextLine + '\n' + currentBlock + value.substring(nextLineEndFix);
    const shift = nextLine.length + 1;
    editor.selectionStart = start + shift;
    editor.selectionEnd = end + shift;
    editor.focus();
    onEditorInput();
}

function selectWord(editor: HTMLTextAreaElement) {
    const value = editor.value;
    const pos = editor.selectionStart;
    const wordChars = /[\w\-]/;
    let wStart = pos;
    let wEnd = pos;
    while (wStart > 0 && wordChars.test(value[wStart - 1])) wStart--;
    while (wEnd < value.length && wordChars.test(value[wEnd])) wEnd++;
    editor.selectionStart = wStart;
    editor.selectionEnd = wEnd;
    editor.focus();
}

function jumpToLine(editor: HTMLTextAreaElement) {
    const lineCount = editor.value.split('\n').length;
    const input = prompt(`Go to line (1-${lineCount}):`);
    if (!input) return;
    const lineNum = parseInt(input, 10);
    if (isNaN(lineNum) || lineNum < 1 || lineNum > lineCount) return;

    const lines = editor.value.split('\n');
    let offset = 0;
    for (let i = 0; i < lineNum - 1; i++) {
        offset += lines[i].length + 1;
    }
    editor.selectionStart = editor.selectionEnd = offset;
    editor.focus();

    // Scroll to line
    const lineHeight = getEditorLineHeight();
    editor.scrollTop = (lineNum - 1) * lineHeight - editor.clientHeight / 3;
}

function transformCase(editor: HTMLTextAreaElement, mode: 'upper' | 'lower' | 'title') {
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    if (start === end) return;
    const selected = editor.value.substring(start, end);
    let transformed: string;
    switch (mode) {
        case 'upper': transformed = selected.toUpperCase(); break;
        case 'lower': transformed = selected.toLowerCase(); break;
        case 'title': transformed = selected.replace(/\b\w/g, c => c.toUpperCase()); break;
    }
    editor.value = editor.value.substring(0, start) + transformed + editor.value.substring(end);
    editor.selectionStart = start;
    editor.selectionEnd = start + transformed.length;
    editor.focus();
    onEditorInput();
}

function sortSelectedLines(editor: HTMLTextAreaElement, descending = false) {
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    if (start === end) return;
    const value = editor.value;
    const firstLineStart = value.lastIndexOf('\n', start - 1) + 1;
    const lastLineEnd = value.indexOf('\n', end - 1);
    const blockEnd = lastLineEnd === -1 ? value.length : lastLineEnd;
    const block = value.substring(firstLineStart, blockEnd);
    const lines = block.split('\n');
    lines.sort((a, b) => descending ? b.localeCompare(a) : a.localeCompare(b));
    const sorted = lines.join('\n');
    editor.value = value.substring(0, firstLineStart) + sorted + value.substring(blockEnd);
    editor.selectionStart = firstLineStart;
    editor.selectionEnd = firstLineStart + sorted.length;
    editor.focus();
    onEditorInput();
}

function trimTrailingWhitespace(editor: HTMLTextAreaElement) {
    const pos = editor.selectionStart;
    editor.value = editor.value.replace(/[ \t]+$/gm, '');
    editor.selectionStart = editor.selectionEnd = Math.min(pos, editor.value.length);
    editor.focus();
    onEditorInput();
}

// Apply formatting from external call (toolbar buttons)
function applyFormat(action: string) {
    // WYSIWYG: Preview Edit mode, or Split Edit while the rendered side was last clicked
    if (isPreviewWysiwygTarget()) {
        applyWysiwygFormat(action);
        return;
    }

    if (previewOnlyTableActions.has(action)) {
        showToast(I18n.t('toast.tableStructureWysiwyg', 'Table structure actions are available in WYSIWYG mode'));
        return;
    }

    const editor = $('markdownEditor') as HTMLTextAreaElement;
    if (!editor) return;
    pushUndoState(editor);
    switch (action) {
        case 'bold': wrapSelection(editor, '**', '**'); break;
        case 'italic': wrapSelection(editor, '*', '*'); break;
        case 'strikethrough': wrapSelection(editor, '~~', '~~'); break;
        case 'inlineCode': wrapSelection(editor, '`', '`'); break;
        case 'codeBlock': toggleCodeBlock(editor); break;
        case 'link': insertLink(editor); break;
        case 'image': insertImage(editor); break;
        case 'table': insertTable(editor); break;
        case 'heading1': toggleLinePrefix(editor, '# '); break;
        case 'heading2': toggleLinePrefix(editor, '## '); break;
        case 'heading3': toggleLinePrefix(editor, '### '); break;
        case 'decreaseHeading': adjustHeadingLevel(editor, -1); break;
        case 'increaseHeading': adjustHeadingLevel(editor, 1); break;
        case 'decreaseTextSize': decreaseTextSize(); break;
        case 'resetTextSize': resetTextSize(); break;
        case 'increaseTextSize': increaseTextSize(); break;
        case 'bulletList': toggleLinePrefix(editor, '- '); break;
        case 'orderedList': toggleLinePrefix(editor, '1. '); break;
        case 'checkbox': toggleCheckboxList(editor); break;
        case 'blockquote': toggleBlockquote(editor); break;
        case 'hr': insertHorizontalRule(editor); break;
        case 'undo': performUndo(editor); break;
        case 'redo': performRedo(editor); break;
        case 'duplicateLine': duplicateLine(editor); break;
        case 'deleteLine': deleteLine(editor); break;
        case 'moveUp': moveLineUp(editor); break;
        case 'moveDown': moveLineDown(editor); break;
        case 'selectWord': selectWord(editor); break;
        case 'jumpToLine': jumpToLine(editor); break;
        case 'uppercase': transformCase(editor, 'upper'); break;
        case 'lowercase': transformCase(editor, 'lower'); break;
        case 'titlecase': transformCase(editor, 'title'); break;
        case 'sortLines': sortSelectedLines(editor); break;
        case 'sortLinesDesc': sortSelectedLines(editor, true); break;
        case 'trimWhitespace': trimTrailingWhitespace(editor); break;
    }
}

// ===== WYSIWYG Formatting (for Preview Edit mode) =====
type TableSelectionContext = {
    table: HTMLTableElement;
    row: HTMLTableRowElement;
    cell: HTMLTableCellElement;
    rowIndex: number;
    colIndex: number;
};

function parsePatternToken(value: string): { prefix: string; number: number; width: number; suffix: string } | null {
    const trimmed = (value || '').trim();
    const match = trimmed.match(/^(.*?)(-?\d+)([^\d]*)$/);
    if (!match) {
        return null;
    }

    const parsed = Number(match[2]);
    if (!Number.isFinite(parsed)) {
        return null;
    }

    return {
        prefix: match[1],
        number: parsed,
        width: match[2].replace('-', '').length,
        suffix: match[3]
    };
}

function nextSequenceValue(a: string, b: string): string | null {
    const trimmedA = (a || '').trim();
    const trimmedB = (b || '').trim();
    if (!trimmedB) {
        return null;
    }

    const numericA = Number(trimmedA);
    const numericB = Number(trimmedB);
    if (Number.isFinite(numericA) && Number.isFinite(numericB)) {
        const step = numericB - numericA;
        const next = numericB + (Number.isFinite(step) ? step : 1);
        const decimals = Math.max((trimmedA.split('.')[1] || '').length, (trimmedB.split('.')[1] || '').length);
        return decimals > 0 ? next.toFixed(decimals) : String(next);
    }

    if (trimmedA.length === 1 && trimmedB.length === 1 && /[a-zA-Z]/.test(trimmedA) && /[a-zA-Z]/.test(trimmedB)) {
        const codeA = trimmedA.charCodeAt(0);
        const codeB = trimmedB.charCodeAt(0);
        const nextCode = codeB + (codeB - codeA || 1);
        if ((nextCode >= 65 && nextCode <= 90) || (nextCode >= 97 && nextCode <= 122)) {
            return String.fromCharCode(nextCode);
        }
    }

    const patternA = parsePatternToken(trimmedA);
    const patternB = parsePatternToken(trimmedB);
    if (patternA && patternB && patternA.prefix === patternB.prefix && patternA.suffix === patternB.suffix) {
        const step = patternB.number - patternA.number || 1;
        const nextNum = patternB.number + step;
        const isNegative = nextNum < 0;
        const abs = Math.abs(nextNum).toString().padStart(patternB.width, '0');
        return `${patternB.prefix}${isNegative ? '-' : ''}${abs}${patternB.suffix}`;
    }

    return null;
}

function inferNextFromSeries(first?: string, second?: string): string {
    const a = (first || '').trim();
    const b = (second || '').trim();

    if (!a && !b) {
        return '';
    }

    if (!a && b) {
        const token = parsePatternToken(b);
        if (token) {
            const nextNum = token.number + 1;
            const isNegative = nextNum < 0;
            const abs = Math.abs(nextNum).toString().padStart(token.width, '0');
            return `${token.prefix}${isNegative ? '-' : ''}${abs}${token.suffix}`;
        }
        return b;
    }

    if (a && b) {
        const inferred = nextSequenceValue(a, b);
        if (inferred !== null) {
            return inferred;
        }
    }

    const token = parsePatternToken(b || a);
    if (token) {
        const nextNum = token.number + 1;
        const isNegative = nextNum < 0;
        const abs = Math.abs(nextNum).toString().padStart(token.width, '0');
        return `${token.prefix}${isNegative ? '-' : ''}${abs}${token.suffix}`;
    }

    return b || a;
}

function inferNextRowCellValue(section: HTMLTableSectionElement, sourceRowIndex: number, colIndex: number): string {
    const current = section.rows[sourceRowIndex]?.cells[colIndex]?.textContent || '';
    const prev = section.rows[sourceRowIndex - 1]?.cells[colIndex]?.textContent || '';
    return inferNextFromSeries(prev, current);
}

function inferNextColumnCellValue(row: HTMLTableRowElement, sourceColIndex: number): string {
    const current = row.cells[sourceColIndex]?.textContent || '';
    const prev = row.cells[sourceColIndex - 1]?.textContent || '';
    return inferNextFromSeries(prev, current);
}

function createTableHoverControls(): HTMLElement {
    const controls = document.createElement('div');
    controls.className = 'table-hover-tools';
    controls.setAttribute('contenteditable', 'false');

    controls.innerHTML = [
        '<button class="table-tool-btn" data-table-action="tableAddRowBelow" title="Add row below">+ Row</button>',
        '<button class="table-tool-btn" data-table-action="tableRemoveRow" title="Remove row">- Row</button>',
        '<button class="table-tool-btn" data-table-action="tableAddColumnRight" title="Add column right">+ Column</button>',
        '<button class="table-tool-btn" data-table-action="tableRemoveColumn" title="Remove column">- Column</button>'
    ].join('');

    return controls;
}

function enhancePreviewTablesForEditing() {
    const preview = $('markdownPreview');
    if (!preview || !isEditMode) {
        return;
    }

    preview.querySelectorAll('table.md-table').forEach((tableNode) => {
        const table = tableNode as HTMLTableElement;
        if (table.closest('.table-edit-wrap')) {
            return;
        }

        const wrapper = document.createElement('div');
        wrapper.className = 'table-edit-wrap';

        const parent = table.parentElement;
        if (!parent) {
            return;
        }

        parent.insertBefore(wrapper, table);
        wrapper.appendChild(table);
        wrapper.appendChild(createTableHoverControls());
    });
}

function createEmptyTableCell(tagName: 'th' | 'td'): HTMLTableCellElement {
    const cell = document.createElement(tagName);
    cell.innerHTML = '<br data-empty-cell-placeholder="true">';
    return cell;
}

function cloneFormattingSkeleton(node: Node): Node | null {
    if (node.nodeType === Node.TEXT_NODE) {
        return null;
    }

    if (node.nodeType !== Node.ELEMENT_NODE) {
        return null;
    }

    const sourceEl = node as HTMLElement;
    const clone = sourceEl.cloneNode(false) as HTMLElement;
    Array.from(sourceEl.childNodes).forEach((child) => {
        const childClone = cloneFormattingSkeleton(child);
        if (childClone) {
            clone.appendChild(childClone);
        }
    });
    return clone;
}

function findDeepestEditableContainer(root: HTMLElement): HTMLElement {
    let current = root;
    while (current.lastElementChild instanceof HTMLElement) {
        current = current.lastElementChild;
    }
    return current;
}

function applyEmptyFormattedContent(target: HTMLTableCellElement, source: HTMLTableCellElement | null) {
    target.innerHTML = '';

    if (source) {
        Array.from(source.childNodes).forEach((child) => {
            const cloned = cloneFormattingSkeleton(child);
            if (cloned) {
                target.appendChild(cloned);
            }
        });
    }

    const container = findDeepestEditableContainer(target);
    const placeholder = document.createElement('br');
    placeholder.setAttribute('data-empty-cell-placeholder', 'true');
    container.appendChild(placeholder);
}

function placeCaretInCell(cell: HTMLTableCellElement | null) {
    if (!cell) {
        return;
    }

    const selection = window.getSelection();
    if (!selection) {
        return;
    }

    const range = document.createRange();
    const placeholder = cell.querySelector('[data-empty-cell-placeholder]');
    if (placeholder && placeholder.parentNode) {
        range.setStartBefore(placeholder);
        range.collapse(true);
    } else {
        range.selectNodeContents(cell);
        range.collapse(true);
    }
    selection.removeAllRanges();
    selection.addRange(range);
    cell.focus();
}

function getActiveTableSelectionContext(): TableSelectionContext | null {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) {
        return null;
    }

    let anchor = selection.anchorNode as Node | null;
    if (!anchor) {
        return null;
    }

    if (anchor.nodeType === Node.TEXT_NODE) {
        anchor = anchor.parentElement;
    }

    const anchorElement = anchor as HTMLElement;
    const activeCell = anchorElement.closest('td,th') as HTMLTableCellElement | null;
    const cell = activeCell || lastTableCellContext;
    if (!cell) {
        return null;
    }

    const row = cell.closest('tr') as HTMLTableRowElement | null;
    const table = cell.closest('table') as HTMLTableElement | null;
    if (!row || !table) {
        return null;
    }

    return {
        table,
        row,
        cell,
        rowIndex: row.rowIndex,
        colIndex: cell.cellIndex
    };
}

function buildContextFromCell(cell: HTMLTableCellElement): TableSelectionContext | null {
    const row = cell.closest('tr') as HTMLTableRowElement | null;
    const table = cell.closest('table') as HTMLTableElement | null;
    if (!row || !table) {
        return null;
    }

    return {
        table,
        row,
        cell,
        rowIndex: row.rowIndex,
        colIndex: cell.cellIndex
    };
}

function updateLastTableCellContextFromSelection() {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) {
        return;
    }

    let anchor = selection.anchorNode as Node | null;
    if (!anchor) {
        return;
    }
    if (anchor.nodeType === Node.TEXT_NODE) {
        anchor = anchor.parentElement;
    }

    const cell = (anchor as HTMLElement).closest('td,th') as HTMLTableCellElement | null;
    if (cell) {
        lastTableCellContext = cell;
        lastHoveredTable = (cell.closest('table') as HTMLTableElement | null) || lastHoveredTable;
    }
}

function copyCellPresentation(source: HTMLTableCellElement | null, target: HTMLTableCellElement) {
    if (!source) {
        return;
    }
    target.className = source.className;
    const style = source.getAttribute('style');
    if (style) {
        target.setAttribute('style', style);
    }
    const align = source.getAttribute('align');
    if (align) {
        target.setAttribute('align', align);
    }

    applyEmptyFormattedContent(target, source);
}

function getFallbackTable(): HTMLTableElement | null {
    if (lastHoveredTable && document.contains(lastHoveredTable)) {
        return lastHoveredTable;
    }

    const selectedTable = (lastTableCellContext?.closest('table') as HTMLTableElement | null) || null;
    if (selectedTable && document.contains(selectedTable)) {
        return selectedTable;
    }

    const preview = $('markdownPreview');
    if (!preview) {
        return null;
    }

    const tables = preview.querySelectorAll('table.md-table');
    return tables.length ? (tables[tables.length - 1] as HTMLTableElement) : null;
}

function buildContextFromTableEnd(table: HTMLTableElement): TableSelectionContext | null {
    const bodyRows = table.tBodies[0]?.rows;
    const row = (bodyRows && bodyRows.length ? bodyRows[bodyRows.length - 1] : table.rows[table.rows.length - 1]) as HTMLTableRowElement | undefined;
    if (!row || !row.cells.length) {
        return null;
    }
    const colIndex = row.cells.length - 1;
    const cell = row.cells[colIndex] as HTMLTableCellElement;
    return {
        table,
        row,
        cell,
        rowIndex: row.rowIndex,
        colIndex
    };
}

function getForcedTableSelectionContext(): TableSelectionContext | null {
    if (!forcedTableActionTable || !document.contains(forcedTableActionTable)) {
        return null;
    }

    const table = forcedTableActionTable;
    const active = getActiveTableSelectionContext();
    if (active && active.table === table) {
        return active;
    }

    if (lastTableCellContext) {
        const lastContextTable = lastTableCellContext.closest('table') as HTMLTableElement | null;
        if (lastContextTable === table) {
            const fromLastCell = buildContextFromCell(lastTableCellContext);
            if (fromLastCell) {
                return fromLastCell;
            }
        }
    }

    return buildContextFromTableEnd(table);
}

function resolveInsertContext(): TableSelectionContext | null {
    const forced = getForcedTableSelectionContext();
    if (forced) {
        return forced;
    }

    const active = getActiveTableSelectionContext();
    if (active) {
        return active;
    }

    const fallbackTable = getFallbackTable();
    if (!fallbackTable) {
        return null;
    }
    return buildContextFromTableEnd(fallbackTable);
}

function getTableColumnCount(table: HTMLTableElement): number {
    let maxColumns = 0;
    Array.from(table.rows).forEach((row) => {
        maxColumns = Math.max(maxColumns, row.cells.length);
    });
    return maxColumns;
}

function addTableRowBelow() {
    const context = resolveInsertContext();
    if (!context) {
        showToast(I18n.t('toast.noTableFoundRow', 'No table found to add a row'));
        return;
    }

    const section = context.row.parentElement as HTMLTableSectionElement | null;
    if (!section) {
        return;
    }

    const isHeaderSection = section.tagName === 'THEAD';
    let targetSection: HTMLTableSectionElement = section;
    if (isHeaderSection) {
        targetSection = context.table.tBodies[0] || context.table.createTBody();
    }

    const templateColumns = context.row.cells.length || getTableColumnCount(context.table) || 1;
    const newRow = document.createElement('tr');
    for (let i = 0; i < templateColumns; i++) {
        const tagName: 'th' | 'td' = isHeaderSection ? 'td' : (context.row.cells[i]?.tagName.toLowerCase() === 'th' ? 'th' : 'td');
        const newCell = createEmptyTableCell(tagName);
        newCell.textContent = '';
        copyCellPresentation(context.row.cells[i] as HTMLTableCellElement | null, newCell);
        newRow.appendChild(newCell);
    }

    if (isHeaderSection) {
        targetSection.insertBefore(newRow, targetSection.rows[0] || null);
    } else {
        context.row.insertAdjacentElement('afterend', newRow);
    }

    const targetCol = Math.min(context.colIndex, Math.max(newRow.cells.length - 1, 0));
    placeCaretInCell(newRow.cells[targetCol] as HTMLTableCellElement);
}

function removeCurrentTableRow() {
    const context = getForcedTableSelectionContext() || getActiveTableSelectionContext();
    if (!context) {
        showToast(I18n.t('toast.placeCaretTableCell', 'Place the caret inside a table cell first'));
        return;
    }

    const section = context.row.parentElement as HTMLTableSectionElement | null;
    if (!section) {
        return;
    }

    if (section.rows.length <= 1) {
        Array.from(context.row.cells).forEach(cell => {
            cell.textContent = '';
        });
        placeCaretInCell(context.row.cells[Math.min(context.colIndex, context.row.cells.length - 1)] as HTMLTableCellElement);
        showToast(I18n.t('toast.cannotRemoveLastRow', 'Cannot remove the last row in this section'));
        return;
    }

    const fallbackRow = (context.row.nextElementSibling || context.row.previousElementSibling) as HTMLTableRowElement | null;
    context.row.remove();
    if (fallbackRow) {
        const targetCol = Math.min(context.colIndex, Math.max(fallbackRow.cells.length - 1, 0));
        placeCaretInCell(fallbackRow.cells[targetCol] as HTMLTableCellElement);
    }
}

function addTableColumnRight() {
    const context = resolveInsertContext();
    if (!context) {
        showToast(I18n.t('toast.noTableFoundCol', 'No table found to add a column'));
        return;
    }

    const insertAt = context.colIndex + 1;
    Array.from(context.table.rows).forEach((row) => {
        const isHeaderRow = row.parentElement?.tagName === 'THEAD';
        const newCell = createEmptyTableCell(isHeaderRow ? 'th' : 'td');
        const styleSource = row.cells[Math.min(context.colIndex, Math.max(row.cells.length - 1, 0))] as HTMLTableCellElement | null;
        copyCellPresentation(styleSource, newCell);
        newCell.textContent = '';
        row.insertBefore(newCell, row.cells[insertAt] || null);
    });

    const focusRow = context.table.rows[context.rowIndex];
    placeCaretInCell((focusRow?.cells[insertAt] || null) as HTMLTableCellElement | null);
}

function removeCurrentTableColumn() {
    const context = getForcedTableSelectionContext() || getActiveTableSelectionContext();
    if (!context) {
        showToast(I18n.t('toast.placeCaretTableCell', 'Place the caret inside a table cell first'));
        return;
    }

    const maxColumns = getTableColumnCount(context.table);
    if (maxColumns <= 1) {
        showToast(I18n.t('toast.cannotRemoveLastCol', 'Cannot remove the last column'));
        return;
    }

    Array.from(context.table.rows).forEach((row) => {
        if (!row.cells.length) {
            return;
        }
        const removeAt = Math.min(context.colIndex, row.cells.length - 1);
        row.deleteCell(removeAt);
    });

    const focusRow = context.table.rows[Math.min(context.rowIndex, Math.max(context.table.rows.length - 1, 0))];
    if (focusRow && focusRow.cells.length) {
        const targetCol = Math.max(0, Math.min(context.colIndex, focusRow.cells.length - 1));
        placeCaretInCell(focusRow.cells[targetCol] as HTMLTableCellElement);
    }
}

function applyWysiwygFormat(action: string) {
    const preview = $('markdownPreview');
    if (!preview) return;
    preview.focus();

    if (action === 'undo') {
        performPreviewUndo();
        return;
    }
    if (action === 'redo') {
        performPreviewRedo();
        return;
    }

    const needsManualHistoryCapture = action === 'table' || tableControlActions.includes(action);
    const beforeSnapshot = needsManualHistoryCapture ? getPreviewSnapshot() : '';

    switch (action) {
        case 'bold': document.execCommand('bold'); break;
        case 'italic': document.execCommand('italic'); break;
        case 'strikethrough': document.execCommand('strikethrough'); break;
        case 'inlineCode': {
            const sel = window.getSelection();
            if (sel && sel.rangeCount > 0) {
                const range = sel.getRangeAt(0);
                const code = document.createElement('code');
                code.className = 'inline-code';
                range.surroundContents(code);
            }
            break;
        }
        case 'heading1': document.execCommand('formatBlock', false, 'H1'); break;
        case 'heading2': document.execCommand('formatBlock', false, 'H2'); break;
        case 'heading3': document.execCommand('formatBlock', false, 'H3'); break;
        case 'decreaseHeading': adjustPreviewHeadingLevel(-1); break;
        case 'increaseHeading': adjustPreviewHeadingLevel(1); break;
        case 'decreaseTextSize': decreaseTextSize(); break;
        case 'resetTextSize': resetTextSize(); break;
        case 'increaseTextSize': increaseTextSize(); break;
        case 'bulletList': document.execCommand('insertUnorderedList'); break;
        case 'orderedList': document.execCommand('insertOrderedList'); break;
        case 'blockquote': document.execCommand('formatBlock', false, 'BLOCKQUOTE'); break;
        case 'link': {
            const url = prompt('Enter URL:', 'https://');
            if (url) document.execCommand('createLink', false, url);
            break;
        }
        case 'image': {
            const imgUrl = prompt('Enter image URL:', 'https://');
            if (imgUrl) document.execCommand('insertImage', false, imgUrl);
            break;
        }
        case 'hr': document.execCommand('insertHorizontalRule'); break;
        case 'table': {
            const html = '<table class="md-table"><thead><tr><th>Header 1</th><th>Header 2</th><th>Header 3</th></tr></thead><tbody><tr><td>Cell 1</td><td>Cell 2</td><td>Cell 3</td></tr></tbody></table>';
            document.execCommand('insertHTML', false, html);
            requestAnimationFrame(() => enhancePreviewTablesForEditing());
            break;
        }
        case 'tableAddRowBelow': addTableRowBelow(); break;
        case 'tableRemoveRow': removeCurrentTableRow(); break;
        case 'tableAddColumnRight': addTableColumnRight(); break;
        case 'tableRemoveColumn': removeCurrentTableColumn(); break;
        case 'codeBlock': {
            const html = '<pre><code>code</code></pre>';
            document.execCommand('insertHTML', false, html);
            break;
        }
        case 'checkbox': {
            const html = '<ul class="contains-task-list"><li class="task-list-item enabled"><input class="task-list-item-checkbox" type="checkbox" /> Task item</li></ul>';
            document.execCommand('insertHTML', false, html);
            break;
        }
        case 'uppercase': {
            const sel = window.getSelection();
            if (sel && sel.toString()) {
                document.execCommand('insertText', false, sel.toString().toUpperCase());
            }
            break;
        }
        case 'lowercase': {
            const sel = window.getSelection();
            if (sel && sel.toString()) {
                document.execCommand('insertText', false, sel.toString().toLowerCase());
            }
            break;
        }
        case 'titlecase': {
            const sel = window.getSelection();
            if (sel && sel.toString()) {
                const titled = sel.toString().replace(/\b\w/g, c => c.toUpperCase());
                document.execCommand('insertText', false, titled);
            }
            break;
        }
    }

    if (needsManualHistoryCapture) {
        capturePreviewMutation(beforeSnapshot);
    }

    // Split Edit: DOM-only changes (tables, inline code) fire no 'input' event, so sync explicitly
    if (!isPreviewEditMode) {
        schedulePreviewToEditorSync();
    }
}

// ===== Resizable Panels =====
function initResizeHandles() {
    const container = $('markdownContainer');
    if (!container) return;

    // Create resize handle for TOC panel
    const tocHandle = document.createElement('div');
    tocHandle.className = 'resize-handle resize-handle-toc';
    tocHandle.id = 'resizeHandleToc';

    // Create resize handle for editor/preview split
    const splitHandle = document.createElement('div');
    splitHandle.className = 'resize-handle resize-handle-split';
    splitHandle.id = 'resizeHandleSplit';

    // Insert handles into container
    const tocPanel = $('tocPanel');
    const editorWrapper = container.querySelector('.editor-wrapper');
    if (tocPanel) tocPanel.after(tocHandle);
    if (editorWrapper) editorWrapper.after(splitHandle);

    // Wire drag for TOC resize
    wireResizeHandle(tocHandle, 'toc');
    // Wire drag for split resize
    wireResizeHandle(splitHandle, 'split');
}

function wireResizeHandle(handle: HTMLElement, type: 'toc' | 'split') {
    let startX = 0;
    let startLeftWidth = 0;
    let startRightWidth = 0;

    function onMouseDown(e: MouseEvent) {
        e.preventDefault();
        startX = e.clientX;

        if (type === 'toc') {
            const tocPanel = $('tocPanel');
            if (tocPanel) startLeftWidth = tocPanel.getBoundingClientRect().width;
        } else {
            // For split handle: measure the visual left and right panels
            // The handle is between whatever is visually on its left and right
            const handleRect = handle.getBoundingClientRect();
            const container = $('markdownContainer');
            if (!container) return;

            // Find the sibling panels by their visual position
            const editorWrapper = container.querySelector('.editor-wrapper') as HTMLElement;
            const preview = $('markdownPreview');
            if (!editorWrapper || !preview) return;

            const editorRect = editorWrapper.getBoundingClientRect();
            const previewRect = preview.getBoundingClientRect();

            // Determine which is visually left vs right of the handle
            if (editorRect.left < handleRect.left) {
                startLeftWidth = editorRect.width;
                startRightWidth = previewRect.width;
            } else {
                startLeftWidth = previewRect.width;
                startRightWidth = editorRect.width;
            }
        }

        document.body.classList.add('resizing');
        document.addEventListener('mousemove', onMouseMove);
        document.addEventListener('mouseup', onMouseUp);
    }

    function onMouseMove(e: MouseEvent) {
        const dx = e.clientX - startX;
        const container = $('markdownContainer');
        if (!container) return;

        if (type === 'toc') {
            const newWidth = Math.max(120, Math.min(500, startLeftWidth + dx));
            container.style.setProperty('--toc-width', newWidth + 'px');
        } else {
            const totalWidth = startLeftWidth + startRightWidth;
            const newLeft = Math.max(200, Math.min(totalWidth - 200, startLeftWidth + dx));
            const newRight = totalWidth - newLeft;
            container.style.setProperty('--split-left', newLeft + 'px');
            container.style.setProperty('--split-right', newRight + 'px');
        }
    }

    function onMouseUp() {
        document.body.classList.remove('resizing');
        document.removeEventListener('mousemove', onMouseMove);
        document.removeEventListener('mouseup', onMouseUp);
        refreshSyncMetrics();
    }

    handle.addEventListener('mousedown', onMouseDown);
}

// ===== Editor Events =====
function wireEditor() {
    const editor = $('markdownEditor') as HTMLTextAreaElement;
    const preview = $('markdownPreview');
    if (!editor) return;

    editor.addEventListener('input', onEditorInput);
    editor.addEventListener('blur', flushLivePreviewRender);

    // Track which side of Split Edit the user last clicked (drives toolbar behavior)
    editor.addEventListener('focus', () => { activePane = 'editor'; });
    if (preview) {
        preview.addEventListener('focus', () => { activePane = 'preview'; });
        preview.addEventListener('blur', pushPreviewEditsToEditor);
    }

    editor.addEventListener('scroll', () => {
        syncEditorLineNumbersScroll();
        throttledSyncEditorToPreview();
    }, { passive: true });

    if (preview) {
        preview.addEventListener('scroll', throttledSyncPreviewToEditor, { passive: true });
    }

    window.addEventListener('resize', refreshSyncMetrics);

    // Save initial undo state
    pushUndoState(editor);

    editor.addEventListener('keydown', (e) => {
        const isMod = e.ctrlKey || e.metaKey;

        // Tab indent / multi-line indent
        if (e.key === 'Tab') {
            e.preventDefault();
            pushUndoState(editor);
            const start = editor.selectionStart;
            const end = editor.selectionEnd;
            const value = editor.value;

            // Multi-line selection: indent/outdent all lines
            if (start !== end && value.substring(start, end).includes('\n')) {
                multiLineIndent(editor, e.shiftKey);
            } else if (e.shiftKey) {
                const lineStart = value.lastIndexOf('\n', start - 1) + 1;
                const lineContent = value.substring(lineStart, start);
                if (lineContent.startsWith('    ')) {
                    editor.value = value.substring(0, lineStart) + value.substring(lineStart + 4);
                    editor.selectionStart = editor.selectionEnd = start - 4;
                } else if (lineContent.startsWith('\t')) {
                    editor.value = value.substring(0, lineStart) + value.substring(lineStart + 1);
                    editor.selectionStart = editor.selectionEnd = start - 1;
                }
                onEditorInput();
            } else {
                editor.value = value.substring(0, start) + '    ' + value.substring(end);
                editor.selectionStart = editor.selectionEnd = start + 4;
                onEditorInput();
            }
            return;
        }

        // Enter: auto-indent + list continuation
        if (e.key === 'Enter' && !e.shiftKey && !isMod) {
            const start = editor.selectionStart;
            const value = editor.value;
            const lineStart = value.lastIndexOf('\n', start - 1) + 1;
            const currentLine = value.substring(lineStart, start);

            // Detect leading whitespace
            const indentMatch = currentLine.match(/^(\s*)/);
            const indent = indentMatch ? indentMatch[1] : '';

            // Detect list patterns
            const bulletMatch = currentLine.match(/^(\s*)([-*+])\s(.*)$/);
            const orderedMatch = currentLine.match(/^(\s*)(\d+)\.\s(.*)$/);
            const checkboxMatch = currentLine.match(/^(\s*)- \[([ xX])\]\s(.*)$/);

            let insertion = '\n' + indent;
            let shouldHandle = false;

            if (checkboxMatch) {
                if (checkboxMatch[3].trim() === '') {
                    // Empty checkbox line: remove it and just add newline
                    e.preventDefault();
                    pushUndoState(editor);
                    const lineEnd = start;
                    editor.value = value.substring(0, lineStart) + '\n' + value.substring(lineEnd);
                    editor.selectionStart = editor.selectionEnd = lineStart + 1;
                    onEditorInput();
                    return;
                }
                insertion = '\n' + checkboxMatch[1] + '- [ ] ';
                shouldHandle = true;
            } else if (bulletMatch) {
                if (bulletMatch[3].trim() === '') {
                    e.preventDefault();
                    pushUndoState(editor);
                    const lineEnd = start;
                    editor.value = value.substring(0, lineStart) + '\n' + value.substring(lineEnd);
                    editor.selectionStart = editor.selectionEnd = lineStart + 1;
                    onEditorInput();
                    return;
                }
                insertion = '\n' + bulletMatch[1] + bulletMatch[2] + ' ';
                shouldHandle = true;
            } else if (orderedMatch) {
                if (orderedMatch[3].trim() === '') {
                    e.preventDefault();
                    pushUndoState(editor);
                    const lineEnd = start;
                    editor.value = value.substring(0, lineStart) + '\n' + value.substring(lineEnd);
                    editor.selectionStart = editor.selectionEnd = lineStart + 1;
                    onEditorInput();
                    return;
                }
                const nextNum = parseInt(orderedMatch[2]) + 1;
                insertion = '\n' + orderedMatch[1] + nextNum + '. ';
                shouldHandle = true;
            } else if (indent) {
                shouldHandle = true;
            }

            if (shouldHandle) {
                e.preventDefault();
                pushUndoState(editor);
                editor.value = value.substring(0, start) + insertion + value.substring(editor.selectionEnd);
                editor.selectionStart = editor.selectionEnd = start + insertion.length;
                onEditorInput();
            }
            return;
        }

        // Formatting shortcuts
        if (isMod) {
            let handled = true;
            pushUndoState(editor);

            if (e.key === 'b') { applyFormat('bold'); }
            else if (e.key === 'i') { applyFormat('italic'); }
            else if (e.key === 'k') { applyFormat('link'); }
            else if (e.key === 'e' && !e.shiftKey) { applyFormat('inlineCode'); }
            else if (e.key === 'e' && e.shiftKey) { applyFormat('codeBlock'); }
            else if (e.key === 'x' && e.shiftKey) { applyFormat('strikethrough'); }
            else if (e.key === 'l' && !e.shiftKey) { applyFormat('bulletList'); }
            else if (e.key === 'l' && e.shiftKey) { applyFormat('orderedList'); }
            else if (e.key === 'z' && !e.shiftKey) { e.preventDefault(); performUndo(editor); }
            else if (e.key === 'z' && e.shiftKey) { e.preventDefault(); performRedo(editor); }
            else if (e.key === 'y') { e.preventDefault(); performRedo(editor); }
            else if (e.key === '1') { applyFormat('heading1'); }
            else if (e.key === '2') { applyFormat('heading2'); }
            else if (e.key === '3') { applyFormat('heading3'); }
            else if (e.key === 'd' && e.shiftKey) { applyFormat('duplicateLine'); }
            else if (e.key === 'k' && e.shiftKey) { applyFormat('deleteLine'); }
            else if (e.key === 'd' && !e.shiftKey) { applyFormat('selectWord'); }
            else if (e.key === 'g') { applyFormat('jumpToLine'); }
            else if (e.key === 'u' && e.shiftKey) { applyFormat('uppercase'); }
            else if (e.key === 'u' && !e.shiftKey) { applyFormat('lowercase'); }
            else { handled = false; }

            if (handled) {
                e.preventDefault();
                return;
            }
        }

        // Alt+Arrow: move line up/down
        if (e.altKey && !isMod) {
            if (e.key === 'ArrowUp') {
                e.preventDefault();
                pushUndoState(editor);
                moveLineUp(editor);
                return;
            } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                pushUndoState(editor);
                moveLineDown(editor);
                return;
            }
        }

        // Auto-close pairs when wrapping selected text
        const pairs: { [key: string]: string } = { '(': ')', '[': ']', '{': '}', '"': '"', "'": "'", '`': '`' };
        if (pairs[e.key]) {
            const start = editor.selectionStart;
            const end = editor.selectionEnd;
            const selected = editor.value.substring(start, end);

            if (selected) {
                e.preventDefault();
                pushUndoState(editor);
                editor.value = editor.value.substring(0, start) + e.key + selected + pairs[e.key] + editor.value.substring(end);
                editor.selectionStart = start + 1;
                editor.selectionEnd = end + 1;
                onEditorInput();
            }
        }
    });

    // Track undo states on input
    const debouncedUndoSave = debounce(() => pushUndoState(editor), 500);
    editor.addEventListener('input', debouncedUndoSave);
}

// ===== Preview Interactions =====
function toggleTaskListItemByIndex(index: number, isChecked: boolean) {
    const editor = $('markdownEditor') as HTMLTextAreaElement | null;
    const source = (isEditMode && !isPreviewEditMode && editor) ? editor.value : currentContent;
    const lines = source.split('\n');
    let taskIndex = 0;
    let found = false;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const match = line.match(/^([ \t>]*(?:[-*+]|\d+\.)[ \t]+\[)([ xX])(\](?:[ \t]+.*)?)$/);
        if (match) {
            if (taskIndex === index) {
                const newMark = isChecked ? 'x' : ' ';
                lines[i] = `${match[1]}${newMark}${match[3]}`;
                found = true;
                break;
            }
            taskIndex++;
        }
    }

    if (found) {
        currentContent = lines.join('\n');
        if (editor && editor.value !== currentContent) {
            editor.value = currentContent;
        }
        updateStatusInfo();
    }
}

function wirePreviewInteractions() {
    const preview = $('markdownPreview');
    if (!preview) return;
    const wired = (preview as any)._wired;
    if (wired) return;
    (preview as any)._wired = true;

    // Checkbox toggling in preview mode and preview edit mode
    preview.addEventListener('change', (e) => {
        const target = e.target as HTMLElement;
        if (!target || !target.matches('input.task-list-item-checkbox')) {
            return;
        }

        const checkbox = target as HTMLInputElement;

        if (isVersionPreviewMode) {
            checkbox.checked = !checkbox.checked;
            return;
        }

        if (isPreviewEditMode) {
            if (checkbox.checked) {
                checkbox.setAttribute('checked', '');
            } else {
                checkbox.removeAttribute('checked');
            }
            schedulePreviewHistoryCapture();
            scheduleMarkdownAutoSave();
            return;
        }

        const allCheckboxes = Array.from(preview.querySelectorAll('input.task-list-item-checkbox'));
        const index = allCheckboxes.indexOf(checkbox);
        if (index >= 0) {
            toggleTaskListItemByIndex(index, checkbox.checked);
        }
    });

    // WYSIWYG keyboard shortcuts when preview is contenteditable (Preview Edit and Split Edit)
    preview.addEventListener('keydown', (e) => {
        if (!isEditMode) return;
        const isMod = e.ctrlKey || e.metaKey;

        if (isMod && e.key.toLowerCase() === 's') {
            e.preventDefault();
            performSave(false);
            return;
        }

        // Undo/Redo - must explicitly handle since VS Code webview intercepts these
        if (isMod && e.key.toLowerCase() === 'z' && !e.shiftKey) {
            e.preventDefault();
            performPreviewUndo();
            return;
        }
        if (isMod && (e.key.toLowerCase() === 'y' || (e.key.toLowerCase() === 'z' && e.shiftKey))) {
            e.preventDefault();
            performPreviewRedo();
            return;
        }

        if (isMod) {
            let handled = true;
            if (e.key === 'b') { applyWysiwygFormat('bold'); }
            else if (e.key === 'i') { applyWysiwygFormat('italic'); }
            else if (e.key === 'k') { applyWysiwygFormat('link'); }
            else if (e.key === 'e' && !e.shiftKey) { applyWysiwygFormat('inlineCode'); }
            else if (e.key === 'e' && e.shiftKey) { applyWysiwygFormat('codeBlock'); }
            else if (e.key === 'x' && e.shiftKey) { applyWysiwygFormat('strikethrough'); }
            else if (e.key === 'l' && !e.shiftKey) { applyWysiwygFormat('bulletList'); }
            else if (e.key === 'l' && e.shiftKey) { applyWysiwygFormat('orderedList'); }
            else if (e.key === '1') { applyWysiwygFormat('heading1'); }
            else if (e.key === '2') { applyWysiwygFormat('heading2'); }
            else if (e.key === '3') { applyWysiwygFormat('heading3'); }
            else if (e.key === 'u' && e.shiftKey) { applyWysiwygFormat('uppercase'); }
            else if (e.key === 'u' && !e.shiftKey) { applyWysiwygFormat('lowercase'); }
            else { handled = false; }

            if (handled) {
                e.preventDefault();
                return;
            }
        }
    });

    preview.addEventListener('click', (e) => {
        const target = e.target as HTMLElement;
        const tableTool = target.closest('[data-table-action]') as HTMLElement | null;
        if (tableTool) {
            e.preventDefault();
            e.stopPropagation();
            const hostTable = tableTool.closest('.table-edit-wrap')?.querySelector('table.md-table') as HTMLTableElement | null;
            if (hostTable) {
                lastHoveredTable = hostTable;
            }
            const action = tableTool.getAttribute('data-table-action') || '';
            if (tableControlActions.includes(action)) {
                forcedTableActionTable = hostTable;
                try {
                    applyWysiwygFormat(action);
                } finally {
                    forcedTableActionTable = null;
                }
            }
            return;
        }

        const copyBtn = target.closest('.code-copy') as HTMLElement | null;
        if (copyBtn) {
            e.preventDefault();
            const encoded = copyBtn.getAttribute('data-code') || '';
            const code = decodeURIComponent(encoded);
            if (navigator.clipboard) {
                navigator.clipboard.writeText(code).then(() => showToast(I18n.t('toast.copied', 'Copied'))).catch(() => showToast(I18n.t('toast.copyFailed', 'Copy failed')));
            }
            return;
        }

        // Heading anchor link: copy URL
        const anchorLink = target.closest('.heading-anchor') as HTMLElement | null;
        if (anchorLink) {
            e.preventDefault();
            e.stopPropagation();
            const headingId = anchorLink.getAttribute('data-heading-id');
            if (headingId && navigator.clipboard) {
                const decoded = decodeURIComponent(headingId);
                navigator.clipboard.writeText(`#${decoded}`)
                    .then(() => showToast(I18n.t('toast.linkCopied', 'Link copied')))
                    .catch(() => showToast(I18n.t('toast.copyFailed', 'Copy failed')));
            }
            return;
        }

        // Image lightbox: click to zoom
        const img = target.closest('.zoomable') as HTMLImageElement | null;
        if (img) {
            e.preventDefault();
            showLightbox(img.src, img.alt);
            return;
        }

        const link = target.closest('a') as HTMLAnchorElement | null;
        if (link && link.href) {
            const href = link.getAttribute('href') || '';

            // Handle external links
            if (href.startsWith('http://') || href.startsWith('https://') || href.startsWith('mailto:')) {
                e.preventDefault();
                e.stopPropagation();
                vscode.postMessage({ command: 'openExternal', url: href });
                return;
            }

            // Handle anchor links (same document)
            if (href.startsWith('#')) {
                // Let the browser handle anchor navigation
                return;
            }

            // Handle relative links to other files
            if (href && !href.startsWith('http://') && !href.startsWith('https://') && !href.startsWith('mailto:')) {
                e.preventDefault();
                e.stopPropagation();
                vscode.postMessage({
                    command: 'openRelativeFile',
                    href: href,
                    documentUri: documentUri
                });
            }
        }
    });

    preview.addEventListener('mousedown', (e) => {
        const target = e.target as HTMLElement;
        if (target.closest('[data-table-action]')) {
            // Keep current caret in table cell so actions know where to apply.
            e.preventDefault();
        }
    });

    preview.addEventListener('mouseup', () => {
        updateLastTableCellContextFromSelection();
    });

    preview.addEventListener('keyup', () => {
        updateLastTableCellContextFromSelection();
    });

    preview.addEventListener('input', () => {
        schedulePreviewHistoryCapture();
        scheduleMarkdownAutoSave();
        // Split Edit: mirror rendered-side edits into the markdown textarea (no-op in Preview Edit mode)
        schedulePreviewToEditorSync();
    });

    preview.addEventListener('mouseover', (e) => {
        const target = e.target as HTMLElement;
        const table = target.closest('table.md-table') as HTMLTableElement | null;
        if (table) {
            lastHoveredTable = table;
        }
    });
}

function wireTocPanel() {
    const tocBody = $('tocBody');
    const closeBtn = $('tocCloseButton');

    if (tocBody) {
        tocBody.addEventListener('click', (e) => {
            const target = e.target as HTMLElement;
            let link = target.closest('a[data-target]') as HTMLAnchorElement | null;
            if (!link) {
                const item = target.closest('.toc-item');
                if (item) {
                    link = item.querySelector('a[data-target]');
                }
            }
            if (!link) return;
            e.preventDefault();
            const id = link.getAttribute('data-target') || '';
            if (!id) return;
            const preview = $('markdownPreview');
            const el = preview?.querySelector(`#${CSS.escape(id)}`) as HTMLElement | null;
            if (el) {
                el.scrollIntoView({ block: 'start', behavior: 'smooth' });
            }
        });
    }

    if (closeBtn) {
        closeBtn.addEventListener('click', () => {
            currentSettings.showOutline = false;
            applySettings(currentSettings, true);
        });
    }
}

// ===== Hover Tooltip =====
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let hoverHideTimer: any = null;

function wireHoverTooltip() {
    const trigger = $('hoverPicTrigger');
    const tooltip = $('hoverTooltip');
    if (!trigger || !tooltip) return;

    function showTooltip() {
        if (hoverHideTimer) {
            clearTimeout(hoverHideTimer);
            hoverHideTimer = null;
        }
        const rect = trigger!.getBoundingClientRect();
        const tooltipWidth = tooltip!.offsetWidth || 300;
        const left = Math.max(8, Math.min(window.innerWidth - tooltipWidth - 8, rect.left - 100));
        const top = rect.bottom + 8;
        tooltip!.style.top = top + 'px';
        tooltip!.style.left = left + 'px';
        tooltip!.classList.remove('hidden');
        tooltip!.classList.add('visible');
    }

    function hideTooltip() {
        if (hoverHideTimer) {
            clearTimeout(hoverHideTimer);
        }
        tooltip!.classList.remove('visible');
        tooltip!.classList.add('hidden');
    }

    function hideTooltipDelayed() {
        if (hoverHideTimer) {
            clearTimeout(hoverHideTimer);
        }
        hoverHideTimer = setTimeout(() => hideTooltip(), 250);
    }

    trigger.addEventListener('mouseenter', showTooltip);
    trigger.addEventListener('mouseleave', hideTooltipDelayed);
    trigger.addEventListener('focus', showTooltip);
    trigger.addEventListener('blur', hideTooltip);

    tooltip!.addEventListener('mouseenter', () => {
        if (hoverHideTimer) {
            clearTimeout(hoverHideTimer);
            hoverHideTimer = null;
        }
    });
    tooltip!.addEventListener('mouseleave', hideTooltipDelayed);
}

// ===== Formatting Toolbar =====
const formatIconMap: Record<string, string> = {
    bold: Icons.Bold,
    italic: Icons.Italic,
    strikethrough: Icons.Strikethrough,
    inlineCode: Icons.InlineCode,
    heading1: '<span class="fmt-text-icon">H1</span>',
    heading2: '<span class="fmt-text-icon">H2</span>',
    heading3: '<span class="fmt-text-icon">H3</span>',
    decreaseHeading: '<span class="fmt-text-icon">H-</span>',
    increaseHeading: '<span class="fmt-text-icon">H+</span>',
    decreaseTextSize: Icons.TextDecrease,
    resetTextSize: '',
    increaseTextSize: Icons.TextIncrease,
    bulletList: Icons.ListBullet,
    orderedList: Icons.ListOrdered,
    checkbox: Icons.Checkbox,
    blockquote: Icons.Quote,
    link: Icons.Link,
    image: Icons.Image,
    table: Icons.TableInsert,
    tableAddRowBelow: '<span class="fmt-text-icon">+R</span>',
    tableRemoveRow: '<span class="fmt-text-icon">-R</span>',
    tableAddColumnRight: '<span class="fmt-text-icon">+C</span>',
    tableRemoveColumn: '<span class="fmt-text-icon">-C</span>',
    codeBlock: Icons.CodeBlock,
    hr: Icons.HorizontalRule,
    undo: Icons.Undo,
    redo: Icons.Redo,
    duplicateLine: Icons.DuplicateLine,
    deleteLine: Icons.DeleteLine,
    moveUp: Icons.MoveUp,
    moveDown: Icons.MoveDown,
    uppercase: '<span class="fmt-text-icon">AB</span>',
    lowercase: '<span class="fmt-text-icon">ab</span>',
    titlecase: '<span class="fmt-text-icon">Ab</span>',
    sortLines: Icons.SortLines,
    trimWhitespace: Icons.Trim,
    jumpToLine: Icons.GoToLine,
};

function wireFormattingToolbar() {
    const fmtToolbar = $('formattingToolbar');
    if (!fmtToolbar) return;

    updateFormattingToolbarTranslations();

    const buttons = fmtToolbar.querySelectorAll('.fmt-btn');
    buttons.forEach(btn => {
        const format = btn.getAttribute('data-format');
        if (!format) return;

        // Set icon
        const icon = formatIconMap[format];
        if (icon) btn.innerHTML = icon;

        btn.addEventListener('click', (e) => {
            e.preventDefault();
            applyFormat(format);
        });
    });
}

// ===== Initialize =====
wireButtons();
initializeSettings();
wireEditor();
wireFormattingToolbar();
wireHoverTooltip();
wirePreviewInteractions();
wireTocPanel();
initLightbox();
initSearchOverlay();
initScrollSpy();
initMdScrollToTop();
initResizeHandles();
updateHeaderHeight();

// Ensure settings are applied once toolbar is ready
if (currentSettings) {
    applySettings(currentSettings);
}

if ((md as any).mermaid) {
    (md as any).mermaid.initialize({
        startOnLoad: false
    });
}

vscode.postMessage({ command: 'webviewReady' });