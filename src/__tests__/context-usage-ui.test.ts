import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInContext } from 'node:vm';
import { JSDOM } from 'jsdom';
import ts from 'typescript';

const preload = ts.transpileModule(readFileSync(resolve('src/contextUsagePreload.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const idA = 'aaaaaaaa-1111-2222-3333-444444444444';
const idB = 'bbbbbbbb-1111-2222-3333-444444444444';
const composer = '<div data-testid="agent-input-box"><textarea></textarea><button data-testid="model-selector-trigger">Exact model</button></div>';
const windows: JSDOM[] = [];
const settle = () => new Promise<void>((done) => setImmediate(done));
afterEach(() => {
  for (const dom of windows.splice(0)) {
    dom.window.dispatchEvent(new dom.window.Event('pagehide'));
    dom.window.close();
  }
});
async function fixture(html = composer, route = `/c/${idA}`) {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, {
    url: `https://app.example${route}`, runScripts: 'outside-only', pretendToBeVisual: true,
  });
  windows.push(dom);
  await new Promise<void>((done) => dom.window.addEventListener('DOMContentLoaded', () => done(), { once: true }));
  const requests: { payload: any; resolve: (value: any) => void }[] = [];
  const statsRequests: { id: unknown; resolve: (value: unknown) => void }[] = [];
  // jsdom does not implement native HTMLDialogElement modal methods.
  Object.assign(dom.window.HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) { this.open = true; },
    close(this: HTMLDialogElement) { this.open = false; this.dispatchEvent(new dom.window.Event('close')); },
  });
  const invoke = vi.fn((channel: string, payload?: unknown) => {
    if (channel === 'storage:get-custom-models') return Promise.resolve([]);
    if (channel === 'storage:get-chat-context-usage') return new Promise((resolve) => requests.push({ payload, resolve }));
    if (channel === 'storage:get-session-stats') return new Promise((resolve) => statsRequests.push({ id: payload, resolve }));
    throw new Error(`Unexpected IPC ${channel}`);
  });
  Object.assign(dom.getInternalVMContext(), {
    exports: {}, require: (name: string) => {
      if (name !== 'electron') throw new Error(`Sandbox dependency ${name}`);
      return { ipcRenderer: { invoke } };
    },
  });
  runInContext(preload, dom.getInternalVMContext());
  dom.window.dispatchEvent(new dom.window.Event('DOMContentLoaded'));
  await settle();
  return { dom, requests, statsRequests, invoke, ring: () => dom.window.document.querySelector<HTMLButtonElement>('[data-agy-context-ring]')! };
}
describe('reactive context ring', () => {
  it('mounts after native renderer hydration and identifies estimates honestly', async () => {
    const f = await fixture('');
    expect(f.ring()).toBeNull();
    f.dom.window.document.body.innerHTML = composer;
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    f.requests[0].resolve({ conversationId: idA, source: 'estimated', currentTokens: 1234, maxTokens: 85000, limitSource: 'configured' });
    await settle();
    expect(f.ring().title).toContain('Visible transcript estimate: ~1,234 tokens');
    expect(f.ring().title).toContain('85,000 context limit (configured)');
    expect(f.ring().title).toContain('actual usage can be higher');
    expect(f.ring().textContent).toBe('~');
  });

  it('discards an old chat response and immediately requests the queued new chat', async () => {
    const f = await fixture();
    expect(f.requests).toHaveLength(1);
    f.dom.window.history.pushState({}, '', `/c/${idB}`);
    f.dom.window.dispatchEvent(new f.dom.window.PopStateEvent('popstate'));
    expect(f.requests).toHaveLength(1);
    f.requests[0].resolve({ conversationId: idA, source: 'estimated', currentTokens: 110000 });
    await settle();
    expect(f.requests).toHaveLength(2);
    expect(f.requests[1].payload.conversationId).toBe(idB);
    expect(f.ring().title).not.toContain('110,000');
    f.requests[1].resolve({ conversationId: idB, source: 'estimated', currentTokens: 200 });
    await settle();
    expect(f.ring().title).toContain('~200 tokens');
  });

  it('rejects an old model limit when switching models during a request', async () => {
    const f = await fixture();
    f.dom.window.document.querySelector('[data-testid="model-selector-trigger"]')!.textContent = 'Different model';
    f.dom.window.dispatchEvent(new f.dom.window.Event('focus'));
    f.requests[0].resolve({ conversationId: idA, source: 'estimated', currentTokens: 500, maxTokens: 999999 });
    await settle();
    expect(f.requests[1].payload.modelName).toBe('Different model');
    expect(f.ring().title).not.toContain('999,999');
    f.requests[1].resolve({ conversationId: idA, source: 'estimated', currentTokens: 500, maxTokens: 42000, limitSource: 'configured' });
    await settle();
    expect(f.ring().title).toContain('42,000');
  });

  it('never treats arbitrary React UUIDs or last-used storage as the open conversation', async () => {
    const f = await fixture(composer, '/');
    const box = f.dom.window.document.querySelector('[data-testid="agent-input-box"]') as any;
    box.__reactFiberFixture = { memoizedProps: { toolId: idA, item: { id: idB } } };
    f.dom.window.localStorage.setItem(`antigravity-multi-conversation-layout-v3-${idA}`, idA);
    f.dom.window.dispatchEvent(new f.dom.window.Event('focus'));
    await settle();
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0].payload.conversationId).toBeUndefined();
    expect(f.ring().title).toContain('could not be identified');
    f.requests[0].resolve({ conversationId: '', source: 'unavailable' });
    await settle();
    // The focus refresh was queued behind the initial request.
    f.requests.at(-1)!.resolve({ conversationId: '', source: 'unavailable' });
    await settle();
    f.ring().click();
    expect(f.requests.at(-1)!.payload).toMatchObject({ modelName: 'Exact model', discoverLimit: true });
    expect(f.requests.every((request) => request.payload.conversationId === undefined)).toBe(true);
  });

  it('uses named native composer conversation properties in multiple panes', async () => {
    const f = await fixture(composer + composer, '/');
    const boxes = [...f.dom.window.document.querySelectorAll('[data-testid="agent-input-box"]')] as any[];
    boxes[0].__reactFiberFixture = { memoizedProps: { conversationId: idA } };
    boxes[1].__reactFiberFixture = { memoizedProps: { cascadeId: idB } };
    f.dom.window.dispatchEvent(new f.dom.window.Event('focus'));
    f.requests[0].resolve({ conversationId: '', source: 'unavailable' });
    f.requests[1].resolve({ conversationId: '', source: 'unavailable' });
    await settle();
    expect(f.requests.slice(2).map((request) => request.payload.conversationId)).toEqual([idA, idB]);
    f.dom.window.dispatchEvent(new f.dom.window.Event('pagehide'));
    expect(f.dom.window.document.querySelector('[data-agy-context-ring]')).toBeNull();
  });

  it('locates the actual 2.23 Lexical composer and its sibling model toolbar after hydration', async () => {
    const f = await fixture('');
    f.dom.window.document.body.innerHTML = '<main><section><div class="relative w-full">' +
      '<div role="combobox" contenteditable="true" aria-label="Message input" data-lexical-editor="true"></div></div>' +
      '<div class="toolbar"><button data-testid="model-selector-trigger" aria-label="Select model, current: Exact model">' +
      '<span>Exact model</span></button></div></section></main>';
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    expect(f.requests[0].payload).toMatchObject({ conversationId: idA, modelName: 'Exact model' });
    expect(f.ring().previousElementSibling?.getAttribute('data-testid')).toBe('model-selector-trigger');
    expect(f.ring().style.flex).toBe('0 0 auto');
  });

  it('creates one inline ring when native 2.23 marks both the editor and model toolbar no-focus-agent-input', async () => {
    const native = '<main><div class="no-focus-agent-input"><div data-testid="agent-input-box">' +
      '<div class="relative w-full"><div role="combobox" contenteditable="true" aria-label="Message input" data-lexical-editor="true"></div></div>' +
      '<div class="min-w-0 no-focus-agent-input"><div class="min-w-0">' +
      '<button data-testid="model-selector-trigger" aria-label="Select model, current: Exact model" class="flex"><span>Exact model</span></button>' +
      '</div></div></div></div></main>';
    const f = await fixture(native);
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0].payload.conversationId).toBe(idA);
    expect(f.dom.window.document.querySelectorAll('[data-agy-context-ring]')).toHaveLength(1);
    expect(f.ring().parentElement?.hasAttribute('data-agy-context-toolbar')).toBe(true);
    expect(f.dom.window.getComputedStyle(f.ring().parentElement!).display).toBe('inline-flex');
    expect(f.dom.window.getComputedStyle(f.ring().parentElement!).alignItems).toBe('center');
    const input = f.dom.window.document.querySelector('[role="combobox"]') as any;
    input.__reactFiberFixture = { memoizedProps: { conversationId: idB } };
    f.dom.window.dispatchEvent(new f.dom.window.Event('focus'));
    f.requests[0].resolve({ conversationId: idA, source: 'estimated', currentTokens: 100 });
    await settle();
    expect(f.requests.at(-1)!.payload.conversationId).toBe(idB);
    expect(f.dom.window.document.querySelectorAll('[data-agy-context-ring]')).toHaveLength(1);
  });

  it('does not resurrect an old ring after a composer hides and remounts while IPC is pending', async () => {
    const f = await fixture();
    const box = f.dom.window.document.querySelector<HTMLElement>('[data-testid="agent-input-box"]')!;
    box.hidden = true;
    f.dom.window.dispatchEvent(new f.dom.window.Event('focus'));
    expect(f.ring()).toBeNull();
    box.hidden = false;
    f.dom.window.dispatchEvent(new f.dom.window.Event('focus'));
    expect(f.requests).toHaveLength(2);
    f.requests[1].resolve({ conversationId: idA, source: 'estimated', currentTokens: 200 });
    await settle();
    f.requests[0].resolve({ conversationId: idA, source: 'estimated', currentTokens: 90000 });
    await settle();
    expect(f.dom.window.document.querySelectorAll('[data-agy-context-ring]')).toHaveLength(1);
    expect(f.ring().title).toContain('~200 tokens');
    expect(f.ring().title).not.toContain('90,000');
  });
});

describe('Desktop session statistics panel', () => {
  const button = '[data-agy-session-stats-button]';
  const panel = 'dialog[data-agy-session-stats]';

  it('loads on demand for the selected pane, refreshes explicitly, and renders task titles as plain text', async () => {
    const f = await fixture('<section data-conversation-id="' + idA + '">' + composer + '</section>' +
      '<section data-conversation-id="' + idB + '">' + composer + '</section>', '/c/' + idA);
    const doc = f.dom.window.document;
    expect(f.statsRequests).toHaveLength(0);
    const buttons = doc.querySelectorAll<HTMLButtonElement>(button);
    expect(buttons).toHaveLength(2);
    buttons[1].click();
    expect(f.statsRequests.map(req => req.id)).toEqual([idB]);
    const dialog = doc.querySelector<HTMLDialogElement>(panel)!;
    const refresh = dialog.querySelector<HTMLButtonElement>('[data-refresh]')!;
    expect(refresh.disabled).toBe(true);
    f.statsRequests[0].resolve({ conversationId: idB, partial: false,
      usage: { inputTokens: 5, cacheReadTokens: 5, outputTokens: 9, totalTokens: 19, cacheHitPercent: 50, tokensPerSecond: 3 },
      checklist: { completed: 1, source: 'task.md', tasks: [{ title: '<b>Test</b>', status: 'complete' }] },
    });
    await settle();
    expect(dialog.textContent).toContain('1 of 1 complete');
    expect(dialog.textContent).toContain('<b>Test</b>');
    expect(dialog.querySelector('b')).toBeNull();
    expect(dialog.textContent).toContain('3 tok/s');
    f.dom.window.dispatchEvent(new f.dom.window.Event('focus'));
    expect(f.statsRequests).toHaveLength(1);
    refresh.click();
    expect(f.statsRequests[1].id).toBe(idB);
    f.statsRequests[1].resolve({ conversationId: idB, usage: null, checklist: null, partial: false });
    await settle();
    expect(dialog.textContent).toContain('Token usage is unavailable');
    expect(dialog.textContent).not.toContain('3 tok/s');
    dialog.querySelector<HTMLButtonElement>('[data-close]')!.click();
    expect(doc.querySelector(panel)).toBeNull();
    expect(doc.querySelectorAll('[data-agy-context-ring]')).toHaveLength(2);
  });

  it('discards a pending response when switching sessions, and removes its controls on teardown', async () => {
    const f = await fixture();
    const doc = f.dom.window.document;
    doc.querySelector<HTMLButtonElement>(button)!.click();
    f.dom.window.history.pushState({}, '', '/c/' + idB);
    f.dom.window.dispatchEvent(new f.dom.window.PopStateEvent('popstate'));
    expect(doc.querySelector(panel)).toBeNull();
    doc.querySelector<HTMLButtonElement>(button)!.click();
    f.statsRequests[0].resolve({ conversationId: idA, usage: null, partial: false,
      checklist: { completed: 0, tasks: [{ status: 'pending', title: 'Old conversation task' }], source: 'task.md' } });
    await settle();
    expect(doc.querySelector(panel)?.textContent).toContain('Loading');
    expect(doc.body.textContent).not.toContain('Old conversation task');
    f.dom.window.dispatchEvent(new f.dom.window.Event('pagehide'));
    f.statsRequests[1].resolve({ conversationId: idB, usage: null, checklist: null });
    await settle();
    expect(doc.querySelector(panel)).toBeNull();
    expect(doc.querySelector(button)).toBeNull();
  });

  it('withholds stats for conflicting pane and Fiber IDs, then opens the newly identified session', async () => {
    const f = await fixture('<section data-conversation-id="' + idA + '">' + composer + '</section>');
    const { document: doc } = f.dom.window;
    const box = doc.querySelector('[data-testid="agent-input-box"]') as any;
    box.__reactFiberFixture = { memoizedProps: { conversationId: idA } };
    const open = doc.querySelector<HTMLButtonElement>(button)!;
    open.click();
    doc.querySelector('section')!.dataset.conversationId = idB;
    f.dom.window.history.pushState({}, '', '/c/' + idB);
    f.statsRequests[0].resolve({ conversationId: idA, usage: null, partial: false,
      checklist: { completed: 0, tasks: [{ status: 'pending', title: 'Stale plan' }], source: 'task.md' } });
    await settle();
    expect(doc.querySelector(panel)).toBeNull();
    open.click();
    expect(f.statsRequests.map(req => req.id)).toEqual([idA]);
    box.__reactFiberFixture.memoizedProps.conversationId = idB;
    f.dom.window.dispatchEvent(new f.dom.window.Event('focus'));
    doc.querySelector<HTMLButtonElement>(button)!.click();
    expect(f.statsRequests.map(req => req.id)).toEqual([idA, idB]);
  });

  it.each(['pushState', 'replaceState'] as const)('dismisses visible progress after route-only %s', async (method) => {
    const f = await fixture();
    const { document: doc, history } = f.dom.window;
    doc.querySelector<HTMLButtonElement>(button)!.click();
    f.statsRequests[0].resolve({ conversationId: idA, usage: null, partial: false,
      checklist: { completed: 1, tasks: [{ status: 'complete', title: 'Finished in A' }], source: 'task.md' } });
    await settle();
    // Let mutations from opening the dialog drain before changing only the URL.
    await new Promise(resolve => f.dom.window.setTimeout(resolve, 200));
    expect(doc.querySelector(panel)?.textContent).toContain('Finished in A');
    history[method]({}, '', '/c/' + idB);
    await vi.waitFor(() => expect(doc.querySelector(panel)).toBeNull(), { timeout: 700 });
    expect(f.statsRequests.map(req => req.id)).toEqual([idA]);
    doc.querySelector<HTMLButtonElement>(button)!.click();
    expect(f.statsRequests.map(req => req.id)).toEqual([idA, idB]);
  });

  it('reacts to a committed Chromium navigation and removes its listener on close', async () => {
    const f = await fixture();
    const { document: doc, history } = f.dom.window;
    // jsdom has no Navigation API. Chromium fires currententrychange after the new URL is committed.
    const navigation = Object.assign(new f.dom.window.EventTarget(), { currentEntry: {} });
    Object.defineProperty(f.dom.window, 'navigation', { value: navigation, configurable: true });
    const removed = vi.spyOn(navigation, 'removeEventListener');
    doc.querySelector<HTMLButtonElement>(button)!.click();
    history.replaceState({}, '', '/c/' + idA + '?view=chat');
    navigation.dispatchEvent(new f.dom.window.Event('currententrychange'));
    expect(doc.querySelector(panel)).not.toBeNull();
    history.pushState({}, '', '/c/' + idB);
    navigation.dispatchEvent(new f.dom.window.Event('currententrychange'));
    expect(doc.querySelector(panel)).toBeNull();
    expect(removed).toHaveBeenCalledWith('currententrychange', expect.any(Function));
  });

  it('only offers statistics for an identified conversation', async () => {
    const f = await fixture(composer, '/');
    expect(f.dom.window.document.querySelector(button)).toBeNull();
    expect(f.statsRequests).toHaveLength(0);
    expect(f.ring()).not.toBeNull();
  });
});
