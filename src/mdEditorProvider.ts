import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import type { IncomingMessage } from 'http';
import { VERSION_HISTORY_RETENTION_MS, VERSION_HISTORY_SNAPSHOT_DEBOUNCE_MS, MAX_VERSION_HISTORY_ENTRIES, MAX_VERSION_HISTORY_TOTAL_CHARS, buildGroupedVersionHistoryItems, formatVersionHistoryTimestamp, getVersionHistoryFile } from './shared/versionHistory';

export class MDEditorProvider implements vscode.CustomReadonlyEditorProvider {
    private activePanel: vscode.WebviewPanel | null = null;

    constructor(private readonly context: vscode.ExtensionContext) { }

    toggleEditMode(): void {
        if (this.activePanel?.active) {
            this.activePanel.webview.postMessage({ command: 'toggleEditMode', mode: 'splitEdit' });
        }
    }

    togglePreviewEditMode(): void {
        if (this.activePanel?.active) {
            this.activePanel.webview.postMessage({ command: 'toggleEditMode', mode: 'previewEdit' });
        }
    }

    async openCustomDocument(
        uri: vscode.Uri,
        openContext: vscode.CustomDocumentOpenContext,
        token: vscode.CancellationToken
    ): Promise<vscode.CustomDocument> {
        return { uri, dispose: () => { } };
    }

    async resolveCustomEditor(
        document: vscode.CustomDocument,
        webviewPanel: vscode.WebviewPanel,
        token: vscode.CancellationToken
    ): Promise<void> {
        try {
            const filePath = document.uri.fsPath;
            const documentDirUri = vscode.Uri.file(path.dirname(filePath));
            const workspaceFolders = vscode.workspace.workspaceFolders?.map(f => f.uri) ?? [];
            const workspaceFolderUri = vscode.workspace.getWorkspaceFolder(document.uri)?.uri.toString() || null;

            type VersionHistoryEntry = {
                id: string;
                timestamp: number;
                charCount: number;
                content: string;
            };

            let versionSnapshotDebounceTimer: NodeJS.Timeout | null = null;
            let currentContent = '';
            let previewVersionId: string | null = null;
            let previewVersionTimestamp: number | null = null;
            let previewVersionContent: string | null = null;
            let restoredVersionId: string | null = null;
            let isSaving = false;

            const getAutoSaveDelaySettings = () => {
                const cfg = vscode.workspace.getConfiguration('xlsxViewer');
                const storedOverride = this.context.globalState.get<number>('autoSaveDelayOverride.md');
                const legacyOverride = cfg.get<number>('autoSaveDelay', 0);
                const override = Math.max(0, Math.min(30000, storedOverride ?? legacyOverride));
                const editorDelay = Math.max(0, vscode.workspace.getConfiguration('files').get<number>('autoSaveDelay', 1000));
                return {
                    autoSaveDelayOverride: override,
                    editorAutoSaveDelay: editorDelay,
                    autoSaveDelay: override > 0 ? override : editorDelay
                };
            };

            const getHistoryFilePath = () => {
                return getVersionHistoryFile(this.context.globalStorageUri.fsPath, filePath, 'md');
            };

            const ensureHistoryDir = async () => {
                await fs.promises.mkdir(path.dirname(getHistoryFilePath()), { recursive: true });
            };

            const loadHistory = async (): Promise<VersionHistoryEntry[]> => {
                try {
                    const raw = await fs.promises.readFile(getHistoryFilePath(), 'utf8');
                    const parsed = JSON.parse(raw);
                    if (!Array.isArray(parsed)) {
                        return [];
                    }
                    return parsed as VersionHistoryEntry[];
                } catch {
                    return [];
                }
            };

            const saveHistory = async (entries: VersionHistoryEntry[]) => {
                await ensureHistoryDir();
                const historyFile = getHistoryFilePath();
                const tmpFile = `${historyFile}.${Date.now()}-${Math.random().toString(36).slice(2, 6)}.tmp`;
                const serialized = JSON.stringify(entries);
                await fs.promises.writeFile(tmpFile, serialized, 'utf8');
                try {
                    await fs.promises.rename(tmpFile, historyFile);
                } catch {
                    await fs.promises.copyFile(tmpFile, historyFile);
                    await fs.promises.unlink(tmpFile).catch(() => {});
                }
            };

            const pruneHistory = async (entries?: VersionHistoryEntry[]) => {
                const now = Date.now();
                const source = entries ?? await loadHistory();
                let kept = source.filter(entry => now - entry.timestamp <= VERSION_HISTORY_RETENTION_MS);

                // Enforce max snapshot count cap (keep most recent)
                if (kept.length > MAX_VERSION_HISTORY_ENTRIES) {
                    kept = kept.slice(-MAX_VERSION_HISTORY_ENTRIES);
                }

                // Enforce max total byte/char size cap (prune oldest first)
                let totalChars = kept.reduce((sum, e) => sum + (e.charCount || e.content?.length || 0), 0);
                while (kept.length > 1 && totalChars > MAX_VERSION_HISTORY_TOTAL_CHARS) {
                    const removed = kept.shift();
                    totalChars -= (removed?.charCount || removed?.content?.length || 0);
                }

                if (kept.length !== source.length) {
                    await saveHistory(kept);
                }
                return kept;
            };

            const persistVersionSnapshot = async (contentOverride?: string) => {
                const content = typeof contentOverride === 'string'
                    ? contentOverride
                    : await fs.promises.readFile(filePath, 'utf8');
                const history = await pruneHistory();
                const last = history.length ? history[history.length - 1] : null;
                if (last?.content === content) {
                    return;
                }

                const now = Date.now();
                history.push({
                    id: `${now}-${Math.random().toString(36).slice(2, 8)}`,
                    timestamp: now,
                    charCount: content.length,
                    content
                });

                // Immediately enforce bounds before saving
                if (history.length > MAX_VERSION_HISTORY_ENTRIES) {
                    history.splice(0, history.length - MAX_VERSION_HISTORY_ENTRIES);
                }
                let totalChars = history.reduce((sum, e) => sum + (e.charCount || e.content?.length || 0), 0);
                while (history.length > 1 && totalChars > MAX_VERSION_HISTORY_TOTAL_CHARS) {
                    const removed = history.shift();
                    totalChars -= (removed?.charCount || removed?.content?.length || 0);
                }

                await saveHistory(history);
            };

            const saveVersionSnapshot = (contentOverride?: string) => {
                if (versionSnapshotDebounceTimer) {
                    clearTimeout(versionSnapshotDebounceTimer);
                }

                versionSnapshotDebounceTimer = setTimeout(() => {
                    versionSnapshotDebounceTimer = null;
                    void persistVersionSnapshot(contentOverride);
                }, VERSION_HISTORY_SNAPSHOT_DEBOUNCE_MS);
            };

            const buildInitMarkdownPayload = (content: string) => ({
                command: 'initMarkdown',
                content,
                fileName: vscode.workspace.asRelativePath(document.uri),
                documentUri: document.uri.toString(),
                documentDirUri: documentDirUri.toString(),
                workspaceFolderUri
            });

            const docRoot = vscode.Uri.file(path.parse(filePath).root);
            const initialRoots = [
                vscode.Uri.joinPath(this.context.extensionUri, 'resources'),
                vscode.Uri.joinPath(this.context.extensionUri, 'dist'),
                documentDirUri,
                docRoot,
                ...workspaceFolders
            ];

            const isPathUnder = (subPath: string, parentPath: string): boolean => {
                const sub = path.normalize(subPath).toLowerCase();
                const parent = path.normalize(parentPath).toLowerCase();
                if (sub === parent) {
                    return true;
                }
                const parentWithSep = parent.endsWith(path.sep) ? parent : parent + path.sep;
                return sub.startsWith(parentWithSep);
            };

            const knownRootPaths = new Set(initialRoots.map(r => path.normalize(r.fsPath).toLowerCase()));

            const ensureResourceRoots = (targetUris: vscode.Uri[]) => {
                try {
                    const currentRoots = [...(webviewPanel.webview.options.localResourceRoots || [])];
                    const toAdd: vscode.Uri[] = [];

                    for (const root of currentRoots) {
                        knownRootPaths.add(path.normalize(root.fsPath).toLowerCase());
                    }

                    for (const targetUri of targetUris) {
                        const targetFsPath = targetUri.fsPath;
                        const targetRoot = vscode.Uri.file(path.parse(targetFsPath).root);
                        const targetRootNorm = path.normalize(targetRoot.fsPath).toLowerCase();

                        if (knownRootPaths.has(targetRootNorm)) {
                            continue;
                        }

                        let isCovered = false;
                        for (const known of knownRootPaths) {
                            if (isPathUnder(targetFsPath, known)) {
                                isCovered = true;
                                break;
                            }
                        }

                        if (!isCovered) {
                            if (targetRootNorm && !knownRootPaths.has(targetRootNorm)) {
                                knownRootPaths.add(targetRootNorm);
                                toAdd.push(targetRoot);
                            } else {
                                const targetDir = vscode.Uri.file(path.dirname(targetFsPath));
                                const targetDirNorm = path.normalize(targetDir.fsPath).toLowerCase();
                                if (!knownRootPaths.has(targetDirNorm)) {
                                    knownRootPaths.add(targetDirNorm);
                                    toAdd.push(targetDir);
                                }
                            }
                        }
                    }

                    if (toAdd.length > 0) {
                        webviewPanel.webview.options = {
                            ...webviewPanel.webview.options,
                            localResourceRoots: [...currentRoots, ...toAdd]
                        };
                    }
                } catch (e) {
                    console.error('Failed to update localResourceRoots:', e);
                }
            };

            // Set up webview
            webviewPanel.webview.options = {
                enableScripts: true,
                localResourceRoots: initialRoots
            };
            if (webviewPanel.active) {
                this.activePanel = webviewPanel;
            }
            const viewStateDisposable = webviewPanel.onDidChangeViewState(event => {
                if (event.webviewPanel.active) {
                    this.activePanel = event.webviewPanel;
                } else if (this.activePanel === event.webviewPanel) {
                    this.activePanel = null;
                }
            });
            webviewPanel.webview.html = this.getWebviewContent(webviewPanel);

            // Handle messages from webview
            webviewPanel.webview.onDidReceiveMessage(async message => {
                switch (message.command) {
                    case 'webviewReady':
                        try {
                            // Read the markdown file
                            const content = await fs.promises.readFile(filePath, 'utf-8');
                            currentContent = content;
                            await pruneHistory();
                            await persistVersionSnapshot(content);

                            // Send content to webview
                            webviewPanel.webview.postMessage(buildInitMarkdownPayload(content));

                            // Calculate if MD is enabled as default
                            const globalCfg = vscode.workspace.getConfiguration('workbench');
                            const associations: any = globalCfg.get('editorAssociations');
                            let isMdEnabled = false;
                            
                            if (associations) {
                                if (Array.isArray(associations)) {
                                    isMdEnabled = associations.some(a => a.viewType === 'xlsxViewer.md' && (a.filenamePattern === '*.md' || a.filenamePattern === '**/*.md'));
                                } else {
                                    isMdEnabled = associations["*.md"] === 'xlsxViewer.md' || associations["**/*.md"] === 'xlsxViewer.md';
                                }
                            }

                            // Send settings
                            const cfg = vscode.workspace.getConfiguration('xlsxViewer');
                            const settings = {
                                stickyToolbar: cfg.get('md.stickyToolbar', true),
                                wordWrap: cfg.get('md.wordWrap', true),
                                syncScroll: cfg.get('md.syncScroll', true),
                                previewPosition: cfg.get('md.previewPosition', 'right'),
                                showOutline: cfg.get('md.showOutline', true),
                                showLineNumbers: cfg.get('md.showLineNumbers', true),
                                showDocumentLineNumbers: cfg.get('md.showDocumentLineNumbers', false),
                                moveMdButtonsToEnd: cfg.get('md.moveMdButtonsToEnd', false),
                                showPopups: cfg.get('showPopups', true),
                                showScrollToTop: cfg.get('md.showScrollToTop', cfg.get('showScrollToTop', true)),
                                textSize: cfg.get('md.textSize', 100),
                                autoSave: cfg.get('md.autoSave', false),
                                enableModeToggleShortcut: cfg.get('md.enableModeToggleShortcut', true),
                                modeSwitchBehavior: cfg.get('md.modeSwitchBehavior', 'save'),
                                ...getAutoSaveDelaySettings(),
                                isMdEnabled: isMdEnabled,
                                language: cfg.get('language', 'auto'),
                                vscodeLanguage: vscode.env.language
                            };
                            webviewPanel.webview.postMessage({ command: 'initSettings', settings });

                            // Send theme
                            webviewPanel.webview.postMessage({
                                type: 'setTheme',
                                kind: vscode.window.activeColorTheme.kind
                            });
                        } catch (err) {
                            vscode.window.showErrorMessage(`Error reading Markdown file: ${err}`);
                        }
                        break;

                    case 'resolveImageUris':
                        try {
                            const requestedSources = Array.isArray(message.sources) ? message.sources : [];
                            if (requestedSources.length === 0) {
                                break;
                            }

                            // Defensively chunk into batches of at most 200 (strictly below the 256 limit)
                            const BACKEND_CHUNK_SIZE = 200;
                            for (let i = 0; i < requestedSources.length; i += BACKEND_CHUNK_SIZE) {
                                const chunk = requestedSources.slice(i, i + BACKEND_CHUNK_SIZE);
                                const resolved: Record<string, string> = {};
                                const targetFileUris: vscode.Uri[] = [];

                                for (const source of chunk) {
                                    if (typeof source !== 'string') {
                                        continue;
                                    }

                                    const trimmed = source.trim();
                                    if (!trimmed) {
                                        continue;
                                    }

                                    const target = this.resolveMarkdownImageTarget(trimmed, document.uri);
                                    if (target) {
                                        targetFileUris.push(target.targetUri);
                                    }
                                }

                                if (targetFileUris.length > 0) {
                                    ensureResourceRoots(targetFileUris);
                                }

                                for (const source of chunk) {
                                    if (typeof source !== 'string') {
                                        continue;
                                    }

                                    const trimmed = source.trim();
                                    if (!trimmed) {
                                        continue;
                                    }

                                    const resolvedUri = this.resolveMarkdownImageUri(trimmed, document.uri, webviewPanel.webview);
                                    if (resolvedUri) {
                                        resolved[trimmed] = resolvedUri;
                                    }
                                }

                                webviewPanel.webview.postMessage({
                                    command: 'resolvedImageUris',
                                    resolved,
                                    requestedSources: chunk
                                });
                            }
                        } catch (err) {
                            console.error('Failed resolving markdown image URIs:', err);
                        }
                        break;

                    case 'updateSettings':
                        try {
                            const s = message.settings || {};
                            const cfg = vscode.workspace.getConfiguration('xlsxViewer');
                            if (typeof s.autoSaveDelayOverride === 'number') {
                                const override = Math.max(0, Math.min(30000, Math.round(s.autoSaveDelayOverride)));
                                await this.context.globalState.update('autoSaveDelayOverride.md', override);
                            }
                            await cfg.update('md.stickyToolbar', !!s.stickyToolbar, vscode.ConfigurationTarget.Global);
                            await cfg.update('md.autoSave', !!s.autoSave, vscode.ConfigurationTarget.Global);
                            if (typeof s.enableModeToggleShortcut === 'boolean') {
                                await cfg.update('md.enableModeToggleShortcut', s.enableModeToggleShortcut, vscode.ConfigurationTarget.Global);
                            }
                            if (s.modeSwitchBehavior === 'save' || s.modeSwitchBehavior === 'prompt') {
                                await cfg.update('md.modeSwitchBehavior', s.modeSwitchBehavior, vscode.ConfigurationTarget.Global);
                            }
                            await cfg.update('md.wordWrap', !!s.wordWrap, vscode.ConfigurationTarget.Global);
                            await cfg.update('md.syncScroll', !!s.syncScroll, vscode.ConfigurationTarget.Global);
                            await cfg.update('md.previewPosition', s.previewPosition || 'right', vscode.ConfigurationTarget.Global);
                            await cfg.update('md.moveMdButtonsToEnd', !!s.moveMdButtonsToEnd, vscode.ConfigurationTarget.Global);
                            if (typeof s.showPopups === 'boolean') {
                                await cfg.update('showPopups', !!s.showPopups, vscode.ConfigurationTarget.Global);
                            }
                            if (typeof s.showScrollToTop === 'boolean') {
                                await cfg.update('showScrollToTop', !!s.showScrollToTop, vscode.ConfigurationTarget.Global);
                            }
                            if (typeof s.showOutline === 'boolean') {
                                await cfg.update('md.showOutline', !!s.showOutline, vscode.ConfigurationTarget.Global);
                            }
                            if (typeof s.showLineNumbers === 'boolean') {
                                await cfg.update('md.showLineNumbers', !!s.showLineNumbers, vscode.ConfigurationTarget.Global);
                            }
                            if (typeof s.showDocumentLineNumbers === 'boolean') {
                                await cfg.update('md.showDocumentLineNumbers', !!s.showDocumentLineNumbers, vscode.ConfigurationTarget.Global);
                            }
                            if (typeof s.textSize === 'number') {
                                await cfg.update('md.textSize', s.textSize, vscode.ConfigurationTarget.Global);
                            }
                            webviewPanel.webview.postMessage({ command: 'settingsUpdated', settings: getAutoSaveDelaySettings() });
                        } catch (err) {
                            console.error('Failed to persist settings:', err);
                        }
                        break;

                    case 'setLanguage':
                        try {
                            const lang = message.language;
                            if (lang === 'auto' || lang === 'en' || lang === 'zh') {
                                const cfg = vscode.workspace.getConfiguration('xlsxViewer');
                                await cfg.update('language', lang, vscode.ConfigurationTarget.Global);
                            }
                        } catch (err) {
                            console.error('Failed to update language setting:', err);
                        }
                        break;

                    case 'toggleView':
                        if (!message.isPreviewView) {
                            await vscode.commands.executeCommand('vscode.openWith', document.uri, 'default');
                            webviewPanel.dispose();
                        }
                        break;

                    case 'requestFreshData':
                        try {
                            const content = await fs.promises.readFile(filePath, 'utf-8');
                            currentContent = content;
                            webviewPanel.webview.postMessage(buildInitMarkdownPayload(content));
                            vscode.window.showInformationMessage('Markdown reloaded from disk.');
                        } catch (err) {
                            vscode.window.showErrorMessage(`Error reading Markdown file: ${err}`);
                        }
                        break;


                    case 'saveMarkdown':
                        try {
                            isSaving = true;
                            const text = typeof message.text === 'string' ? message.text : '';
                            await vscode.workspace.fs.writeFile(document.uri, Buffer.from(text, 'utf8'));
                            currentContent = text;
                            saveVersionSnapshot(text);
                                    webviewPanel.webview.postMessage({ command: 'saveResult', ok: true, silent: !!message.silent });
                        } catch (err) {
                            webviewPanel.webview.postMessage({ command: 'saveResult', ok: false, error: String(err) });
                        } finally {
                            isSaving = false;
                        }
                        break;

                    case 'showVersionHistory':
                        try {
                            const history = await pruneHistory();
                            if (!history.length) {
                                webviewPanel.webview.postMessage({
                                    command: 'versionHistoryError',
                                    message: 'No saved versions available'
                                });
                                break;
                            }

                            const sorted = [...history].sort((a, b) => b.timestamp - a.timestamp);
                            const oldestVersionId = sorted.length ? sorted[sorted.length - 1].id : null;
                            const picked = await vscode.window.showQuickPick(
                                buildGroupedVersionHistoryItems(sorted, (entry) => ({
                                    label: entry.id === oldestVersionId && entry.id === restoredVersionId
                                        ? 'Original File (Restored)'
                                        : entry.id === oldestVersionId
                                            ? 'Original File'
                                        : entry.id === restoredVersionId
                                            ? 'Restored'
                                            : formatVersionHistoryTimestamp(entry.timestamp),
                                    description: entry.id === oldestVersionId || entry.id === restoredVersionId
                                        ? formatVersionHistoryTimestamp(entry.timestamp)
                                        : `${entry.charCount} chars`,
                                    detail: `Saved ${Math.max(1, Math.round((Date.now() - entry.timestamp) / 60000))} min ago`,
                                    entry
                                })),
                                {
                                    placeHolder: `Version history (${sorted.length} versions)`
                                }
                            );

                            if (!picked?.entry) {
                                break;
                            }

                            previewVersionId = picked.entry.id;
                            previewVersionTimestamp = picked.entry.timestamp;
                            previewVersionContent = picked.entry.content;
                            currentContent = picked.entry.content;

                            webviewPanel.webview.postMessage(buildInitMarkdownPayload(currentContent));
                            webviewPanel.webview.postMessage({
                                command: 'versionPreviewMd',
                                versionId: picked.entry.id,
                                timestamp: picked.entry.timestamp
                            });
                        } catch (err) {
                            webviewPanel.webview.postMessage({
                                command: 'versionHistoryError',
                                message: `Version history failed: ${String(err)}`
                            });
                        }
                        break;

                            case 'cancelVersionPreview':
                                try {
                                    if (!previewVersionId) {
                                        break;
                                    }

                                    const content = await fs.promises.readFile(filePath, 'utf8');
                                    currentContent = content;
                                    previewVersionId = null;
                                    previewVersionTimestamp = null;
                                    previewVersionContent = null;
                                    restoredVersionId = null;

                                    webviewPanel.webview.postMessage(buildInitMarkdownPayload(currentContent));
                                    webviewPanel.webview.postMessage({ command: 'versionPreviewCancelledMd' });
                                } catch (err) {
                                    webviewPanel.webview.postMessage({
                                        command: 'versionHistoryError',
                                        message: `Version preview cancel failed: ${String(err)}`
                                    });
                                }
                                break;

                            case 'restoreVersion':
                                try {
                                    isSaving = true;
                                    const versionId = typeof message.versionId === 'string' ? message.versionId : previewVersionId || '';
                                    if (!versionId) {
                                        break;
                                    }

                                    const history = await pruneHistory();
                                    const entry = history.find(item => item.id === versionId);
                                    if (!entry) {
                                        webviewPanel.webview.postMessage({
                                            command: 'versionHistoryError',
                                            message: 'Selected version is no longer available'
                                        });
                                        break;
                                    }

                                    await vscode.workspace.fs.writeFile(document.uri, Buffer.from(entry.content, 'utf8'));
                                    currentContent = entry.content;
                                    previewVersionId = null;
                                    previewVersionTimestamp = null;
                                    previewVersionContent = null;
                                    restoredVersionId = entry.id;
                                    await persistVersionSnapshot(currentContent);

                                    webviewPanel.webview.postMessage(buildInitMarkdownPayload(currentContent));
                                    webviewPanel.webview.postMessage({
                                        command: 'versionRestoredMd',
                                        versionId: entry.id,
                                        timestamp: entry.timestamp
                                    });
                                } catch (err) {
                                    webviewPanel.webview.postMessage({
                                        command: 'versionHistoryError',
                                        message: `Version history failed: ${String(err)}`
                                    });
                                } finally {
                                    isSaving = false;
                                }
                                break;

                    case 'openExternal':
                        try {
                            const url = typeof message.url === 'string' ? message.url : '';
                            if (url) {
                                await vscode.env.openExternal(vscode.Uri.parse(url));
                            }
                        } catch {
                            // ignore
                        }
                        break;

                    case 'savePdfData':
                        try {
                            const base64Data = typeof message.data === 'string' ? message.data : '';
                            if (!base64Data) break;

                            const defaultUri = vscode.Uri.file(filePath.replace(/\.md$/i, '.pdf'));
                            const saveUri = await vscode.window.showSaveDialog({
                                defaultUri,
                                filters: { 'PDF Files': ['pdf'] },
                                title: 'Export Markdown Preview to PDF'
                            });

                            if (!saveUri) break;

                            const buffer = Buffer.from(base64Data, 'base64');
                            await vscode.workspace.fs.writeFile(saveUri, buffer);
                            vscode.window.showInformationMessage(`PDF exported successfully: ${path.basename(saveUri.fsPath)}`);
                        } catch (err: any) {
                            vscode.window.showErrorMessage(`Failed to save PDF: ${err?.message || err}`);
                        }
                        break;


                    case 'openRelativeFile':
                        try {
                            const href = typeof message.href === 'string' ? message.href : '';
                            const docUri = typeof message.documentUri === 'string' ? message.documentUri : '';
                            
                            if (!href || !docUri) {
                                break;
                            }
                            
                            // Parse the document URI to get the file path
                            const currentDocUri = vscode.Uri.parse(docUri);
                            const currentDir = path.dirname(currentDocUri.fsPath);
                            
                            // Extract line anchor if any
                            let lineNum: number | undefined;
                            const hashIndex = href.indexOf('#');
                            const anchor = hashIndex !== -1 ? href.substring(hashIndex + 1) : '';
                            let hrefWithoutAnchor = hashIndex !== -1 ? href.substring(0, hashIndex) : href;
                            try {
                                hrefWithoutAnchor = decodeURIComponent(hrefWithoutAnchor);
                            } catch {
                                try {
                                    hrefWithoutAnchor = decodeURI(hrefWithoutAnchor);
                                } catch {}
                            }
                            
                            const lineMatch = anchor.match(/^[Ll](\d+)$/);
                            if (lineMatch) {
                                lineNum = parseInt(lineMatch[1], 10);
                            }
                            
                            // Resolve the relative path or absolute Windows/file path
                            let resolvedPath: string;
                            if (/^file:\/\/\/?/i.test(hrefWithoutAnchor)) {
                                let f = hrefWithoutAnchor.replace(/^file:\/\/\/?/i, '');
                                if (/^[a-zA-Z]:[/\\]/.test(f)) {
                                    f = f.replace(/\//g, '\\');
                                } else {
                                    f = '/' + f;
                                }
                                resolvedPath = path.normalize(f);
                            } else if (/^[a-zA-Z]:[/\\]/.test(hrefWithoutAnchor)) {
                                resolvedPath = path.normalize(hrefWithoutAnchor);
                            } else {
                                resolvedPath = path.resolve(currentDir, hrefWithoutAnchor);
                            }
                            const targetUri = vscode.Uri.file(resolvedPath);
                            
                            if (lineNum !== undefined && lineNum > 0) {
                                try {
                                    const doc = await vscode.workspace.openTextDocument(targetUri);
                                    const pos = new vscode.Position(lineNum - 1, 0);
                                    const selection = new vscode.Range(pos, pos);
                                    await vscode.window.showTextDocument(doc, { selection });
                                } catch {
                                    // Fallback to standard open if we cannot open as a text document
                                    await vscode.commands.executeCommand('vscode.open', targetUri);
                                }
                            } else {
                                // Open the file
                                await vscode.commands.executeCommand('vscode.open', targetUri);
                            }
                        } catch (err) {
                            vscode.window.showErrorMessage(`Failed to open file: ${err}`);
                        }
                        break;

                    case 'getSystemDetails': {
                        const ext = vscode.extensions.getExtension('muhammad-ahmad.xlsx-viewer');
                        const editorName = vscode.env.appName || 'VS Code';
                        webviewPanel.webview.postMessage({
                            command: 'systemDetails',
                            vscodeVersion: vscode.version,
                            extensionVersion: ext?.packageJSON?.version ?? 'unknown',
                            osInfo: `${process.platform} ${process.arch}`,
                            editorName: editorName
                        });
                        break;
                    }

                    case 'submitFeedback': {
                        try {
                            const https = await import('https');
                            const formData = message.data as Record<string, string>;
                            const body = Object.entries(formData)
                                .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v ?? '')}`)
                                .join('&');
                            const result = await new Promise<boolean>((resolve) => {
                                const req = https.request({
                                    hostname: 'docs.google.com',
                                    path: '/forms/d/e/1FAIpQLSe5AqE_f1-WqUlQmvuPn1as3Mkn4oLjA0EDhNssetzt63ONzA/formResponse',
                                    method: 'POST',
                                    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) }
                                }, (res: IncomingMessage) => resolve((res.statusCode ?? 0) < 400));
                                req.on('error', () => resolve(false));
                                req.write(body);
                                req.end();
                            });
                            webviewPanel.webview.postMessage({ command: 'feedbackResult', ok: result });
                        } catch {
                            webviewPanel.webview.postMessage({ command: 'feedbackResult', ok: false });
                        }
                        break;
                    }

                    case 'disableMdEditor':
                        try {
                            const result = await vscode.window.showWarningMessage(
                                "Are you sure you want to disable Markdown Viewer for all Markdown files? You will be prompted to select a new default editor.",
                                "Yes, Disable",
                                "Cancel"
                            );

                            if (result === "Yes, Disable") {
                                // 1. First remove our association so it's not the default anymore
                                await vscode.commands.executeCommand('xlsx-viewer.toggleMdAssociation', false);
                                
                                // 2. Trigger the "Reopen With..." picker which allows selecting a new default
                                // We use this command as it is more widely available than changeDefaultViewType
                                await vscode.commands.executeCommand('workbench.action.reopenWithEditor');
                            }
                        } catch (err) {
                            vscode.window.showErrorMessage(`Error disabling MD editor: ${err}`);
                        }
                        break;
                    
                    case 'enableMdEditor':
                        try {
                            await vscode.commands.executeCommand('xlsx-viewer.toggleMdAssociation', true);
                            
                             // Send updated settings
                             const cfg = vscode.workspace.getConfiguration('xlsxViewer');
                             const settings = {
                                 stickyToolbar: cfg.get('md.stickyToolbar', true),
                                 wordWrap: cfg.get('md.wordWrap', true),
                                 syncScroll: cfg.get('md.syncScroll', true),
                                 previewPosition: cfg.get('md.previewPosition', 'right'),
                                 showOutline: cfg.get('md.showOutline', true),
                                 showLineNumbers: cfg.get('md.showLineNumbers', true),
                                 showDocumentLineNumbers: cfg.get('md.showDocumentLineNumbers', false),
                                 moveMdButtonsToEnd: cfg.get('md.moveMdButtonsToEnd', false),
                                 isMdEnabled: true,
                                 autoSave: cfg.get('md.autoSave', false),
                                 enableModeToggleShortcut: cfg.get('md.enableModeToggleShortcut', true),
                                 modeSwitchBehavior: cfg.get('md.modeSwitchBehavior', 'save'),
                                 ...getAutoSaveDelaySettings(),
                                 language: cfg.get('language', 'auto'),
                                 vscodeLanguage: vscode.env.language
                             };
                             webviewPanel.webview.postMessage({ command: 'initSettings', settings });

                        } catch (err) {
                            vscode.window.showErrorMessage(`Error enabling MD editor: ${err}`);
                        }
                        break;
                    
                    case 'toggleMdAssociation':
                        await vscode.commands.executeCommand('xlsx-viewer.toggleMdAssociation', !!message.enable);
                        break;
                }
            });

            // Forward settings changes
            const configChangeDisposable = vscode.workspace.onDidChangeConfiguration(e => {
                if (e.affectsConfiguration('xlsxViewer.md') || e.affectsConfiguration('xlsxViewer') || e.affectsConfiguration('workbench.editorAssociations') || e.affectsConfiguration('files.autoSave') || e.affectsConfiguration('files.autoSaveDelay')) {
                    const cfg = vscode.workspace.getConfiguration('xlsxViewer');
                    const globalCfg = vscode.workspace.getConfiguration('workbench');
                    const associations: any = globalCfg.get('editorAssociations');
                    let isMdEnabled = false;
                    
                    if (associations) {
                        if (Array.isArray(associations)) {
                            isMdEnabled = associations.some(a => a.viewType === 'xlsxViewer.md' && (a.filenamePattern === '*.md' || a.filenamePattern === '**/*.md'));
                        } else {
                            isMdEnabled = associations["*.md"] === 'xlsxViewer.md' || associations["**/*.md"] === 'xlsxViewer.md';
                        }
                    }

                    const settings = {
                        stickyToolbar: cfg.get('md.stickyToolbar', true),
                        wordWrap: cfg.get('md.wordWrap', true),
                        syncScroll: cfg.get('md.syncScroll', true),
                        previewPosition: cfg.get('md.previewPosition', 'right'),
                        showOutline: cfg.get('md.showOutline', true),
                        showLineNumbers: cfg.get('md.showLineNumbers', true),
                        showDocumentLineNumbers: cfg.get('md.showDocumentLineNumbers', false),
                        moveMdButtonsToEnd: cfg.get('md.moveMdButtonsToEnd', false),
                        textSize: cfg.get('md.textSize', 100),
                        autoSave: cfg.get('md.autoSave', false),
                        enableModeToggleShortcut: cfg.get('md.enableModeToggleShortcut', true),
                        modeSwitchBehavior: cfg.get('md.modeSwitchBehavior', 'save'),
                        ...getAutoSaveDelaySettings(),
                        isMdEnabled: isMdEnabled,
                        language: cfg.get('language', 'auto'),
                        vscodeLanguage: vscode.env.language
                    };
                    try {
                        webviewPanel.webview.postMessage({ command: 'settingsUpdated', settings });
                    } catch { }
                }
            });

            // Theme change listener
            const themeChangeDisposable = vscode.window.onDidChangeActiveColorTheme(() => {
                try {
                    webviewPanel.webview.postMessage({
                        type: 'setTheme',
                        kind: vscode.window.activeColorTheme.kind
                    });
                } catch { }
            });

            let watcherDebounceTimer: NodeJS.Timeout | null = null;
            const watcher = vscode.workspace.createFileSystemWatcher(
                new vscode.RelativePattern(vscode.Uri.file(path.dirname(filePath)), path.basename(filePath))
            );
            const watcherDisposable = watcher.onDidChange(() => {
                if (isSaving) {
                    return;
                }
                if (watcherDebounceTimer) {
                    clearTimeout(watcherDebounceTimer);
                }
                watcherDebounceTimer = setTimeout(async () => {
                    watcherDebounceTimer = null;
                    if (isSaving) {
                        return;
                    }
                    try {
                        const content = await fs.promises.readFile(filePath, 'utf-8');
                        if (content === currentContent) {
                            return; // Content unchanged, skip reload
                        }
                        currentContent = content;
                        webviewPanel.webview.postMessage(buildInitMarkdownPayload(content));
                    } catch {
                        // ignore reload errors
                    }
                }, 250);
            });

            webviewPanel.onDidDispose(() => {
                viewStateDisposable.dispose();
                if (this.activePanel === webviewPanel) {
                    this.activePanel = null;
                }
                configChangeDisposable.dispose();
                themeChangeDisposable.dispose();
                if (watcherDebounceTimer) {
                    clearTimeout(watcherDebounceTimer);
                    watcherDebounceTimer = null;
                }
                watcherDisposable.dispose();
                watcher.dispose();
                if (versionSnapshotDebounceTimer) {
                    clearTimeout(versionSnapshotDebounceTimer);
                    versionSnapshotDebounceTimer = null;
                }
            });

        } catch (error) {
            vscode.window.showErrorMessage(`Error reading Markdown file: ${error}`);
        }
    }

    private getWebviewContent(webviewPanel: vscode.WebviewPanel): string {
        const webview = webviewPanel.webview;
        const imgUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'resources', 'md', 'view.png'));
        const svgUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'resources', 'md', 'logo.svg'));
        const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'md', 'mdWebview.js'));
        const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'resources', 'md', 'mdWebview.css'));
        const themeUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'resources', 'shared', 'theme.css'));
        const highlightUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'resources', 'md', 'highlight.css'));
        const katexStyleUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'md', 'katex', 'katex.min.css'));
        const feedbackStyleUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'resources', 'shared', 'feedback.css'));
        const cspSource = webview.cspSource;

        return `
        <!DOCTYPE html>
        <html lang="en">
        <head>
            <meta charset="UTF-8">
            <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${cspSource} https: data:; style-src ${cspSource} https: 'unsafe-inline'; font-src ${cspSource} https:; script-src ${cspSource} 'unsafe-inline' 'unsafe-eval';">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>Markdown Viewer</title>
            <link href="${themeUri}" rel="stylesheet" />
            <link href="${styleUri}" rel="stylesheet" />
            <link href="${highlightUri}" rel="stylesheet" />
            <link href="${katexStyleUri}" rel="stylesheet" />
            <link href="${feedbackStyleUri}" rel="stylesheet" />
            <script>
                window.viewImgUri = "${imgUri}";
                window.logoSvgUri = "${svgUri}";
            </script>
        </head>
        <body>
            <div id="readingProgressBar" class="reading-progress-bar"></div>
            <div class="header-background"></div>
            <div class="toolbar-wrapper"><div class="toolbar" id="toolbar"></div></div>

            <div id="formattingToolbar" class="formatting-toolbar hidden">
                <div class="fmt-group">
                    <button class="fmt-btn" data-format="bold" title="Bold (Ctrl+B)"></button>
                    <button class="fmt-btn" data-format="italic" title="Italic (Ctrl+I)"></button>
                    <button class="fmt-btn" data-format="strikethrough" title="Strikethrough (Ctrl+Shift+X)"></button>
                    <button class="fmt-btn" data-format="inlineCode" title="Inline Code (Ctrl+E)"></button>
                </div>
                <div class="fmt-sep"></div>
                <div class="fmt-group">
                    <button class="fmt-btn" data-format="heading1" title="Heading 1 (Ctrl+1)"></button>
                    <button class="fmt-btn" data-format="heading2" title="Heading 2 (Ctrl+2)"></button>
                    <button class="fmt-btn" data-format="heading3" title="Heading 3 (Ctrl+3)"></button>
                    <button class="fmt-btn" data-format="decreaseHeading" title="Decrease Heading Level"></button>
                    <button class="fmt-btn" data-format="increaseHeading" title="Increase Heading Level"></button>
                </div>
                <div class="fmt-sep"></div>
                <div class="fmt-group">
                    <button class="fmt-btn" data-format="decreaseTextSize" title="Decrease Text Size (Ctrl+-)"></button>
                    <button class="fmt-btn fmt-text-size-val" data-format="resetTextSize" title="Reset Text Size (Ctrl+0)">100%</button>
                    <button class="fmt-btn" data-format="increaseTextSize" title="Increase Text Size (Ctrl++)"></button>
                </div>
                <div class="fmt-sep"></div>
                <div class="fmt-group">
                    <button class="fmt-btn" data-format="bulletList" title="Bullet List (Ctrl+L)"></button>
                    <button class="fmt-btn" data-format="orderedList" title="Ordered List (Ctrl+Shift+L)"></button>
                    <button class="fmt-btn" data-format="checkbox" title="Checkbox List"></button>
                    <button class="fmt-btn" data-format="blockquote" title="Blockquote"></button>
                </div>
                <div class="fmt-sep"></div>
                <div class="fmt-group">
                    <button class="fmt-btn" data-format="link" title="Insert Link (Ctrl+K)"></button>
                    <button class="fmt-btn" data-format="image" title="Insert Image"></button>
                    <button class="fmt-btn" data-format="table" title="Insert Table"></button>
                    <button class="fmt-btn" data-format="tableAddRowBelow" title="Add Row Below (WYSIWYG table)"></button>
                    <button class="fmt-btn" data-format="tableRemoveRow" title="Remove Current Row (WYSIWYG table)"></button>
                    <button class="fmt-btn" data-format="tableAddColumnRight" title="Add Column Right (WYSIWYG table)"></button>
                    <button class="fmt-btn" data-format="tableRemoveColumn" title="Remove Current Column (WYSIWYG table)"></button>
                    <button class="fmt-btn" data-format="codeBlock" title="Code Block (Ctrl+Shift+E)"></button>
                    <button class="fmt-btn" data-format="hr" title="Horizontal Rule"></button>
                </div>
                <div class="fmt-sep"></div>
                <div class="fmt-group">
                    <button class="fmt-btn" data-format="undo" title="Undo (Ctrl+Z)"></button>
                    <button class="fmt-btn" data-format="redo" title="Redo (Ctrl+Shift+Z)"></button>
                </div>
                <div class="fmt-sep"></div>
                <div class="fmt-group">
                    <button class="fmt-btn" data-format="duplicateLine" title="Duplicate Line (Ctrl+Shift+D)"></button>
                    <button class="fmt-btn" data-format="deleteLine" title="Delete Line (Ctrl+Shift+K)"></button>
                    <button class="fmt-btn" data-format="moveUp" title="Move Line Up (Alt+&#x2191;)"></button>
                    <button class="fmt-btn" data-format="moveDown" title="Move Line Down (Alt+&#x2193;)"></button>
                </div>
                <div class="fmt-sep"></div>
                <div class="fmt-group">
                    <button class="fmt-btn" data-format="uppercase" title="UPPERCASE (Ctrl+Shift+U)"></button>
                    <button class="fmt-btn" data-format="lowercase" title="lowercase (Ctrl+U)"></button>
                    <button class="fmt-btn" data-format="titlecase" title="Title Case"></button>
                    <button class="fmt-btn" data-format="sortLines" title="Sort Lines A-Z"></button>
                    <button class="fmt-btn" data-format="trimWhitespace" title="Trim Trailing Whitespace"></button>
                    <button class="fmt-btn" data-format="jumpToLine" title="Go to Line (Ctrl+G)"></button>
                </div>
            </div>

            <div id="searchOverlay" class="search-overlay">
                <div class="search-bar">
                    <input type="text" id="searchInput" class="search-input" placeholder="Search in preview..." autocomplete="off" />
                    <span id="searchCount" class="search-count"></span>
                    <button id="searchPrev" class="search-nav-btn" title="Previous (Shift+Enter)">&#9650;</button>
                    <button id="searchNext" class="search-nav-btn" title="Next (Enter)">&#9660;</button>
                    <button id="searchClose" class="search-close-btn" title="Close (Esc)">&times;</button>
                </div>
            </div>

            <div id="content">
                <div id="loadingIndicator" class="loading-indicator">Loading Markdown...</div>
                <div class="markdown-container" id="markdownContainer">
                    <aside id="tocPanel" class="toc-panel hidden" aria-label="Outline">
                        <div class="toc-header">
                            <span class="toc-title">Outline</span>
                            <button id="tocCloseButton" class="toc-close" title="Hide outline">x</button>
                        </div>
                        <div id="tocBody" class="toc-body"></div>
                    </aside>
                    <div class="editor-wrapper">
                        <div id="editorLineNumbers" class="editor-line-numbers" aria-hidden="true"></div>
                        <textarea id="markdownEditor" class="markdown-editor" spellcheck="false"></textarea>
                    </div>
                    <div id="markdownPreview" class="markdown-preview"></div>
                </div>
            </div>

            <div class="status-info" id="statusInfo"></div>
            <button id="scrollToTopBtn" class="scroll-to-top-btn" title="Scroll to top" aria-label="Scroll to top">
                <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                    <polyline points="18 15 12 9 6 15"></polyline>
                </svg>
            </button>

            <div id="lightboxOverlay" class="lightbox-overlay">
                <button id="lightboxClose" class="lightbox-close">&times;</button>
                <img id="lightboxImage" class="lightbox-image" />
            </div>

            <noscript>
                <div style="padding: 8px; margin-top: 10px; background: #fff3cd; border: 1px solid #ffeeba;">
                    JavaScript is disabled in this webview, so the Markdown preview cannot load.
                </div>
            </noscript>
            <script src="${scriptUri}"></script>
        </body>
        </html>`;
    }

    private resolveMarkdownImageTarget(rawSource: string, documentUri: vscode.Uri): { targetUri: vscode.Uri; suffix: string } | null {
        if (!rawSource || /^https?:\/\//i.test(rawSource) || /^data:/i.test(rawSource) || /^#/.test(rawSource)) {
            return null;
        }

        // Keep query/hash on final URL after converting the base file URI.
        const match = rawSource.match(/^([^?#]*)([?#].*)?$/);
        const sourcePath = (match?.[1] || '').trim();
        const suffix = match?.[2] || '';
        if (!sourcePath) {
            return null;
        }

        let decoded = sourcePath;
        try {
            decoded = decodeURIComponent(sourcePath);
        } catch {
            try {
                decoded = decodeURI(sourcePath);
            } catch {
                decoded = sourcePath;
            }
        }

        try {
            // Check file:// URI
            if (/^file:\/\/\/?/i.test(decoded)) {
                let filePath = decoded.replace(/^file:\/\/\/?/i, '');
                if (/^[a-zA-Z]:[/\\]/.test(filePath)) {
                    filePath = filePath.replace(/\//g, '\\');
                } else {
                    filePath = '/' + filePath;
                }
                return { targetUri: vscode.Uri.file(path.normalize(filePath)), suffix };
            }

            // Windows drive path: e.g. F:\... or F:/...
            if (/^[a-zA-Z]:[/\\]/.test(decoded)) {
                return { targetUri: vscode.Uri.file(path.normalize(decoded)), suffix };
            }

            // Workspace-relative path: e.g. /images/...
            const workspaceFolder = vscode.workspace.getWorkspaceFolder(documentUri)?.uri;
            if (/^[/\\]/.test(decoded)) {
                if (workspaceFolder) {
                    const rel = decoded.replace(/^[/\\]+/, '');
                    const absolute = path.join(workspaceFolder.fsPath, rel);
                    return { targetUri: vscode.Uri.file(absolute), suffix };
                }
                return { targetUri: vscode.Uri.file(path.normalize(decoded)), suffix };
            }

            // Relative path to document directory
            const absolute = path.resolve(path.dirname(documentUri.fsPath), decoded);
            return { targetUri: vscode.Uri.file(absolute), suffix };
        } catch {
            return null;
        }
    }

    private resolveMarkdownImageUri(rawSource: string, documentUri: vscode.Uri, webview: vscode.Webview): string | null {
        const target = this.resolveMarkdownImageTarget(rawSource, documentUri);
        if (!target) {
            return null;
        }
        try {
            return webview.asWebviewUri(target.targetUri).toString() + target.suffix;
        } catch {
            return null;
        }
    }
}
