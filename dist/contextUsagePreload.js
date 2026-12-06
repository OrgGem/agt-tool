"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
/** Independent sandbox-safe preload; deployment appends this module beside the settings preload. */
const electron_1 = require("electron");
function renderSessionStats(body, stats) {
    const heading = (text) => {
        const label = document.createElement('h3');
        label.textContent = text;
        return label;
    };
    const paragraph = (text) => {
        const p = document.createElement('p');
        p.textContent = text;
        return p;
    };
    body.replaceChildren(heading('Recorded tokens'));
    const usage = stats.usage;
    if (usage) {
        const metrics = document.createElement('dl');
        const number = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });
        for (const [label, value] of [
            ['New input', number.format(usage.inputTokens)],
            ['Cached input', number.format(usage.cacheReadTokens)],
            ['Output', number.format(usage.outputTokens)],
            ['Total tokens', number.format(usage.totalTokens)],
            ['Cache hit rate', usage.cacheHitPercent === null ? 'Unavailable' : number.format(usage.cacheHitPercent) + '%'],
            ['Generation speed', usage.tokensPerSecond === null ? 'Unavailable' : number.format(usage.tokensPerSecond) + ' tok/s'],
        ]) {
            const term = document.createElement('dt');
            term.textContent = label;
            const amount = document.createElement('dd');
            amount.textContent = value;
            metrics.append(term, amount);
        }
        body.append(metrics);
    }
    else {
        body.append(paragraph('Token usage is unavailable for this session.'));
    }
    body.append(heading('Checklist'));
    if (stats.checklist) {
        const { completed, tasks, source } = stats.checklist;
        const summary = completed + ' of ' + tasks.length + ' complete';
        const bar = document.createElement('progress');
        bar.max = tasks.length;
        bar.value = completed;
        bar.setAttribute('aria-label', summary);
        const list = document.createElement('ul');
        for (const task of tasks) {
            const item = document.createElement('li');
            const status = document.createElement('span');
            status.textContent = { complete: 'Done', running: 'In progress', pending: 'Pending', skipped: 'Skipped', failed: 'Failed' }[task.status];
            item.append(status, document.createTextNode(task.title));
            list.append(item);
        }
        body.append(paragraph(summary + ' · ' + source), bar, list);
    }
    else {
        body.append(paragraph('No checklist available for this session.'));
    }
    if (stats.partial)
        body.append(paragraph('Some session records could not be read or matched. Showing the available data.'));
}
window.addEventListener('DOMContentLoaded', () => {
    const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
    const composerSelector = '[data-testid="agent-input-box"], .no-focus-agent-input, ' +
        '[role="combobox"][contenteditable="true"][aria-label="Message input"]';
    const triggerSelector = '[data-testid="model-selector-trigger"], button[aria-label*="Select model" i], ' +
        'button[aria-label*="Choose model" i], button[aria-label*="Switch model" i]';
    const states = new Map();
    const toolbarParents = new Set();
    const style = document.createElement('style');
    style.textContent = '[data-agy-context-toolbar]:has(> [data-agy-context-ring]){display:inline-flex!important;align-items:center;gap:2px;max-width:100%}' +
        '[data-agy-context-toolbar]>[data-testid="model-selector-trigger"]{min-width:0;flex:0 1 auto}';
    style.textContent += `
    [data-agy-session-stats-button]{background:transparent;color:inherit;border:0;cursor:pointer;padding:3px;font:inherit}
    dialog[data-agy-session-stats]{color-scheme:light dark;background:Canvas;color:CanvasText;border:1px solid GrayText;border-radius:10px;margin:auto;padding:20px;width:min(26rem,85vw);max-height:80vh;overflow:auto;font:inherit}
    dialog[data-agy-session-stats]::backdrop{background:rgb(0 0 0 / .38)}
    [data-agy-session-stats] header{display:flex;align-items:center;gap:.5rem}
    [data-agy-session-stats] h2{font-size:1.15rem;margin:0 auto 0 0}
    [data-agy-session-stats] h3{font-size:1rem;margin:1.25rem 0 .5rem}
    [data-agy-session-stats] button{padding:.25rem .5rem;font:inherit;cursor:pointer}
    [data-agy-session-stats] dl{display:grid;grid-template-columns:1fr auto;gap:.35rem 1rem;margin:0}
    [data-agy-session-stats] dd{margin:0;text-align:right;font-variant-numeric:tabular-nums}
    [data-agy-session-stats] progress{width:100%}
    [data-agy-session-stats] ul{padding:0;list-style:none}
    [data-agy-session-stats] li{display:grid;grid-template-columns:6rem 1fr;gap:.5rem;padding:.25rem 0;overflow-wrap:anywhere}
    [data-agy-session-stats] li span{font-weight:600}
  `;
    document.head.append(style);
    const limits = new Map();
    let stopped = false;
    let debounce;
    let customNames = [];
    let namesAt = 0;
    let namesPending = false;
    const visible = (element) => {
        for (let current = element; current; current = current.parentElement) {
            if (current.hidden || current.getAttribute('aria-hidden') === 'true')
                return false;
            const style = window.getComputedStyle(current);
            if (style.display === 'none' || style.visibility === 'hidden')
                return false;
        }
        return true;
    };
    const text = (element) => (element.textContent || '').replace(/[▾▲▼◂▸◀▶]/g, '').replace(/\s+/g, ' ').trim();
    const idFrom = (value) => typeof value === 'string' && uuid.test(value) ? value : undefined;
    const composers = () => {
        // Native 2.23 also puts .no-focus-agent-input on the model toolbar itself.
        // A composer must contain an editor; a styling class alone is not an editor.
        const editorSelector = 'textarea, [role="combobox"][contenteditable="true"]';
        const candidates = Array.from(document.querySelectorAll(composerSelector))
            .filter((candidate) => visible(candidate) && (candidate.matches(editorSelector) || candidate.querySelector(editorSelector)));
        return candidates
            .filter((candidate) => !candidates.some((other) => other !== candidate && candidate.contains(other)))
            .sort((a, b) => Number(b.matches(editorSelector)) - Number(a.matches(editorSelector)));
    };
    function conversationIds(element) {
        const ids = [];
        for (const attr of ['data-conversation-id', 'data-cascade-id']) {
            const id = idFrom(element.getAttribute(attr));
            if (id)
                ids.push(id);
        }
        // Only named conversation properties are identities. Never accept arbitrary React UUIDs,
        // message IDs, tool IDs, storage entries, or the most recently modified conversation.
        try {
            const key = Object.keys(element).find((name) => name.startsWith('__reactFiber') || name.startsWith('__reactInternalInstance'));
            let fiber = key ? element[key] : undefined;
            for (let depth = 0; fiber && depth < 80; depth++, fiber = fiber.return) {
                const props = fiber.memoizedProps;
                if (!props || typeof props !== 'object')
                    continue;
                const named = [
                    props.conversationId, props.cascadeId, props.activeConversationId, props.currentConversationId,
                    props.conversation?.id, props.cascade?.id,
                ].map(idFrom).filter((id) => !!id);
                if (named.length) {
                    ids.push(...named);
                    break;
                }
            }
        }
        catch {
            /* Unknown React layout: leave identity unavailable. */
        }
        return ids;
    }
    function readTarget(composer, soleComposer) {
        if (!composer.isConnected || !visible(composer))
            return undefined;
        let scope = composer;
        let trigger = scope.querySelector(triggerSelector);
        // Standalone 2.23 uses a Lexical contenteditable. Its model toolbar is a sibling,
        // so stop at the closest container with one model control instead of searching the page.
        if (composer.matches('[data-lexical-editor], [contenteditable="true"]')) {
            for (let depth = 0; !trigger && depth < 6 && scope.parentElement && scope.parentElement !== document.body; depth++) {
                scope = scope.parentElement;
                const controls = Array.from(scope.querySelectorAll(triggerSelector)).filter(visible);
                if (controls.length > 1)
                    break;
                if (controls.length === 1)
                    trigger = controls[0];
            }
        }
        if (!trigger) {
            trigger = Array.from(scope.querySelectorAll('button, [role="button"]')).find((button) => {
                if (button.matches('[data-agy-context-ring], [data-agy-session-stats-button]') || !visible(button))
                    return false;
                const name = text(button);
                if (!name || name.length > 120 || /attach|add context|mention|send|submit/i.test(button.getAttribute('aria-label') || ''))
                    return false;
                return customNames.includes(name.toLowerCase()) ||
                    (/\b(gemini|claude|sonnet|opus|haiku|gpt|deepseek|qwen|llama|mistral)\b/i.test(name) &&
                        !!button.querySelector('svg, .codicon-chevron-down'));
            });
        }
        if (!trigger || !visible(trigger))
            return undefined;
        const modelName = text(trigger);
        if (!modelName)
            return undefined;
        const view = composer.closest('[data-testid="conversation-view"], [data-testid="cascade-view"], [data-conversation-id], [data-cascade-id]');
        const localElements = new Set([composer, trigger, view]);
        const ids = [...localElements].flatMap(element => element ? conversationIds(element) : []);
        // A route identifies only a sole composer; split panes can have different IDs on the same route.
        const routeIds = [window.location.pathname, window.location.hash]
            .map(part => idFrom(part.match(/(?:\/c\/|\/conversation\/)([a-f0-9-]{36})(?:[/?#\s]|$)/i)?.[1]))
            .filter((id) => !!id);
        if (routeIds.length && (soleComposer ?? composers().length === 1))
            ids.push(...routeIds);
        // Keep the ring's original precedence. Stats prefers the owning pane and waits for agreement
        // with the other sources, including while React reuses a composer during navigation.
        const conversationId = ids[0];
        const pane = composer.parentElement?.closest('[data-conversation-id], [data-cascade-id]');
        const paneIds = pane ? [idFrom(pane.dataset.conversationId), idFrom(pane.dataset.cascadeId)]
            .filter((id) => !!id) : [];
        const candidate = paneIds[0] ?? conversationId;
        const statsConversationId = candidate && [...ids, ...paneIds].every(id => id.toLowerCase() === candidate.toLowerCase())
            ? candidate : undefined;
        return { trigger, modelName, conversationId, statsConversationId, key: `${conversationId || ''}\n${modelName}` };
    }
    let panel;
    function closePanel() {
        if (!panel)
            return;
        const { dialog } = panel;
        panel = undefined;
        dialog.close();
        dialog.remove();
    }
    function openSessionStats(state) {
        const conversationId = readTarget(state.composer)?.statsConversationId;
        if (!conversationId)
            return;
        closePanel();
        const dialog = document.createElement('dialog');
        dialog.dataset.agySessionStats = '';
        dialog.setAttribute('aria-label', 'Session statistics');
        dialog.innerHTML = '<header><h2>Session statistics</h2><button type="button" data-refresh>Refresh</button>' +
            '<button type="button" data-close autofocus>Close</button></header><div data-body aria-live="polite"></div>';
        const body = dialog.querySelector('[data-body]');
        const refreshButton = dialog.querySelector('[data-refresh]');
        const isCurrent = () => {
            if (panel?.dialog !== dialog || !dialog.open)
                return false;
            if (readTarget(state.composer)?.statsConversationId === conversationId)
                return true;
            closePanel();
            return false;
        };
        const load = async () => {
            if (refreshButton.disabled || !isCurrent())
                return;
            refreshButton.disabled = true;
            body.textContent = 'Loading session statistics…';
            try {
                const stats = await electron_1.ipcRenderer.invoke('storage:get-session-stats', conversationId);
                if (!isCurrent())
                    return;
                if (stats?.conversationId === conversationId)
                    renderSessionStats(body, stats);
                else
                    body.textContent = 'Session statistics are unavailable.';
            }
            catch {
                if (isCurrent())
                    body.textContent = 'Session statistics are unavailable.';
            }
            finally {
                refreshButton.disabled = false;
            }
        };
        refreshButton.addEventListener('click', load);
        dialog.querySelector('[data-close]').addEventListener('click', () => dialog.close());
        // Chromium signals pushState and replaceState through the Navigation API, also across
        // Electron's isolated preload world. Older renderers check the URL only while Stats is open.
        const navigation = window.navigation;
        let frame;
        let href = window.location.href;
        const watchUrl = () => {
            if (panel?.dialog !== dialog || !dialog.open)
                return;
            if (href !== window.location.href && !isCurrent())
                return;
            href = window.location.href;
            frame = window.requestAnimationFrame(watchUrl);
        };
        dialog.addEventListener('close', () => {
            navigation?.removeEventListener('currententrychange', isCurrent);
            if (frame !== undefined)
                window.cancelAnimationFrame(frame);
            dialog.remove();
            if (panel?.dialog === dialog)
                panel = undefined;
        }, { once: true });
        panel = { dialog, composer: state.composer, conversationId };
        document.body.append(dialog);
        dialog.showModal();
        if (navigation?.currentEntry)
            navigation.addEventListener('currententrychange', isCurrent);
        else
            frame = window.requestAnimationFrame(watchUrl);
        void load();
    }
    function render(state) {
        const { usage, target, ring } = state;
        const limit = usage?.maxTokens;
        const estimated = usage?.source === 'estimated' && typeof usage.currentTokens === 'number' && Number.isFinite(usage.currentTokens);
        const measured = usage?.source === 'provider' && Number.isFinite(usage.currentTokens);
        const count = measured || estimated ? usage.currentTokens : 0;
        let description = estimated
            ? `Visible transcript estimate: ~${count.toLocaleString('en-US')} tokens`
            : measured ? `Last provider input: ${count.toLocaleString('en-US')} tokens` : 'Context usage unavailable';
        if (limit)
            description += ` / ${limit.toLocaleString('en-US')} context limit (${usage?.limitSource === 'configured' ? 'configured' : 'public catalog'})`;
        if (estimated)
            description += '. Hidden prompts, tool definitions and images are not included; actual usage can be higher.';
        if (!target.conversationId)
            description += ' The open conversation could not be identified.';
        if (!limit)
            description += ' Click to look up the model limit in the public catalog.';
        if (ring.title !== description) {
            ring.title = description;
            ring.setAttribute('aria-label', description);
        }
        const fraction = (estimated || measured) && limit ? Math.max(0, Math.min(1, count / limit)) : 0;
        const svg = `<svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="7" fill="none" stroke="currentColor" opacity=".25" stroke-width="2"/><circle cx="10" cy="10" r="7" fill="none" stroke="currentColor" stroke-width="2" stroke-dasharray="44" stroke-dashoffset="${(44 * (1 - fraction)).toFixed(2)}"/><text x="10" y="14" text-anchor="middle" font-size="12" fill="currentColor">${estimated ? '~' : measured ? '•' : '?'}</text></svg>`;
        if (ring.innerHTML !== svg)
            ring.innerHTML = svg;
        const parent = target.trigger.parentElement;
        if (parent) {
            if (!parent.hasAttribute('data-agy-context-toolbar'))
                parent.setAttribute('data-agy-context-toolbar', '');
            toolbarParents.add(parent);
        }
        if (target.trigger.nextElementSibling !== ring)
            target.trigger.insertAdjacentElement('afterend', ring);
        if (target.statsConversationId) {
            if (ring.nextElementSibling !== state.statsButton)
                ring.insertAdjacentElement('afterend', state.statsButton);
        }
        else {
            state.statsButton.remove();
        }
    }
    async function request(state, force = false) {
        if (stopped || states.get(state.composer) !== state)
            return;
        if (state.inFlight) {
            if (force)
                state.queued = true;
            return;
        }
        if (!force && Date.now() - state.lastRequest < 3000)
            return;
        const requested = state.target;
        const discoverLimit = state.discover;
        state.discover = false;
        state.inFlight = true;
        state.lastRequest = Date.now();
        try {
            const usage = await electron_1.ipcRenderer.invoke('storage:get-chat-context-usage', {
                conversationId: requested.conversationId,
                modelName: requested.modelName,
                discoverLimit,
            });
            const current = readTarget(state.composer);
            if (stopped || !current || states.get(state.composer) !== state)
                return;
            if (current.key !== requested.key) {
                state.target = current;
                state.usage = undefined;
                state.lastRequest = 0;
                state.queued = true;
                render(state);
                return;
            }
            if (usage.conversationId && usage.conversationId !== requested.conversationId)
                return;
            state.target = current;
            if (typeof usage.maxTokens === 'number' && Number.isSafeInteger(usage.maxTokens) && usage.maxTokens > 0) {
                if (usage.limitSource === 'public-catalog')
                    limits.set(requested.modelName, { maxTokens: usage.maxTokens, limitSource: usage.limitSource, expires: Date.now() + 300000 });
            }
            else {
                const cached = limits.get(requested.modelName);
                if (cached && Date.now() < cached.expires)
                    Object.assign(usage, { maxTokens: cached.maxTokens, limitSource: cached.limitSource });
            }
            state.usage = usage;
            render(state);
        }
        catch {
            const current = readTarget(state.composer);
            if (states.get(state.composer) === state && current && current.key === requested.key) {
                state.usage = undefined;
                render(state);
            }
        }
        finally {
            state.inFlight = false;
            if (state.queued && !stopped && states.get(state.composer) === state) {
                state.queued = false;
                void request(state, true);
            }
        }
    }
    function refresh(force = false) {
        if (stopped)
            return;
        if (!namesPending && Date.now() - namesAt > 30000) {
            namesAt = Date.now();
            namesPending = true;
            void electron_1.ipcRenderer.invoke('storage:get-custom-models').then((models) => {
                customNames = Array.isArray(models) ? models.flatMap((model) => [model.displayName, model.name])
                    .filter((name) => typeof name === 'string').map((name) => name.toLowerCase()) : [];
                schedule();
            }).catch(() => { }).finally(() => { namesPending = false; });
        }
        // One trigger owns one ring, even if future native DOM changes provide
        // several plausible composer containers for the same model control.
        const targets = new Map();
        const triggers = new Set();
        const openComposers = composers();
        for (const composer of openComposers) {
            const target = readTarget(composer, openComposers.length === 1);
            if (target && !triggers.has(target.trigger)) {
                targets.set(composer, target);
                triggers.add(target.trigger);
            }
        }
        if (panel && targets.get(panel.composer)?.statsConversationId !== panel.conversationId)
            closePanel();
        for (const [composer, state] of states) {
            if (!targets.has(composer)) {
                state.statsButton.remove();
                state.ring.remove();
                states.delete(composer);
            }
        }
        for (const [composer, target] of targets) {
            let state = states.get(composer);
            let changed = false;
            if (!state) {
                const ring = document.createElement('button');
                ring.type = 'button';
                ring.dataset.agyContextRing = '';
                ring.className = 'agy-context-usage';
                ring.style.cssText = 'display:inline-flex;align-items:center;justify-content:center;flex:none;background:transparent;border:0;color:inherit;opacity:.75;padding:3px;cursor:help;';
                const statsButton = document.createElement('button');
                statsButton.type = 'button';
                statsButton.dataset.agySessionStatsButton = '';
                statsButton.textContent = 'Stats';
                statsButton.title = 'Session statistics';
                statsButton.setAttribute('aria-label', 'Session statistics');
                statsButton.setAttribute('aria-haspopup', 'dialog');
                state = { composer, target, ring, statsButton, inFlight: false, queued: false, discover: false, lastRequest: 0 };
                const ownState = state;
                statsButton.addEventListener('mousedown', (event) => event.stopPropagation());
                statsButton.addEventListener('click', (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    openSessionStats(ownState);
                });
                ring.addEventListener('click', (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    ownState.discover = !ownState.usage?.maxTokens;
                    void request(ownState, true);
                });
                ring.addEventListener('mousedown', (event) => event.stopPropagation());
                states.set(composer, state);
                changed = true;
            }
            else if (state.target.key !== target.key) {
                state.usage = undefined;
                state.lastRequest = 0;
                changed = true;
            }
            state.target = target;
            render(state);
            void request(state, force || changed);
        }
    }
    function schedule() {
        if (stopped || debounce)
            return;
        debounce = setTimeout(() => { debounce = undefined; refresh(); }, 100);
    }
    const observer = new MutationObserver((records) => {
        if (records.some((record) => !(record.target instanceof Element && record.target.closest('[data-agy-context-ring]'))))
            schedule();
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true,
        attributeFilter: ['class', 'hidden', 'aria-hidden', 'data-conversation-id', 'data-cascade-id'] });
    const focus = () => refresh(true);
    const route = () => refresh(true);
    window.addEventListener('focus', focus);
    window.addEventListener('popstate', route);
    window.addEventListener('hashchange', route);
    // Polling also catches transcript appends with no renderer DOM change and missed SPA route events.
    const poll = setInterval(() => refresh(), 5000);
    window.addEventListener('pagehide', () => {
        stopped = true;
        observer.disconnect();
        if (debounce)
            clearTimeout(debounce);
        clearInterval(poll);
        window.removeEventListener('focus', focus);
        window.removeEventListener('popstate', route);
        window.removeEventListener('hashchange', route);
        closePanel();
        for (const state of states.values()) {
            state.ring.remove();
            state.statsButton.remove();
        }
        states.clear();
        for (const parent of toolbarParents)
            parent.removeAttribute('data-agy-context-toolbar');
        toolbarParents.clear();
        style.remove();
    }, { once: true });
    refresh();
});
//# sourceMappingURL=contextUsagePreload.js.map