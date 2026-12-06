'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const {parseAnalysis, digest, resolveSection, contains, projectGraph, overviewSources} = require('./analysis.cjs');
const {analysisHtml} = require('./webview.cjs');

async function safeUri(vscode, root, file) {
    if (root.scheme !== 'file') throw new Error('Нужна папка workspace с файловой системой (file:)');
    const base = await fs.realpath(root.fsPath);
    const target = await fs.realpath(path.resolve(base, file));
    const relative = path.relative(base, target);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new Error('Путь выходит за корень проекта: ' + file);
    if (!(await fs.stat(target)).isFile()) throw new Error('Не обычный файл: ' + file);
    return vscode.Uri.file(target);
}

async function createAnalysisSession(vscode, root, analysisUri) {
    async function load() {
        const data = parseAnalysis(await vscode.workspace.fs.readFile(analysisUri));
        const files = new Map();
        for (const entry of data.entries.filter(item => item.kind === 'file')) {
            try {
                const uri = await safeUri(vscode, root, entry.path);
                const logical = vscode.Uri.file(path.resolve(root.fsPath, entry.path));
                const existing = vscode.workspace.textDocuments?.find(document => [uri.toString(), logical.toString()].includes(document.uri.toString()));
                if (!existing) new TextDecoder('utf-8', {fatal: true}).decode(await vscode.workspace.fs.readFile(uri));
                const document = existing || await vscode.workspace.openTextDocument(uri);
                files.set(entry.path, {uri: document.uri, realUri: uri, document});
            } catch (error) { files.set(entry.path, {error: error.message}); }
        }
        return {data, files};
    }
    let {data, files} = await load();
    const panel = vscode.window.createWebviewPanel('agentAnalysis', data.title,
        {viewColumn: vscode.ViewColumn.Beside, preserveFocus: true}, {enableScripts: true, localResourceRoots: []});
    const decoration = vscode.window.createTextEditorDecorationType({
        backgroundColor: new vscode.ThemeColor('editor.findMatchHighlightBackground'),
        border: '1px solid', borderColor: new vscode.ThemeColor('editor.findMatchHighlightBorder')
    });
    let route = {kind: 'overview'};
    let activeNode = null;
    let programOpen = false;
    let activeProgram = null;
    let bound;
    let revision = 0;
    let epoch = 0;
    let hoverEpoch;
    let manualEpoch;
    let reloadId = 0;
    let disposed = false;
    let highlighted;
    let loadError = '';
    let actionError = '';
    let detailLocked = false;
    let column = vscode.window.activeTextEditor?.viewColumn || vscode.ViewColumn.One;
    const history = [];
    const expanded = new Map();
    const openGroups = () => {
        if (!expanded.has(route.id)) expanded.set(route.id, new Set());
        return expanded.get(route.id);
    };
    const subscriptions = [];
    const section = () => data.sections.find(item => item.id === route.id);
    // Locked manual navigation and section changes start with folded groups.
    const foldSection = () => {
        if (route.kind === 'section') openGroups().clear();
    };
    const clear = () => {
        highlighted?.setDecorations(decoration, []);
        highlighted = undefined;
    };
    function highlight(editor, binding) {
        const range = new vscode.Range(binding.start.line, binding.start.character, binding.end.line, binding.end.character);
        clear();
        editor.setDecorations(decoration, [range]);
        highlighted = editor;
        return range;
    }
    function rebind() {
        bound = undefined;
        const selected = route.kind === 'section' && section();
        if (!selected) return;
        const file = files.get(selected.file);
        bound = file?.document ? resolveSection(file.document.getText(), selected)
            : {...selected, bindingError: file?.error || 'Файл недоступен', nodes: selected.nodes.map(node => ({...node, bindingError: file?.error || 'Файл недоступен'})),
                groups: selected.groups?.map(group => ({...group, bindingError: file?.error || 'Файл недоступен'}))};
    }
    const programBlocks = () => Array.isArray(data.pseudocode) ? data.pseudocode : [];
    function bindSource(source) {
        const file = files.get(source.file);
        return file?.document ? resolveSection(file.document.getText(), {range: source.range, nodes: []})
            : {bindingError: file?.error || 'Файл недоступен'};
    }
    function send(fromEditor = false) {
        if (disposed) return;
        revision++;
        const overviewCode = Object.fromEntries(data.overview.nodes.map(node => [node.id, overviewSources(data, node).map(source => {
            const {binding, bindingError} = bindSource(source);
            return {...source, binding, bindingError};
        })]));
        const programErrors = programOpen ? Object.fromEntries(programBlocks().flatMap(block => {
            const {bindingError} = bindSource(block);
            return bindingError ? [[block.id, bindingError]] : [];
        })) : undefined;
        panel.webview.postMessage({type: 'analysis-state', revision, data, route, bound, activeNode, detailLocked, fromEditor, overviewCode,
            programOpen, activeProgram, programErrors,
            graph: bound?.layout === 'graph' ? projectGraph(bound, openGroups()) : undefined, expanded: bound ? [...openGroups()] : [],
            canBack: history.length > 0, loadError, actionError,
            freshness: Object.fromEntries(data.entries.filter(item => item.kind === 'file').map(entry => {
                const file = files.get(entry.path);
                return [entry.path, file?.document ? (digest(file.document.getText()) === entry.sha256 ? 'same' : 'changed') : 'unavailable'];
            }))});
    }
    function navigate(next, remember = true) {
        ++epoch;
        clear();
        if (remember) history.push({...route, activeNode});
        route = next;
        programOpen = false; activeProgram = null;
        activeNode = next.activeNode || null;
        actionError = '';
        rebind();
        if (detailLocked) foldSection();
        send();
    }
    function follow(editor, selections = editor?.selections || [editor?.selection], fromEditor = true) {
        if (!editor || disposed || (activeProgram && manualEpoch === epoch)) return;
        ++epoch;
        clear();
        activeNode = null; activeProgram = null;
        const selection = selections.length === 1 && selections[0];
        const matches = [];
        if (selection?.start && selection?.end && route.kind === 'overview' && programOpen) {
            for (const block of programBlocks()) {
                const file = files.get(block.file);
                if (file?.uri?.toString() !== editor.document.uri.toString()) continue;
                const {binding} = bindSource(block);
                if (binding && contains(binding, selection)) matches.push({id: block.id, binding});
            }
            if (matches.length === 1) {
                activeProgram = matches[0].id;
                column = editor.viewColumn || column;
                highlight(editor, matches[0].binding);
            }
        }
        if (selection?.start && selection?.end && route.kind === 'overview' && !programOpen) {
            const nodes = data.overview.nodes.flatMap(node => {
                for (const source of overviewSources(data, node)) {
                    const file = files.get(source.file);
                    if (!file?.document || file.uri.toString() !== editor.document.uri.toString()) continue;
                    const resolved = resolveSection(editor.document.getText(), {...source, nodes: []});
                    if (resolved.binding && contains(resolved.binding, selection)) return [{id: node.id, binding: resolved.binding}];
                }
                return [];
            });
            if (nodes.length === 1) {
                activeNode = nodes[0].id;
                column = editor.viewColumn || column;
                highlight(editor, nodes[0].binding);
            }
        }
        if (selection?.start && selection?.end && route.kind === 'section') {
            for (const candidate of data.sections) {
                const file = files.get(candidate.file);
                if (!file?.document || file.uri.toString() !== editor.document.uri.toString()) continue;
                const resolved = resolveSection(editor.document.getText(), candidate);
                if (resolved.binding && contains(resolved.binding, selection)) matches.push(resolved);
            }
            let selected = matches.find(item => route.kind === 'section' && item.id === route.id);
            if (!selected && matches.length === 1) selected = matches[0];
            if (selected) {
                const switching = route.kind !== 'section' || route.id !== selected.id;
                if (switching) history.push({...route});
                route = {kind: 'section', id: selected.id};
                bound = selected;
                if (switching && detailLocked) foldSection();
                column = editor.viewColumn || column;
                const nodes = bound.nodes.filter(node => node.binding && contains(node.binding, selection));
                if (nodes.length === 1) {
                    activeNode = nodes[0].id;
                } else {
                    const groups = (bound.groups || []).filter(group => group.id && group.binding && contains(group.binding, selection)
                        && (!nodes.length || !openGroups().has(group.id) && nodes.every(node => group.nodes.includes(node.id))));
                    if (groups.length === 1) activeNode = groups[0].id;
                }
                const group = (bound.groups || []).find(item => item.id && !openGroups().has(item.id)
                    && (item.id === activeNode || item.nodes.includes(activeNode)));
                const target = group || bound.nodes.find(node => node.id === activeNode)
                    || (bound.groups || []).find(item => item.id === activeNode);
                if (target?.binding) highlight(editor, target.binding);
            }
        }
        send(fromEditor);
    }
    async function revealSource(source, hover = false, selected, nodeId) {
        if (hover) return showSource(source, hover, selected, nodeId);
        const current = epoch;
        manualEpoch = current;
        try { await showSource(source, hover, selected, nodeId); }
        finally { if (manualEpoch === current) manualEpoch = undefined; }
    }
    async function showSource(source, hover, selected, nodeId) {
        const current = epoch;
        const filePath = source.file;
        const file = files.get(filePath);
        if (!file?.document) throw new Error(file?.error || 'Файл недоступен');
        // Recheck confinement immediately before acting; never trust a path sent by the panel.
        const uri = await safeUri(vscode, root, filePath);
        if (disposed || current !== epoch) return;
        if (uri.toString() !== file.realUri.toString()) throw new Error('Назначение ссылки изменилось; перезагрузите анализ');
        if (file.document.isClosed) {
            file.document = await vscode.workspace.openTextDocument(file.uri);
            if (disposed || current !== epoch) return;
            rebind();
        }
        const document = file.document;
        const version = document.version;
        const resolvedSection = resolveSection(document.getText(), selected || {range: source.range, nodes: []});
        const target = selected ? [...resolvedSection.nodes, ...(resolvedSection.groups || [])].find(item => item.id === nodeId) : resolvedSection;
        const resolved = target?.binding;
        if (!resolved) throw new Error(target?.bindingError || 'Неоднозначный диапазон кода');
        let editor = vscode.window.visibleTextEditors.find(item => item.document === document && item.viewColumn === column);
        if (!hover) editor = await vscode.window.showTextDocument(document, {viewColumn: column, preserveFocus: true, preview: false});
        if (disposed || current !== epoch || document !== file.document || version !== document.version || !editor) return;
        const range = highlight(editor, resolved);
        if (!hover) editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    }
    const reveal = (node, callee = false, hover = false) => callee
        ? revealSource(node.callee, hover)
        : revealSource({file: section().file}, hover, section(), node.id);
    subscriptions.push(panel.webview.onDidReceiveMessage(async message => {
        if (disposed || !message || typeof message !== 'object') return;
        if (message.type === 'ready') return send();
        if (message.revision !== revision) return;
        if (manualEpoch === epoch && ['hover', 'overview-hover'].includes(message.type)) return;
        let actionEpoch = epoch;
        try {
            if (message.type === 'reload') {
                const id = ++reloadId;
                try {
                    const next = await load();
                    if (disposed || id !== reloadId) return;
                    ++epoch; clear();
                    data = next.data; files = next.files; loadError = ''; actionError = '';
                    history.length = 0; expanded.clear();
                    if (route.kind === 'section' && !section()) route = {kind: 'overview'};
                    if (route.kind === 'path' && !data.entries.some(entry => entry.path === route.id)) route = {kind: 'overview'};
                    activeNode = null; activeProgram = null;
                    programOpen = programOpen && programBlocks().length > 0;
                    panel.title = data.title;
                    rebind(); send();
                } catch (error) {
                    if (!disposed && id === reloadId) { loadError = 'Новая версия не загружена: ' + error.message; send(); }
                }
                return;
            }
            if (message.type === 'overview') return navigate({kind: 'overview'});
            if (message.type === 'back') {
                const previous = history.pop();
                if (previous) navigate(previous, false);
                return;
            }
            if (message.type === 'path' && data.entries.some(entry => entry.path === message.id)) return navigate({kind: 'path', id: message.id});
            if (message.type === 'section' && data.sections.some(item => item.id === message.id)) return navigate({kind: 'section', id: message.id});
            if (message.type === 'clear') {
                if (hoverEpoch === epoch) { ++epoch; clear(); }
                return;
            }
            if (route.kind === 'overview' && ['program-open', 'program-close'].includes(message.type) && programBlocks().length) {
                ++epoch; clear(); actionError = '';
                programOpen = message.type === 'program-open';
                activeProgram = null; activeNode = null;
                if (programOpen && vscode.window.activeTextEditor) return follow(vscode.window.activeTextEditor, undefined, false);
                return send();
            }
            if (route.kind === 'overview' && programOpen && message.type === 'program-reveal') {
                const block = programBlocks().find(item => item.id === message.id);
                if (!block) return;
                ++epoch; clear(); actionEpoch = epoch; actionError = '';
                activeNode = null; activeProgram = block.id;
                await revealSource(block);
                if (!disposed && actionEpoch === epoch) send();
                return;
            }
            if (message.type === 'lock-detail') { detailLocked = !detailLocked; return send(); }
            if (message.type === 'expand-active') {
                if (route.kind === 'overview') {
                    const node = data.overview.nodes.find(item => item.id === activeNode);
                    if (node?.target.section) return navigate({kind: 'section', id: node.target.section});
                    return;
                }
                const owner = (bound?.groups || []).find(group => group.id && (group.id === activeNode || group.nodes.includes(activeNode)));
                if (!owner) return;
                openGroups().add(owner.id);
                return send();
            }
            if (route.kind === 'overview' && message.type === 'overview-select') {
                if (!data.overview.nodes.some(node => node.id === message.id)) return;
                ++epoch; clear();
                activeNode = message.id; activeProgram = null;
                return send();
            }
            if (route.kind === 'overview' && ['overview-inspect', 'overview-hover', 'overview-reveal'].includes(message.type)) {
                if (programOpen && message.type === 'overview-hover') return;
                activeProgram = null;
                const node = data.overview.nodes.find(item => item.id === message.id);
                if (!node) return;
                const sources = overviewSources(data, node);
                const index = message.source === undefined ? (sources.length === 1 ? 0 : undefined) : message.source;
                if (message.type !== 'overview-inspect' && (!Number.isInteger(index) || !sources[index])) return;
                ++epoch; clear(); actionEpoch = epoch; actionError = '';
                if (message.type === 'overview-hover') hoverEpoch = epoch;
                if (message.type === 'overview-inspect') { activeNode = node.id; send(); }
                if (Number.isInteger(index) && sources[index]) await revealSource(sources[index], message.type === 'overview-hover');
                if (!disposed && actionEpoch === epoch && message.type !== 'overview-hover') send();
                return;
            }
            if (message.type === 'path-reveal' && route.kind === 'path' && data.entries.some(item => item.path === route.id && item.kind === 'file')) {
                ++epoch; actionEpoch = epoch; actionError = '';
                await revealSource({file: route.id});
                if (!disposed && actionEpoch === epoch) send();
                return;
            }
            if (route.kind !== 'section') return;
            if (message.type === 'reveal-section') {
                ++epoch; actionEpoch = epoch; actionError = '';
                await revealSource(section());
                if (!disposed && actionEpoch === epoch) send();
                return;
            }
            if (['toggle-group', 'expand-all', 'collapse-all'].includes(message.type) && bound.layout === 'graph') {
                const groups = (bound.groups || []).filter(group => group.id);
                const group = groups.find(item => item.id === message.id);
                if (message.type === 'toggle-group' && !group) return;
                ++epoch; clear();
                if (message.type === 'expand-all') groups.forEach(item => openGroups().add(item.id));
                else if (message.type === 'collapse-all') openGroups().clear();
                else if (openGroups().has(group.id)) openGroups().delete(group.id);
                else openGroups().add(group.id);
                const owner = groups.find(item => !openGroups().has(item.id) && item.nodes.includes(activeNode));
                if (owner) activeNode = owner.id;
                send(); return;
            }
            const node = [...(bound?.nodes || []), ...(bound?.groups || []).filter(group => group.id)].find(item => item.id === message.id);
            if (!node) return;
            if (message.type === 'callee' && node.callee?.section) return navigate({kind: 'section', id: node.callee.section});
            if (!['inspect', 'reveal', 'hover', 'callee-code'].includes(message.type)) return;
            if (message.type === 'inspect') { ++epoch; clear(); activeNode = node.id; return send(); }
            ++epoch;
            if (message.type === 'hover') hoverEpoch = epoch;
            else activeNode = node.id;
            actionEpoch = epoch;
            actionError = '';
            await reveal(node, message.type === 'callee-code', message.type === 'hover');
            if (!disposed && actionEpoch === epoch && message.type !== 'hover') send();
        } catch (error) {
            if (!disposed && actionEpoch === epoch) {
                clear();
                if (message.type === 'program-reveal') activeProgram = null;
                if (!['hover', 'overview-hover'].includes(message.type)) { actionError = error.message; send(); }
            }
        }
    }));
    subscriptions.push(vscode.workspace.onDidOpenTextDocument(document => {
        let replaced = false;
        for (const file of files.values()) {
            if (file.document && file.document !== document && file.uri.toString() === document.uri.toString()) {
                file.document = document;
                replaced = true;
            }
        }
        // Opening can be part of a reveal, so refresh without cancelling that command.
        if (replaced) { rebind(); send(); }
    }));
    subscriptions.push(vscode.workspace.onDidChangeTextDocument(event => {
        const file = [...files.values()].find(file => file.uri?.toString() === event.document.uri.toString());
        if (!file) return;
        file.document = event.document;
        ++epoch; clear(); activeNode = null; activeProgram = null;
        rebind(); send();
    }));
    subscriptions.push(vscode.window.onDidChangeTextEditorSelection(event => follow(event.textEditor, event.selections)));
    subscriptions.push(vscode.window.onDidChangeActiveTextEditor(editor => follow(editor)));
    const session = {panel, dispose() {
        if (disposed) return;
        disposed = true; ++epoch; ++reloadId;
        clear(); subscriptions.forEach(item => item.dispose()); decoration.dispose(); panel.dispose();
    }};
    subscriptions.push(panel.onDidDispose(() => session.dispose()));
    panel.webview.html = analysisHtml();
    return session;
}

module.exports = {createAnalysisSession, safeUri};
