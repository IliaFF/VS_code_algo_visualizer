'use strict';

// Optional browser regression: node test/browser-viewport.cjs (requires google-chrome).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const {analysisHtml} = require('../webview.cjs');
const {parseAnalysis, resolveSection, projectGraph} = require('../analysis.cjs');
const root = path.join(__dirname, '..');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'algo-viewport-regression-'));
const data = parseAnalysis(fs.readFileSync(path.join(root, 'examples/analysis-contract/analysis.json')));
const [, blankNode] = data.sections[0].nodes.filter(node => node.detail);
delete data.sections[0].nodes[0].pseudocode;
blankNode.pseudocode = '  \n';
const bound = resolveSection(fs.readFileSync(path.join(root, 'examples/analysis-contract/algorithm.cjs'), 'utf8'), data.sections[0]);
const expanded = bound.groups.map(group => group.id);
const model = {type: 'analysis-state', data, bound, graph: projectGraph(bound, new Set(expanded)), expanded,
    route: {kind: 'section', id: bound.id}, activeNode: null, revision: 1,
    freshness: {'algorithm.cjs': 'same'}, loadError: '', actionError: '', canBack: false};
const json = value => JSON.stringify(value).replaceAll('<', '\\u003c');
const driver = `
window.addEventListener('load', async () => {
    const report = {ok: false, checks: 0};
    const check = (condition, message) => { if (!condition) throw Error(message); report.checks++; };
    const wait = () => new Promise(resolve => setTimeout(resolve, 40));
    const send = async state => { window.postMessage(state, '*'); await wait(); };
    const verify = phase => {
        const frame = document.querySelector('.graph-viewport');
        check(frame?.style.width === '450px' && frame.style.height === '360px', phase + ': manual frame size survives');
        check(Math.abs(frame.offsetWidth - Math.min(450, frame.parentElement.clientWidth)) <= 2, phase + ': rendered width');
        check(frame.offsetHeight === 360, phase + ': rendered height');
    };
    try {
        await wait();
        const viewport = document.querySelector('.graph-viewport');
        check(getComputedStyle(viewport).resize === 'both', 'native resize enabled');
        viewport.style.width = '450px'; viewport.style.height = '360px';
        await wait();
        const unfold = () => document.querySelector('[data-action="expand-active"]');
        check(unfold()?.disabled === true, 'unfolding details needs an active node inside a folded block');
        const lock = () => document.querySelector('[data-action="lock-detail"]');
        check(lock()?.getAttribute('aria-pressed') === 'false', 'detail lock starts off');
        lock().click(); await wait();
        check(window.browserMessages.some(message => message.type === 'lock-detail'), 'detail lock asks the host');
        await send({...browserState, detailLocked: true});
        check(lock()?.getAttribute('aria-pressed') === 'true', 'locked state is visible');
        await send(browserState);
        check(lock()?.getAttribute('aria-pressed') === 'false', 'unlocked state is visible');
        await send({...browserState, graph: foldedGraph, expanded: [], activeNode: childNode, detailLocked: true});
        check(document.querySelector('.analysis-node.selected')?.dataset.node === childGroup, 'locked detail highlights the collapsed block');
        await send({...browserState, graph: foldedGraph, expanded: [], activeNode: null, detailLocked: true});
        check(unfold()?.disabled === true, 'clearing selection disables unfolding without a layout change');
        const foldedViewport = document.querySelector('.graph-viewport');
        const foldedCard = foldedViewport.querySelector('[data-node="' + childGroup + '"]');
        const inFrame = () => {
            const card = foldedCard.getBoundingClientRect(), frame = foldedViewport.getBoundingClientRect();
            return card.right > frame.left && card.left < frame.right && card.bottom > frame.top && card.top < frame.bottom;
        };
        foldedViewport.scrollLeft = foldedViewport.scrollWidth;
        foldedViewport.scrollTop = foldedViewport.scrollHeight;
        check(!inFrame(), 'the folded block starts outside the viewport');
        await send({...browserState, graph: foldedGraph, expanded: [], activeNode: childNode, detailLocked: true});
        check(inFrame(), 'the camera reveals the selected folded block');
        check(foldedViewport.contains(foldedCard) && !foldedViewport.querySelector('[data-node="' + childNode + '"]'), 'the camera does not unfold the block');
        check(unfold()?.disabled === false, 'a folded block with the active node can be unfolded by the button');
        unfold().click(); await wait();
        check(window.browserMessages.some(message => message.type === 'expand-active'), 'the unfolding button asks the host');
        const overviewData = {...browserState.data, overview: {edges: [
            {from: 'overview-a', to: 'overview-b', label: 'Первый вызов'},
            {from: 'overview-a', to: 'overview-b', label: 'Второй вызов'},
            {from: 'overview-b', to: 'overview-a', label: 'Входящий вызов'},
            {from: 'overview-a', to: 'overview-a', label: 'Своя петля'}], nodes: [
            {id: 'overview-a', title: 'A', summary: 'a', row: 0, column: 0, target: {section: browserState.bound.id}},
            {id: 'overview-b', title: 'B', summary: 'b', row: 1, column: 1, target: {path: browserState.bound.file}}]}};
        await send({...browserState, data: overviewData, bound: null, graph: null, route: {kind: 'overview'}, activeNode: 'overview-a'});
        check([...document.querySelectorAll('.analysis-node.selected')].map(card => card.dataset.node).join(',') === 'overview-a', 'the overview selects only its active card');
        check(unfold()?.disabled === false, 'the selected overview card can open details');
        const links = document.querySelector('.overview-links');
        check([...links.querySelectorAll('h4')].map(heading => heading.textContent).join(',') === 'Входящие,Исходящие,Петли', 'overview lists directions separately');
        check([...links.querySelectorAll('li')].map(row => row.textContent).join(',') === 'BВходящий вызов,BПервый вызов,BВторой вызов,Своя петля', 'parallel labels and one self-loop');
        const neighbor = links.querySelector('button');
        neighbor.focus();
        await send({...browserState, data: overviewData, bound: null, graph: null, route: {kind: 'overview'}, activeNode: 'overview-a'});
        check(document.activeElement === neighbor, 'unchanged selection preserves focus');
        neighbor.click();
        check(window.browserMessages.at(-1).type === 'overview-select' && window.browserMessages.at(-1).id === 'overview-b', 'link requests selection instead of opening code');
        await send({...browserState, data: overviewData, bound: null, graph: null, route: {kind: 'overview'}, activeNode: 'overview-b'});
        check(document.activeElement.closest('.overview-card')?.dataset.node === 'overview-b', 'link transfers focus to the neighboring card');
        const neighborBox = document.activeElement.closest('.overview-card').getBoundingClientRect();
        const graphBox = document.querySelector('.graph-viewport').getBoundingClientRect();
        check(neighborBox.right > graphBox.left && neighborBox.left < graphBox.right && neighborBox.bottom > graphBox.top && neighborBox.top < graphBox.bottom, 'neighbor is in frame');
        await send({...browserState, data: overviewData, bound: null, graph: null, route: {kind: 'overview'}, activeNode: null});
        check(unfold()?.disabled === true, 'unselected overview disables details without changing layout');
        await send({...browserState, data: overviewData, bound: null, graph: null, route: {kind: 'overview'}, activeNode: 'overview-a'});
        check(unfold()?.disabled === false, 'cursor selection enables overview details without changing layout');
        const detailButton = id => document.querySelector('[data-node="' + id + '"] .card-detail-toggle');
        const openDetails = () => [...document.querySelectorAll('.card-detail-toggle[aria-expanded="true"]')];
        const toggleDetail = id => {
            const control = detailButton(id);
            control.focus(); control.click();
            check(document.activeElement === control, 'inline toggle keeps keyboard focus');
        };
        const legend = document.querySelector('.graph-legend');
        check(!legend.open, 'legend is collapsed by default');
        const fit = [...document.querySelectorAll('.graph-tools button')].find(item => item.textContent === 'Вписать');
        const overviewViewport = document.querySelector('.graph-viewport');
        overviewViewport.style.width = '280px';
        await wait(); fit.click(); await wait();
        const fitBox = overviewViewport.getBoundingClientRect();
        check([...overviewViewport.querySelectorAll('.overview-card, .edge-label')].every(item => {
            const r = item.getBoundingClientRect();
            return r.left >= fitBox.left && r.right <= fitBox.right && r.top >= fitBox.top && r.bottom <= fitBox.bottom;
        }), 'fit frames all cards and edge labels');
        check(!!overviewViewport.querySelector('.overview-compact') && getComputedStyle(overviewViewport.querySelector('.overview-summary')).display === 'none', 'fit simplifies overview summaries at low scale');
        check(overviewViewport.querySelector('.overview-card.selected')?.dataset.node === 'overview-a', 'fit retains selection');
        const query = document.querySelector('#map-query');
        const search = q => { query.value = q; query.dispatchEvent(new Event('input')); return [...document.querySelectorAll('.map-results button')]; };
        check(search('a')[0]?.dataset.id === 'overview-a', 'search matches title case-insensitively');
        check(search(browserState.bound.file).length === 2, 'search matches file targets and section paths');
        check(search('Второй вызов').map(item => item.dataset.id).join() === 'overview-b', 'search matches edge label and selects its destination');
        query.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true}));
        check(window.browserMessages.at(-1).type === 'overview-select' && window.browserMessages.at(-1).id === 'overview-b', 'Enter requests the first search result');
        await send({...browserState, data: overviewData, bound: null, graph: null, route: {kind: 'overview'}, activeNode: 'overview-b'});
        check(document.activeElement.closest('.overview-card')?.dataset.node === 'overview-b' && links.textContent.includes('Второй вызов'), 'search focuses the result and updates its links');
        check(search('ничего нет').length === 0 && document.querySelector('.map-search-status').textContent === 'Совпадений нет', 'search has an empty state');
        overviewViewport.style.width = '450px';
        document.querySelector('[aria-label="Сбросить масштаб до 100%"]').click();
        toggleDetail('overview-a');
        check(openDetails().length === 1 && openDetails()[0] === detailButton('overview-a'), 'overview opens one card in place');
        check(detailButton('overview-a').nextElementSibling.textContent.includes('Первый вызов'), 'inline overview details include links');
        toggleDetail('overview-b');
        check(openDetails().length === 1 && openDetails()[0] === detailButton('overview-b'), 'the next overview card closes the previous one');
        toggleDetail('overview-b');
        check(!openDetails().length, 'repeat press closes overview details');
        await send(browserState);
        const explained = browserState.graph.nodes.find(node => node.detail);
        check(!document.querySelector('.pseudocode'), 'closed cards do not show pseudocode');
        toggleDetail(explained.id);
        const body = detailButton(explained.id).nextElementSibling;
        check(body.firstElementChild.textContent === explained.detail, 'algorithm shows the authored explanation in the card');
        const pseudocode = body.querySelector('.pseudocode');
        check(pseudocode?.previousElementSibling.textContent === 'Псевдокод' && pseudocode.previousElementSibling.previousElementSibling === body.firstElementChild, 'pseudocode follows the explanation');
        check(pseudocode.textContent === explained.pseudocode && getComputedStyle(pseudocode).whiteSpace === 'pre-wrap', 'pseudocode preserves lines and indentation');
        check(openDetails().length === 1 && document.querySelector('#analysis-detail').hidden, 'algorithm details stay in the graph');
        await send({...browserState, actionError: 'refresh the same graph'});
        check(openDetails()[0] === detailButton(explained.id) && document.activeElement === openDetails()[0], 'graph redraw retains open detail and focus');
        toggleDetail(explained.id);
        for (const empty of [browserState.graph.nodes.find(node => node.pseudocode === undefined), browserState.graph.nodes.find(node => node.pseudocode && !node.pseudocode.trim())]) {
            toggleDetail(empty.id);
            check(!detailButton(empty.id).nextElementSibling.textContent.includes('Псевдокод'), 'missing or blank pseudocode has no heading');
            toggleDetail(empty.id);
        }
        await send({...browserState, graph: foldedGraph, expanded: []});
        toggleDetail(childGroup);
        check(openDetails().length === 1 && !detailButton(childNode) && document.querySelector('[data-node="' + childGroup + '"] [data-action="toggle-group"]').getAttribute('aria-expanded') === 'false', 'details do not unfold a collapsed group');
        toggleDetail(childGroup);
        await send(browserState);
        await send({...browserState, activeNode: browserState.graph.nodes[0].id}); verify('node selection');
        await send({...browserState, graph: foldedGraph, expanded: []}); verify('fold');
        await send(browserState); verify('unfold');
        const fits = () => [...document.querySelectorAll('.edge-label')].map(label => {
            const body = label.querySelector('.edge-label-body');
            const outer = label.getBoundingClientRect(), inner = body.getBoundingClientRect();
            check(inner.width <= outer.width + .5 && inner.height <= outer.height + .5, 'edge label fits its box: ' + body.textContent);
            return inner.height;
        });
        const plainHeights = fits();
        check(plainHeights.every(height => height <= 22), 'short edge labels stay on one line');
        const longGraph = {...browserState.graph, edges: browserState.graph.edges.map((edge, index) => index ? edge : {...edge, label: 'Очень длинная подпись условия перехода'})};
        await send({...browserState, graph: longGraph});
        const longHeights = fits();
        check(longHeights.some(height => height > 22), 'a long edge label wraps instead of shrinking to a column');
        const zoomOut = document.querySelector('[aria-label="Уменьшить граф"]');
        zoomOut.click(); zoomOut.click(); zoomOut.click();
        await send({...browserState, graph: longGraph, actionError: 'redraw at 70%'});
        fits();
        const resetZoom = document.querySelector('[aria-label="Сбросить масштаб до 100%"]');
        resetZoom.click();
        document.querySelector('[aria-label="Увеличить граф"]').click();
        await send({...browserState, graph: longGraph, actionError: 'redraw at 110%'});
        fits();
        document.querySelector('[aria-label="Сбросить масштаб до 100%"]').click();
        await send(browserState); verify('unfold');
        await send({...browserState, actionError: 'Test rerender'}); verify('status update');
        const frame = document.querySelector('.graph-viewport');
        const inner = frame.getBoundingClientRect();
        const canvasBox = () => document.querySelector('.graph-canvas').getBoundingClientRect();
        check(frame.scrollWidth >= frame.clientWidth * 2, 'free space exists left and right');
        check(frame.scrollHeight >= frame.clientHeight * 2, 'free space exists top and bottom');
        frame.scrollLeft = 0; frame.scrollTop = 0; await wait();
        check(canvasBox().left - inner.left >= frame.clientWidth - 2, 'empty space on the left');
        check(canvasBox().top - inner.top >= frame.clientHeight - 2, 'empty space on the top');
        frame.scrollLeft = frame.scrollWidth; frame.scrollTop = frame.scrollHeight; await wait();
        check(inner.left + frame.clientWidth - canvasBox().right >= frame.clientWidth - 2, 'empty space on the right');
        check(inner.top + frame.clientHeight - canvasBox().bottom >= frame.clientHeight - 2, 'empty space on the bottom');
        frame.style.width = '300px'; frame.style.height = '240px';
        window.dispatchEvent(new Event('mouseup')); await wait();
        const shrunk = document.querySelector('.graph-viewport');
        check(Math.abs(shrunk.scrollWidth - (Math.ceil(canvasBox().width) + 2 * shrunk.offsetWidth)) < 3, 'free space follows viewport resize');
        check(Math.abs(shrunk.scrollHeight - (Math.ceil(canvasBox().height) + 2 * shrunk.offsetHeight)) < 3, 'vertical free space follows viewport resize');
        shrunk.style.width = '450px'; shrunk.style.height = '360px';
        window.dispatchEvent(new Event('mouseup')); await wait();
        frame.scrollLeft = (frame.scrollWidth - frame.clientWidth) / 2; frame.scrollTop = (frame.scrollHeight - frame.clientHeight) / 2; await wait();
        const kept = frame.scrollLeft, keptTop = frame.scrollTop;
        await send({...browserState, actionError: 'Test rerender'});
        const redrawn = document.querySelector('.graph-viewport');
        check(Math.abs(redrawn.scrollLeft - kept) <= 1 && Math.abs(redrawn.scrollTop - keptTop) <= 1, 'pan position survives rerender');
        const scaleBefore = Number(document.querySelector('.graph-canvas').dataset.scale);
        const leftBefore = document.querySelector('.graph-canvas').getBoundingClientRect().left;
        const box = redrawn.getBoundingClientRect();
        const cursor = {x: box.left + redrawn.clientWidth / 2, y: box.top + redrawn.clientHeight / 2};
        redrawn.dispatchEvent(new WheelEvent('wheel', {deltaY: -100, ctrlKey: true, clientX: cursor.x, clientY: cursor.y, bubbles: true, cancelable: true}));
        await wait();
        const scaleAfter = Number(document.querySelector('.graph-canvas').dataset.scale);
        const leftAfter = document.querySelector('.graph-canvas').getBoundingClientRect().left;
        check(scaleAfter > scaleBefore, 'ctrl+wheel zooms in');
        check(Math.abs((cursor.x - leftBefore) / scaleBefore - (cursor.x - leftAfter) / scaleAfter) <= 2, 'zoom keeps the point under the cursor');
        await send({...browserState, route: {kind: 'overview'}, bound: null, graph: null}); verify('overview');
        await send({...browserState, route: {kind: 'path', id: browserState.bound.file}});
        check(!document.querySelector('.graph-viewport'), 'file route has no graph');
        await send({...browserState, canBack: true}); verify('return from file');
        await send({...browserState, revision: 2, data: {...browserState.data, summary: 'Reloaded analysis'}}); verify('reload');
        window.dispatchEvent(new Event('resize')); await wait(); verify('window resize');
        await send({...browserState, bound: {...browserState.bound, id: 'other'}, route: {kind: 'section', id: 'other'}}); verify('other graph');
        await send(browserState); verify('back');
        const programText = ['Если есть результат:', '  Верни <результат>.'].join(String.fromCharCode(10));
        const programState = {...browserState, route: {kind: 'overview'}, bound: null, graph: null};
        await send({...programState, data: {...programState.data, pseudocode: programText}});
        const program = document.querySelector('.program-pseudocode');
        const control = program?.querySelector('summary');
        check(!program?.open && control?.textContent === 'Псевдокод программы', 'program pseudocode starts collapsed in overview');
        control.click();
        const text = program.querySelector('p');
        check(program.open && text.textContent === programText && !text.children.length, 'program pseudocode opens as plain text');
        check(getComputedStyle(text).whiteSpace === 'pre-wrap', 'program pseudocode preserves lines and indentation');
        control.click();
        check(!program.open, 'program pseudocode closes');
        for (const empty of [undefined, '  ']) {
            const data = {...programState.data, pseudocode: empty};
            await send({...programState, data});
            check(!document.querySelector('.program-pseudocode'), 'missing or blank program pseudocode has no control');
        }
        const blocks = [
            {id: 'main', file: 'main.cjs', text: programText},
            {id: 'result', file: 'main.cjs', text: 'Верни результат.', blankLines: 2},
            {id: 'helper', file: 'helper.cjs', text: 'Проверь значение.'},
            {id: 'missing', file: 'helper.cjs', text: 'Недоступный участок.'}
        ];
        const linkedState = {...programState, data: {...programState.data, pseudocode: blocks}, programOpen: false};
        await send(linkedState);
        const summary = document.querySelector('.program-pseudocode summary');
        summary.focus();
        summary.click();
        check(window.browserMessages.at(-1).type === 'program-open', 'opening the linked view informs the host');
        const opened = {...linkedState, programOpen: true, programErrors: {missing: 'Нет якоря'}};
        await send(opened);
        const view = document.querySelector('.program-pseudocode');
        check(view.open && document.activeElement === view.querySelector('summary'), 'opening keeps focus on its summary');
        check([...view.querySelectorAll('h3')].map(heading => heading.textContent).join(',') === 'main.cjs,helper.cjs', 'file headings preserve source order');
        const [main, result, helper, missing] = view.querySelectorAll('.program-block');
        check(main.textContent === programText && !main.children.length, 'linked code is rendered as plain text with indentation');
        check(getComputedStyle(main).whiteSpace === 'pre-wrap', 'linked code retains whitespace');
        const gap = result.getBoundingClientRect().top - main.getBoundingClientRect().bottom;
        check(Math.abs(gap - 2 * parseFloat(getComputedStyle(result).lineHeight)) < 1, 'two blank lines retain their precise height');
        check(missing.disabled && view.querySelector('#' + missing.getAttribute('aria-describedby'))?.textContent === 'Нет якоря', 'an invalid binding leaves readable text and a warning');
        main.focus();
        main.click();
        check(window.browserMessages.at(-1).type === 'program-reveal' && window.browserMessages.at(-1).id === 'main', 'choosing a block asks the host to reveal its range');
        let scrolled = false;
        helper.scrollIntoView = ({block}) => { scrolled = block === 'nearest'; };
        await send({...opened, activeProgram: 'helper', fromEditor: true});
        check(helper.getAttribute('aria-pressed') === 'true' && main.getAttribute('aria-pressed') === 'false', 'editor selection highlights only the matching block');
        check(scrolled && document.activeElement === main, 'following the editor scrolls without stealing focus');
        await send({...opened, activeProgram: null, fromEditor: true});
        check(!view.querySelector('[aria-pressed="true"]'), 'an unmatched source selection clears the pseudocode marker');
        view.querySelector('summary').click();
        check(window.browserMessages.at(-1).type === 'program-close', 'closing the linked view informs the host');
        await send(linkedState);
        check(!document.querySelector('.program-pseudocode').open, 'the host closes the linked view');
        report.ok = true;
    } catch (error) { report.error = error.message; }
    const output = document.createElement('pre'); output.id = 'viewport-report';
    output.textContent = JSON.stringify(report); document.body.append(output);
});`;
console.log('Artifacts:', work);
for (const width of [560, 1280]) {
    let html = analysisHtml();
    const nonce = html.match(/script-src 'nonce-([^']+)'/)[1];
    const stub = `const browserState=${json(model)}; const foldedGraph=${json(projectGraph(bound, new Set()))}; const childNode=${json(bound.groups[0].nodes[0])}; const childGroup=${json(bound.groups[0].id)};
window.browserMessages=[];
window.acquireVsCodeApi=()=>({postMessage(message){window.browserMessages.push(message);if(message.type==='ready')window.postMessage(browserState,'*');}});
window.matchMedia=()=>({matches:true});\n`;
    html = html.replace(`<script nonce="${nonce}">`, `<script nonce="${nonce}">${stub}`);
    html = html.replace('</body>', `<script nonce="${nonce}">${driver}</script></body>`);
    const fixture = path.join(work, 'viewport-' + width + '.html');
    fs.writeFileSync(fixture, html);
    const run = spawnSync(process.env.CHROME || 'google-chrome', ['--headless', '--disable-gpu', '--disable-background-networking', '--no-sandbox',
        '--user-data-dir=' + path.join(work, 'profile-' + width), '--window-size=' + width + ',1000', '--virtual-time-budget=4000', '--dump-dom', pathToFileURL(fixture).href],
    {encoding: 'utf8', timeout: 20000, maxBuffer: 2 * 1024 * 1024});
    assert.equal(run.status, 0, run.error?.message || run.stderr);
    fs.writeFileSync(path.join(work, 'result-' + width + '.html'), run.stdout);
    const output = run.stdout.match(/<pre id="viewport-report"[^>]*>([\s\S]*?)<\/pre>/)?.[1];
    assert(output, 'Browser did not return a report');
    const result = JSON.parse(output.replaceAll('&amp;', '&').replaceAll('&gt;', '>').replaceAll('&lt;', '<'));
    console.log('Window width', width, result);
    assert(result.ok, result.error);
}
