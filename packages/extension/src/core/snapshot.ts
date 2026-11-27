import {
  formatElementRef,
  parseElementRef,
  type ElementLocator,
  type SnapshotElementItem,
  type SnapshotResult,
  type SnapshotScope,
} from '@browser-remote/protocol';

const MAX_SCAN_NODES = 6000;
const MAX_HIDDEN_FILE_SCAN_NODES = 3000;
const MAX_TEXT_LEN = 90;

const INTERACTIVE_TAGS = new Set([
  'a',
  'button',
  'input',
  'select',
  'textarea',
  'summary',
  'option',
]);

const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'checkbox',
  'radio',
  'textbox',
  'combobox',
  'listbox',
  'slider',
  'switch',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'searchbox',
  'spinbutton',
  'treeitem',
]);

const OVERLAY_ROLES = new Set(['dialog', 'alertdialog', 'menu', 'listbox']);

const REDACT_AUTOCOMPLETE = [
  'current-password',
  'new-password',
  'one-time-code',
  'cc-number',
  'cc-csc',
  'cc-exp',
];

export interface FrameRefStore {
  frameId: number;
  counter: number;
  reverseMap: WeakMap<Element, number>;
  forwardMap: Map<number, WeakRef<Element>>;
}

const docStores = new WeakMap<Document, FrameRefStore>();

export function getOrCreateRefStore(doc: Document, frameId = 0): FrameRefStore {
  let store = docStores.get(doc);
  if (!store) {
    store = {
      frameId,
      counter: 0,
      reverseMap: new WeakMap(),
      forwardMap: new Map(),
    };
    docStores.set(doc, store);
  } else if (frameId !== 0 && store.frameId !== frameId) {
    store.frameId = frameId;
  }
  return store;
}

export function resetRefStore(doc: Document): void {
  docStores.delete(doc);
}

export function assignElementRef(el: Element, store: FrameRefStore): string {
  let id = store.reverseMap.get(el);
  if (id == null) {
    id = ++store.counter;
    store.reverseMap.set(el, id);
    store.forwardMap.set(id, new WeakRef(el));
  } else if (!store.forwardMap.has(id)) {
    store.forwardMap.set(id, new WeakRef(el));
  }
  return formatElementRef(id, store.frameId);
}

export function getElementByRef(doc: Document, refInput: string | number, frameId = 0): Element | null {
  const rawStr = String(refInput ?? '').trim();
  const parsed = parseElementRef(rawStr);
  if (/^@?f\d+:/i.test(rawStr) && parsed.frameId !== frameId) {
    return null;
  }
  const store = getOrCreateRefStore(doc, frameId);
  const weak = store.forwardMap.get(parsed.refId);
  const el = weak?.deref() ?? null;
  if (!el || !el.isConnected) {
    return null;
  }
  return el;
}

export function isFileInputElement(el: Element): boolean {
  return (
    el.tagName.toLowerCase() === 'input' &&
    (el.getAttribute('type') || '').toLowerCase() === 'file'
  );
}

function getParentElementOrShadowHost(el: Element): Element | null {
  if (el.parentElement) return el.parentElement;
  const root = el.getRootNode?.();
  if (root && 'host' in root) {
    return (root as ShadowRoot).host ?? null;
  }
  return null;
}

function isInertElement(el: Element): boolean {
  return el.hasAttribute('inert') || Boolean((el as HTMLElement & { inert?: boolean }).inert);
}

/**
 * Zero-Reflow visibility check:
 * Uses native C++ `el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })`
 * supported in Chrome 105+, avoiding expensive per-node `getComputedStyle` reflows.
 */
export function isElementVisibleFast(el: Element): boolean {
  if ((el as HTMLElement).hidden) return false;
  if (el.getAttribute('aria-hidden') === 'true') return false;

  const tag = el.tagName.toLowerCase();
  if (tag === 'option') return true;
  if (tag === 'input' && (el.getAttribute('type') || '').toLowerCase() === 'hidden') {
    return false;
  }

  // Native zero-reflow C++ check when available in browser
  const maybeCheck = (
    el as Element & {
      checkVisibility?: (opts?: {
        checkOpacity?: boolean;
        checkVisibilityCSS?: boolean;
        contentVisibilityAuto?: boolean;
      }) => boolean;
    }
  ).checkVisibility;

  if (typeof maybeCheck === 'function') {
    try {
      return maybeCheck.call(el, {
        checkOpacity: true,
        checkVisibilityCSS: true,
        contentVisibilityAuto: true,
      });
    } catch {
      // Fallback below
    }
  }

  // Lightweight fallback for synthetic test DOMs (Happy-DOM / JSDOM)
  let cur: Element | null = el;
  while (cur) {
    if ((cur as HTMLElement).hidden || cur.getAttribute('aria-hidden') === 'true') {
      return false;
    }
    if (cur.tagName.toLowerCase() === 'dialog' && !cur.hasAttribute('open')) {
      return false;
    }
    const inlineStyle = cur.getAttribute('style');
    if (inlineStyle) {
      if (
        /display\s*:\s*none/i.test(inlineStyle) ||
        /visibility\s*:\s*hidden/i.test(inlineStyle) ||
        /opacity\s*:\s*0(?![.\d])/i.test(inlineStyle)
      ) {
        return false;
      }
    }
    cur = getParentElementOrShadowHost(cur);
  }
  return true;
}

export function inferRole(el: Element): string {
  const explicit = el.getAttribute('role')?.trim().toLowerCase();
  if (explicit) return explicit;

  const tag = el.tagName.toLowerCase();
  if (tag === 'input') {
    const type = (el.getAttribute('type') || 'text').toLowerCase();
    switch (type) {
      case 'button':
      case 'submit':
      case 'reset':
        return 'button';
      case 'file':
        return 'fileinput';
      case 'checkbox':
        return 'checkbox';
      case 'radio':
        return 'radio';
      case 'range':
        return 'slider';
      case 'search':
        return 'searchbox';
      case 'number':
        return 'spinbutton';
      default:
        return 'textbox';
    }
  }

  const map: Record<string, string> = {
    a: 'link',
    button: 'button',
    select: 'combobox',
    option: 'option',
    textarea: 'textbox',
    summary: 'button',
    dialog: 'dialog',
    h1: 'heading',
    h2: 'heading',
    h3: 'heading',
    h4: 'heading',
    h5: 'heading',
    h6: 'heading',
    img: 'image',
    nav: 'navigation',
    main: 'main',
    header: 'banner',
    footer: 'contentinfo',
    aside: 'complementary',
    form: 'form',
    article: 'article',
    section: 'region',
  };

  if (map[tag]) return map[tag]!;
  if ((el as HTMLElement).isContentEditable || el.getAttribute('contenteditable') === 'true' || el.getAttribute('contenteditable') === '') {
    return 'textbox';
  }
  return 'generic';
}

export function isSensitiveField(el: Element): boolean {
  const type = (el.getAttribute('type') || '').toLowerCase();
  if (type === 'password') return true;
  const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
  return REDACT_AUTOCOMPLETE.some((token) => ac.includes(token));
}

function cleanText(raw: string | null | undefined, maxLen = MAX_TEXT_LEN): string {
  if (!raw) return '';
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, maxLen - 1)}…`;
}

function directTextContent(el: Element): string {
  let out = '';
  for (let child = el.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === 3 /* Node.TEXT_NODE */) {
      out += child.textContent || '';
    }
  }
  return cleanText(out);
}

export function getAccessibleName(el: Element): string {
  const labelledBy = el.getAttribute('aria-labelledby');
  if (labelledBy) {
    const root = el.getRootNode() as Document | ShadowRoot;
    const parts: string[] = [];
    for (const id of labelledBy.split(/\s+/)) {
      if (!id) continue;
      const target = 'getElementById' in root ? root.getElementById(id) : el.ownerDocument.getElementById(id);
      if (target) {
        const txt = cleanText(target.textContent);
        if (txt) parts.push(txt);
      }
    }
    if (parts.length > 0) return cleanText(parts.join(' '));
  }

  const ariaLabel = cleanText(el.getAttribute('aria-label'));
  if (ariaLabel) return ariaLabel;

  const id = el.getAttribute('id');
  if (id) {
    try {
      const escaped = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : id.replace(/"/g, '\\"');
      const root = el.getRootNode() as ParentNode;
      const labelEl = root.querySelector(`label[for="${escaped}"]`);
      if (labelEl) {
        const txt = cleanText(labelEl.textContent);
        if (txt) return txt;
      }
    } catch {
      // Ignore invalid selector
    }
  }

  const wrappingLabel = el.closest('label');
  if (wrappingLabel) {
    const own = directTextContent(wrappingLabel) || cleanText(wrappingLabel.textContent);
    if (own) return own;
  }

  for (const attr of ['placeholder', 'title', 'alt', 'name']) {
    const val = cleanText(el.getAttribute(attr));
    if (val) return val;
  }

  const tag = el.tagName.toLowerCase();
  if (tag === 'input') {
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (type === 'submit' || type === 'button' || type === 'reset') {
      const val = cleanText((el as HTMLInputElement).value || el.getAttribute('value'));
      if (val) return val;
    }
    if (type === 'file') {
      const accept = cleanText(el.getAttribute('accept'));
      if (accept) return accept;
    }
    return '';
  }
  if (tag === 'select') {
    return '';
  }

  const ownText = directTextContent(el);
  if (ownText) return ownText;

  return cleanText(el.textContent);
}

export function isInteractiveElement(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (tag === 'input') {
    return (el.getAttribute('type') || '').toLowerCase() !== 'hidden';
  }
  if (INTERACTIVE_TAGS.has(tag)) {
    if (tag === 'a') {
      return el.hasAttribute('href') || el.hasAttribute('onclick') || el.getAttribute('role') === 'button';
    }
    return true;
  }
  const role = (el.getAttribute('role') || '').trim().toLowerCase();
  if (INTERACTIVE_ROLES.has(role)) return true;

  const contentEditable = el.getAttribute('contenteditable');
  if (
    (el as HTMLElement).isContentEditable ||
    contentEditable === 'true' ||
    contentEditable === ''
  ) {
    return true;
  }

  const tabIndex = el.getAttribute('tabindex');
  if (tabIndex !== null && Number.parseInt(tabIndex, 10) >= 0) return true;
  if (el.hasAttribute('onclick')) return true;

  return false;
}

function isOverlayContainer(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (tag === 'dialog') {
    return el.hasAttribute('open') || el.getAttribute('aria-modal') === 'true';
  }
  const role = (el.getAttribute('role') || '').toLowerCase();
  if (OVERLAY_ROLES.has(role)) return true;
  if (el.getAttribute('aria-modal') === 'true') return true;
  if (el.hasAttribute('popover')) {
    try {
      if (el.matches(':popover-open')) return true;
    } catch {
      // Ignore if :popover-open unsupported in test DOM
    }
  }
  return false;
}

function isClosedOverlayOrHiddenPanel(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (tag === 'dialog') return true;
  if (isOverlayContainer(el)) return true;
  if (el.hasAttribute('popover')) return true;
  const role = (el.getAttribute('role') || '').toLowerCase();
  if (role === 'tabpanel') return true;
  return false;
}

function isAncestorOrSelfShadowAware(ancestor: Element, node: Element): boolean {
  let cur: Element | null = node;
  while (cur) {
    if (cur === ancestor) return true;
    cur = getParentElementOrShadowHost(cur);
  }
  return false;
}

function getVisibleModals(doc: Document): Element[] {
  const candidates = doc.querySelectorAll(
    'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]',
  );
  const visible: Element[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const modal = candidates[i]!;
    if (isElementVisibleFast(modal)) {
      visible.push(modal);
    }
  }
  return visible;
}

function isBackgroundObscuredByModal(
  container: Element,
  getModals: () => Element[],
): boolean {
  if (container.getAttribute('aria-hidden') !== 'true') return false;
  const modals = getModals();
  for (let i = 0; i < modals.length; i++) {
    const modal = modals[i]!;
    if (
      !isAncestorOrSelfShadowAware(container, modal) &&
      !isAncestorOrSelfShadowAware(modal, container)
    ) {
      return true;
    }
  }
  return false;
}

function isInsideClosedOverlayOrHiddenPanel(
  el: Element,
  getModals: () => Element[],
): boolean {
  if (isInertElement(el)) return true;
  let cur = getParentElementOrShadowHost(el);
  while (cur) {
    if (isInertElement(cur)) return true;
    if (isClosedOverlayOrHiddenPanel(cur) && !isElementVisibleFast(cur)) {
      return true;
    }
    if (isBackgroundObscuredByModal(cur, getModals)) {
      return true;
    }
    cur = getParentElementOrShadowHost(cur);
  }
  return false;
}

function classifySection(
  el: Element,
  inherited: 'overlay' | 'main' | 'navigation' | null,
): 'overlay' | 'main' | 'navigation' | null {
  if (isOverlayContainer(el)) return 'overlay';
  if (inherited === 'overlay') return 'overlay';

  const tag = el.tagName.toLowerCase();
  const role = (el.getAttribute('role') || '').toLowerCase();

  if (tag === 'main' || role === 'main') return 'main';
  if (
    tag === 'nav' ||
    tag === 'header' ||
    tag === 'footer' ||
    tag === 'aside' ||
    role === 'navigation' ||
    role === 'banner' ||
    role === 'contentinfo'
  ) {
    return 'navigation';
  }

  return inherited;
}

export function extractElementState(el: Element): {
  value?: string;
  checked?: boolean;
  disabled?: boolean;
  expanded?: boolean;
  href?: string;
} {
  const tag = el.tagName.toLowerCase();
  const state: {
    value?: string;
    checked?: boolean;
    disabled?: boolean;
    expanded?: boolean;
    href?: string;
  } = {};

  if (tag === 'input' || tag === 'textarea') {
    const input = el as HTMLInputElement;
    const type = (el.getAttribute('type') || 'text').toLowerCase();
    if (type === 'checkbox' || type === 'radio') {
      state.checked = Boolean(input.checked);
    } else if (input.value) {
      state.value = isSensitiveField(el) ? '[redacted]' : cleanText(input.value, 60);
    } else if (type === 'file' && input.files && input.files.length > 0) {
      const names = cleanText(
        Array.from(input.files)
          .map((f) => f.name)
          .filter(Boolean)
          .join(', '),
        60,
      );
      if (names) state.value = names;
    }
  } else if (tag === 'select') {
    const sel = el as HTMLSelectElement;
    const selectedOpt = sel.options?.[sel.selectedIndex];
    const val = selectedOpt ? cleanText(selectedOpt.textContent, 60) : cleanText(sel.value, 60);
    if (val) state.value = val;
  } else if (
    (el as HTMLElement).isContentEditable ||
    el.getAttribute('contenteditable') === 'true' ||
    el.getAttribute('contenteditable') === ''
  ) {
    const txt = cleanText(el.textContent, 60);
    if (txt) state.value = txt;
  }

  const ariaChecked = el.getAttribute('aria-checked');
  if (ariaChecked === 'true') state.checked = true;
  else if (ariaChecked === 'false' && state.checked === undefined) state.checked = false;

  if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') {
    state.disabled = true;
  }

  const ariaExpanded = el.getAttribute('aria-expanded');
  if (ariaExpanded === 'true') state.expanded = true;
  else if (ariaExpanded === 'false') state.expanded = false;

  if (tag === 'a') {
    const href = el.getAttribute('href');
    if (href && !href.startsWith('javascript:')) {
      state.href = cleanText(href, 80);
    }
  }

  return state;
}

function detectLayoutEngine(doc: Document): boolean {
  const root = doc.documentElement ?? doc.body;
  if (!root || typeof root.getBoundingClientRect !== 'function') return false;
  const r = root.getBoundingClientRect();
  return r.width > 0 || r.height > 0;
}

export function isElementInViewport(
  el: Element,
  doc: Document = el.ownerDocument,
  hasLayoutEngine = detectLayoutEngine(doc),
): boolean {
  const win = doc.defaultView;
  const vpW = win?.innerWidth || doc.documentElement?.clientWidth || 1280;
  const vpH = win?.innerHeight || doc.documentElement?.clientHeight || 800;
  const r = el.getBoundingClientRect();
  if (r.width === 0 && r.height === 0) {
    if (isFileInputElement(el)) {
      let anc = getParentElementOrShadowHost(el);
      while (anc && anc !== doc.body && anc !== doc.documentElement) {
        const ar = anc.getBoundingClientRect();
        if (ar.width > 0 || ar.height > 0) {
          return ar.bottom > 0 && ar.right > 0 && ar.top < vpH && ar.left < vpW;
        }
        anc = getParentElementOrShadowHost(anc);
      }
    }
    if (!hasLayoutEngine) {
      return r.top >= 0 && r.left >= 0 && r.top < vpH && r.left < vpW;
    }
    return false;
  }
  return r.bottom > 0 && r.right > 0 && r.top < vpH && r.left < vpW;
}

export function formatSnapshotItemLine(item: SnapshotElementItem, indent = '  '): string {
  const parts: string[] = [`${indent}${item.ref}`, item.role];
  if (item.name) {
    parts.push(`"${item.name.replace(/"/g, '\\"')}"`);
  }
  if (item.value !== undefined) {
    parts.push(`val="${item.value.replace(/"/g, '\\"')}"`);
  }
  if (item.checked === true) parts.push('[checked]');
  if (item.disabled === true) parts.push('[disabled]');
  if (item.expanded === true) parts.push('[expanded]');
  else if (item.expanded === false) parts.push('[collapsed]');
  if (item.inViewport === true) parts.push('[vp]');
  return parts.join(' ');
}

export interface BuildSnapshotOptions {
  frameId?: number;
  tabId?: number;
  mode?: 'interactive' | 'landmarks' | 'all' | 'text';
  scope?: SnapshotScope;
  query?: string;
  selector?: string;
  limit?: number;
  depth?: number;
  includeFrames?: boolean;
  skipSameOriginUrlFrames?: boolean;
  skipViewportCheck?: boolean;
}

export interface InternalSnapshotCollection {
  result: SnapshotResult;
  items: SnapshotElementItem[];
  openModals: string[];
  hasChildFrames: boolean;
}

/**
 * Build a zero-reflow landmark-partitioned semantic snapshot.
 * Collapses unnamed `generic` wrapper containers and prioritizes:
 * 1. Overlays / Modals (`dialog`, `popover`, `menu`)
 * 2. Main content (`<main>`, forms, body content)
 * 3. Navigation (`<nav>`, `<header>`, `<footer>`) — capped when page is dense so navbars never starve main content!
 */
export function collectDocumentSnapshot(
  doc: Document,
  options: BuildSnapshotOptions = {},
): InternalSnapshotCollection {
  const t0 = performance.now();
  const frameId = options.frameId ?? 0;
  const tabId = options.tabId ?? 0;
  const mode = options.mode ?? 'landmarks';
  const scope: SnapshotScope = options.scope ?? 'all';
  const normalizedQuery = options.query?.trim() ?? '';
  const queryTokens = normalizedQuery
    ? normalizedQuery.toLowerCase().split(/\s+/).filter(Boolean)
    : [];
  const maxLimit = Math.min(Math.max(options.limit ?? 120, 1), 500);
  const maxDepth = Math.min(Math.max(options.depth ?? 18, 1), 30);

  const store = getOrCreateRefStore(doc, frameId);
  const rootEl = options.selector
    ? doc.querySelector(options.selector)
    : doc.body || doc.documentElement;

  const url = doc.defaultView?.location?.href || '';
  const title = doc.title || '';

  const matchesQueryText = (haystack: string): boolean => {
    if (queryTokens.length === 0) return true;
    const lower = haystack.toLowerCase();
    return queryTokens.every((tok) => lower.includes(tok));
  };

  if (!rootEl) {
    return {
      result: {
        ok: true,
        tabId,
        url,
        title,
        mode,
        ...(scope !== 'all' ? { scope } : {}),
        ...(normalizedQuery ? { query: normalizedQuery } : {}),
        tree: '(empty document)',
        refsCount: 0,
        truncated: false,
        hasChildFrames: false,
        landmarks: { overlayCount: 0, mainCount: 0, navigationCount: 0 },
        elapsedMs: Math.round((performance.now() - t0) * 100) / 100,
      },
      items: [],
      openModals: [],
      hasChildFrames: false,
    };
  }

  if (mode === 'text') {
    let textTarget: Element | null = rootEl;
    if (!options.selector) {
      if (scope === 'main') {
        textTarget = doc.querySelector('main, [role="main"]') ?? rootEl;
      } else if (scope === 'dialog') {
        textTarget = doc.querySelector(
          'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]',
        );
      } else if (scope === 'nav') {
        textTarget = doc.querySelector('nav, header, footer, [role="navigation"]');
      }
    }
    const rawText = textTarget
      ? (textTarget as HTMLElement).innerText || textTarget.textContent || ''
      : '';
    const filteredText =
      queryTokens.length > 0
        ? rawText
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter((l) => l && matchesQueryText(l))
            .join('\n')
        : rawText;
    const text = cleanText(filteredText, 8000);
    const hasFramesInDoc = Boolean(rootEl.querySelector('iframe, frame'));
    return {
      result: {
        ok: true,
        tabId,
        url,
        title,
        mode,
        ...(scope !== 'all' ? { scope } : {}),
        ...(normalizedQuery ? { query: normalizedQuery } : {}),
        tree: text,
        text,
        refsCount: 0,
        truncated: text.length >= 8000,
        hasChildFrames: hasFramesInDoc,
        landmarks: { overlayCount: 0, mainCount: 0, navigationCount: 0 },
        elapsedMs: Math.round((performance.now() - t0) * 100) / 100,
      },
      items: [],
      openModals: [],
      hasChildFrames: hasFramesInDoc,
    };
  }

  const hasLayoutEngine = options.skipViewportCheck ? false : detectLayoutEngine(doc);
  const elementByRef = new Map<string, Element>();
  const overlayBucket: SnapshotElementItem[] = [];
  const mainBucket: SnapshotElementItem[] = [];
  const navBucket: SnapshotElementItem[] = [];
  const headingsInMain: string[] = [];
  const openModals: string[] = [];

  let scannedNodes = 0;
  let hiddenScannedNodes = 0;
  let scanTruncated = false;
  let depthTruncated = false;
  let hasChildFrames = false;
  let cachedVisibleModals: Element[] | null = null;
  const getModals = (): Element[] => {
    if (cachedVisibleModals === null) {
      cachedVisibleModals = getVisibleModals(doc);
    }
    return cachedVisibleModals;
  };

  const hasVisibleFrameInSubtree = (root: ParentNode & { children?: HTMLCollection }): boolean => {
    if ('querySelectorAll' in root && typeof root.querySelectorAll === 'function') {
      const directFrames = root.querySelectorAll('iframe, frame');
      for (let i = 0; i < directFrames.length; i++) {
        if (isElementVisibleFast(directFrames[i]!)) return true;
      }
      const allNodes = root.querySelectorAll('*');
      for (let i = 0; i < allNodes.length; i++) {
        const sr = (allNodes[i] as HTMLElement).shadowRoot;
        if (sr && isElementVisibleFast(allNodes[i]!) && hasVisibleFrameInSubtree(sr)) {
          return true;
        }
      }
    }
    return false;
  };

  const matchesScope = (
    effectiveSection: 'overlay' | 'main' | 'navigation',
    el: Element,
  ): { ok: boolean; inViewport?: boolean } => {
    switch (scope) {
      case 'all':
        return { ok: true };
      case 'main':
        return { ok: effectiveSection === 'main' };
      case 'dialog':
        return { ok: effectiveSection === 'overlay' };
      case 'nav':
        return { ok: effectiveSection === 'navigation' };
      case 'viewport': {
        const vp = isElementInViewport(el, doc, hasLayoutEngine);
        return { ok: vp, inViewport: vp };
      }
    }
  };

  const recordInteractiveItem = (
    el: Element,
    effectiveSection: 'overlay' | 'main' | 'navigation',
  ): void => {
    const tag = el.tagName.toLowerCase();
    // Skip individual <option> noise inside closed <select>; <select> itself carries selected value
    if (tag === 'option') return;

    const scopeCheck = matchesScope(effectiveSection, el);
    if (!scopeCheck.ok) return;

    const role = inferRole(el);
    const name = getAccessibleName(el);
    const state = extractElementState(el);
    const queryHaystack = `${role} ${name} ${state.value ?? ''} ${state.href ?? ''} ${tag}`;

    if (!matchesQueryText(queryHaystack)) return;

    const ref = assignElementRef(el, store);
    if (elementByRef.has(ref)) return;
    elementByRef.set(ref, el);

    const item: SnapshotElementItem = {
      ref,
      role,
      name,
      tag,
      section: effectiveSection,
      ...state,
      ...(scopeCheck.inViewport !== undefined ? { inViewport: scopeCheck.inViewport } : {}),
    };

    if (effectiveSection === 'overlay') overlayBucket.push(item);
    else if (effectiveSection === 'navigation') navBucket.push(item);
    else mainBucket.push(item);
  };

  /**
   * Collect hidden `<input type="file">` inside invisible upload wrappers
   * (e.g. Semi Design `opacity: 0` wrapper + `display: none !important` input,
   * Ant Design / Element UI hidden file inputs) without emitting hidden non-file nodes,
   * starving the visible DOM scan budget, or entering closed dialogs / hidden tabpanels / inert subtrees.
   */
  const collectHiddenFileInputs = (
    container: Element,
    inheritedSection: 'overlay' | 'main' | 'navigation' | null,
  ): void => {
    if (
      hiddenScannedNodes >= MAX_HIDDEN_FILE_SCAN_NODES ||
      isClosedOverlayOrHiddenPanel(container) ||
      isInertElement(container) ||
      isBackgroundObscuredByModal(container, getModals)
    ) {
      return;
    }
    const hostShadow = (container as HTMLElement).shadowRoot;
    if (container.children.length === 0 && !hostShadow) {
      return;
    }

    const walkHiddenChildren = (
      parent: ParentNode & { children?: HTMLCollection },
      section: 'overlay' | 'main' | 'navigation' | null,
    ): void => {
      const kids = parent.children;
      if (!kids) return;
      for (let i = 0; i < kids.length; i++) {
        if (hiddenScannedNodes >= MAX_HIDDEN_FILE_SCAN_NODES) return;
        hiddenScannedNodes++;
        const node = kids[i]!;
        const nodeTag = node.tagName.toLowerCase();
        if (
          nodeTag === 'script' ||
          nodeTag === 'style' ||
          nodeTag === 'noscript' ||
          nodeTag === 'template' ||
          nodeTag === 'svg' ||
          isInertElement(node)
        ) {
          continue;
        }
        if (isFileInputElement(node)) {
          recordInteractiveItem(node, section ?? 'main');
          continue;
        }
        if (
          isClosedOverlayOrHiddenPanel(node) ||
          isBackgroundObscuredByModal(node, getModals)
        ) {
          continue;
        }
        const nextSection = classifySection(node, section);
        const sr = (node as HTMLElement).shadowRoot;
        if (sr) walkHiddenChildren(sr, nextSection);
        if (nodeTag !== 'select' && node.children.length > 0) {
          walkHiddenChildren(node, nextSection);
        }
      }
    };

    const nextSection = classifySection(container, inheritedSection);
    if (hostShadow) {
      walkHiddenChildren(hostShadow, nextSection);
    }
    if (container.children.length > 0) {
      walkHiddenChildren(container, nextSection);
    }
  };

  function walk(
    el: Element,
    semanticDepth: number,
    inheritedSection: 'overlay' | 'main' | 'navigation' | null,
    insideInert = false,
  ): void {
    if (scannedNodes >= MAX_SCAN_NODES) {
      scanTruncated = true;
      return;
    }
    scannedNodes++;

    const tag = el.tagName.toLowerCase();
    if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'template' || tag === 'svg') {
      return;
    }

    const isInert = insideInert || isInertElement(el);

    if (!isElementVisibleFast(el)) {
      if (!isInert) {
        if (isFileInputElement(el)) {
          recordInteractiveItem(el, inheritedSection ?? 'main');
        } else {
          collectHiddenFileInputs(el, inheritedSection);
        }
      }
      return;
    }

    const section = classifySection(el, inheritedSection);
    if (isOverlayContainer(el) && inheritedSection !== 'overlay') {
      const modalTitle = getAccessibleName(el) || inferRole(el);
      openModals.push(modalTitle);
    }

    // Same-origin iframe/frame traversal + child frame presence detection (including inside open shadow roots)
    if (tag === 'iframe' || tag === 'frame') {
      hasChildFrames = true;
      if (options.includeFrames === false) {
        return;
      }
      if (options.skipSameOriginUrlFrames) {
        const src = (el.getAttribute('src') || '').trim().toLowerCase();
        if (src && src !== 'about:blank' && src !== 'about:srcdoc' && !src.startsWith('javascript:')) {
          return;
        }
      }
      try {
        const childDoc = (el as HTMLIFrameElement).contentDocument;
        if (options.skipSameOriginUrlFrames) {
          const childHref = (childDoc?.defaultView?.location?.href || '').trim().toLowerCase();
          if (
            childHref &&
            childHref !== 'about:blank' &&
            childHref !== 'about:srcdoc' &&
            !childHref.startsWith('javascript:')
          ) {
            return;
          }
        }
        if (childDoc?.body) {
          walk(childDoc.body, semanticDepth + 1, section, isInert);
        }
      } catch {
        // Cross-origin iframe is handled via frameId aggregation in Background
      }
      return;
    }

    const interactive = isInteractiveElement(el);
    const role = inferRole(el);
    const effectiveSection = section ?? 'main';

    if (interactive) {
      if (!(isInert && isFileInputElement(el))) {
        recordInteractiveItem(el, effectiveSection);
      }
    } else if (
      mode === 'landmarks' &&
      role === 'heading' &&
      effectiveSection === 'main' &&
      headingsInMain.length < 12 &&
      (scope === 'all' || scope === 'main' || (scope === 'viewport' && isElementInViewport(el, doc, hasLayoutEngine)))
    ) {
      const headingText = cleanText(el.textContent, 80);
      if (headingText && matchesQueryText(headingText)) {
        headingsInMain.push(`#${tag.toUpperCase()} "${headingText}"`);
      }
    } else if (
      mode === 'all' &&
      effectiveSection === 'main' &&
      headingsInMain.length < 30 &&
      (scope === 'all' || scope === 'main' || (scope === 'viewport' && isElementInViewport(el, doc, hasLayoutEngine)))
    ) {
      if (role === 'heading') {
        const headingText = cleanText(el.textContent, 80);
        if (headingText && matchesQueryText(headingText)) {
          headingsInMain.push(`#${tag.toUpperCase()} "${headingText}"`);
        }
      } else {
        const ownTxt = directTextContent(el);
        if (ownTxt && matchesQueryText(ownTxt)) {
          headingsInMain.push(`${role !== 'generic' ? role : tag} "${ownTxt}"`);
        }
      }
    }

    // Collapse unnamed generic wrapper divs/spans without increasing semanticDepth!
    const nextDepth = role === 'generic' && !interactive ? semanticDepth : semanticDepth + 1;
    if (tag === 'select') return;
    if (nextDepth > maxDepth) {
      if (el.children.length > 0 || Boolean((el as HTMLElement).shadowRoot)) {
        depthTruncated = true;
      }
      return;
    }

    // Walk open Shadow DOM if present
    const shadow = (el as HTMLElement).shadowRoot;
    if (shadow) {
      const shadowChildren = shadow.children;
      for (let i = 0; i < shadowChildren.length; i++) {
        walk(shadowChildren[i]!, nextDepth, section, isInert);
      }
    }

    const children = el.children;
    for (let i = 0; i < children.length; i++) {
      walk(children[i]!, nextDepth, section, isInert);
    }
  }

  walk(rootEl, 0, null);

  if ((scanTruncated || depthTruncated) && !hasChildFrames) {
    hasChildFrames = hasVisibleFrameInSubtree(rootEl);
  }

  // Smart Landmark Budget Allocation:
  // Overlays get priority (up to 45%), Navigation is capped at 20% ONLY when total exceeds maxLimit,
  // and Main gets the lion's share + any unused rollover!
  const totalFound = overlayBucket.length + mainBucket.length + navBucket.length;
  let selectedOverlay: SnapshotElementItem[];
  let selectedMain: SnapshotElementItem[];
  let selectedNav: SnapshotElementItem[];
  let budgetTruncated = false;

  if (totalFound <= maxLimit) {
    selectedOverlay = overlayBucket;
    selectedMain = mainBucket;
    selectedNav = navBucket;
  } else {
    budgetTruncated = true;
    if (scope === 'nav') {
      selectedOverlay = [];
      selectedMain = [];
      selectedNav = navBucket.slice(0, maxLimit);
    } else if (scope === 'dialog') {
      selectedOverlay = overlayBucket.slice(0, maxLimit);
      selectedMain = [];
      selectedNav = [];
    } else if (scope === 'main') {
      selectedOverlay = [];
      selectedMain = mainBucket.slice(0, maxLimit);
      selectedNav = [];
    } else {
      const overlayCap = Math.min(maxLimit, Math.max(1, Math.floor(maxLimit * 0.45)));
      const navCap =
        maxLimit >= 5 ? Math.min(maxLimit, Math.max(1, Math.floor(maxLimit * 0.2))) : 0;

      selectedOverlay = overlayBucket.slice(0, overlayCap);
      const remainingAfterOverlay = Math.max(0, maxLimit - selectedOverlay.length);

      const tentativeNav = Math.min(navBucket.length, navCap, remainingAfterOverlay);
      const mainBudget = Math.max(0, remainingAfterOverlay - tentativeNav);
      selectedMain = mainBucket.slice(0, mainBudget);

      const leftoverForNav = Math.max(0, maxLimit - selectedOverlay.length - selectedMain.length);
      selectedNav = navBucket.slice(0, leftoverForNav);

      const unusedRollover = Math.max(
        0,
        maxLimit - selectedOverlay.length - selectedMain.length - selectedNav.length,
      );
      if (unusedRollover > 0 && selectedOverlay.length < overlayBucket.length) {
        selectedOverlay = overlayBucket.slice(0, selectedOverlay.length + unusedRollover);
      }
    }
  }

  const allSelected = [...selectedOverlay, ...selectedMain, ...selectedNav];

  // Annotate [vp] viewport visibility only on selected items so non-selected nodes incur zero rect reads
  if (!options.skipViewportCheck) {
    for (const item of allSelected) {
      if (item.inViewport === undefined) {
        const el = elementByRef.get(item.ref);
        item.inViewport = el ? isElementInViewport(el, doc, hasLayoutEngine) : false;
      }
    }
  }

  const lines: string[] = [];
  if (selectedOverlay.length > 0) {
    lines.push(`[Overlay / Dialog (${selectedOverlay.length}/${overlayBucket.length})]`);
    for (const item of selectedOverlay) {
      lines.push(formatSnapshotItemLine(item));
    }
  }

  if (selectedMain.length > 0 || headingsInMain.length > 0) {
    lines.push(`[Main (${selectedMain.length}/${mainBucket.length})]`);
    const maxContextLines = mode === 'all' ? 25 : 6;
    for (const h of headingsInMain.slice(0, maxContextLines)) {
      lines.push(`  ${h}`);
    }
    for (const item of selectedMain) {
      lines.push(formatSnapshotItemLine(item));
    }
  }

  if (selectedNav.length > 0 || navBucket.length > 0) {
    lines.push(`[Navigation (${selectedNav.length}/${navBucket.length})]`);
    for (const item of selectedNav) {
      lines.push(formatSnapshotItemLine(item));
    }
    const collapsedNavCount = navBucket.length - selectedNav.length;
    if (collapsedNavCount > 0) {
      const previewNames = navBucket
        .slice(selectedNav.length)
        .map((n) => n.name)
        .filter(Boolean)
        .slice(0, 3)
        .map((n) => `"${n.replace(/"/g, '\\"')}"`);
      const preview = previewNames.length > 0 ? `: ${previewNames.join(', ')}` : '';
      lines.push(
        `  … (+${collapsedNavCount} nav items collapsed${preview}; pass scope="nav" to inspect all)`,
      );
    }
  }

  if (lines.length === 0) {
    lines.push('(no visible interactive elements)');
  }

  return {
    result: {
      ok: true,
      tabId,
      url,
      title,
      mode,
      ...(scope !== 'all' ? { scope } : {}),
      ...(normalizedQuery ? { query: normalizedQuery } : {}),
      tree: lines.join('\n'),
      refsCount: allSelected.length,
      truncated: scanTruncated || budgetTruncated,
      hasChildFrames,
      landmarks: {
        overlayCount: overlayBucket.length,
        mainCount: mainBucket.length,
        navigationCount: navBucket.length,
      },
      elapsedMs: Math.round((performance.now() - t0) * 100) / 100,
    },
    items: allSelected,
    openModals,
    hasChildFrames,
  };
}

export interface ResolveLocatorOptions {
  /**
   * Allow matching hidden `<input type="file">` nodes (including inside invisible wrappers
   * like Semi Design `opacity: 0` + `display: none !important`, Ant Design `display: none`,
   * and Element UI `.el-upload__input`).
   */
  includeHiddenFileInputs?: boolean;
  /**
   * When true (used by `act` with `kind === 'upload'`), if candidates contain `<input type="file">`
   * alongside non-file elements (e.g. `{ css: '#form input' }` or a wrapping `<label>` text locator),
   * prefer `<input type="file">` candidates.
   */
  preferFileInputs?: boolean;
  /**
   * When true (used by `flow` `wait`/`assert`), do not fall back to `<input type="file">` nodes
   * inside closed dialogs, hidden tabpanels, `inert` containers, or modal-obscured `aria-hidden` roots.
   */
  excludeClosedOverlayFileInputs?: boolean;
}

function querySelectorAllInShadowRoots(doc: Document, selector: string): Element[] {
  const results: Element[] = [];
  const seen = new Set<Element>();

  function collectShadow(root: Document | ShadowRoot, matchRoot: boolean): void {
    if (matchRoot) {
      const matched = root.querySelectorAll(selector);
      for (let i = 0; i < matched.length; i++) {
        const el = matched[i]!;
        if (!seen.has(el)) {
          seen.add(el);
          results.push(el);
        }
      }
    }
    const all = root.querySelectorAll('*');
    for (let i = 0; i < all.length; i++) {
      const sr = (all[i] as HTMLElement).shadowRoot;
      if (sr) collectShadow(sr, true);
    }
  }

  collectShadow(doc, false);
  return results;
}

/**
 * Dynamic Locator Resolver (`{ role, text, css, exact, nth }`) for `act` & `flow`.
 */
export function resolveElementByLocator(
  doc: Document,
  locator: ElementLocator,
  frameId = 0,
  options: ResolveLocatorOptions = {},
): { el: Element; ref: string } | null {
  const store = getOrCreateRefStore(doc, frameId);
  const nth = locator.nth ?? 0;
  const includeHiddenFile = Boolean(options.includeHiddenFileInputs);
  const preferFile = Boolean(options.preferFileInputs);
  const excludeClosedOverlay = Boolean(options.excludeClosedOverlayFileInputs);

  let cachedVisibleModals: Element[] | null = null;
  const getModals = (): Element[] => {
    if (cachedVisibleModals === null) {
      cachedVisibleModals = getVisibleModals(doc);
    }
    return cachedVisibleModals;
  };

  if (locator.css) {
    const wantText = locator.text?.trim();
    const wantTextLower = wantText?.toLowerCase();
    const filterCssCandidates = (rawNodes: Element[]): Element[] =>
      rawNodes.filter((el) => {
        const visible = isElementVisibleFast(el);
        if (!visible && !(includeHiddenFile && isFileInputElement(el))) {
          return false;
        }
        if (locator.role && inferRole(el) !== locator.role.toLowerCase()) return false;
        if (wantText && wantTextLower) {
          const accName = getAccessibleName(el);
          const ownTxt = directTextContent(el);
          const fullTxt = cleanText(el.textContent, 120);
          if (locator.exact) {
            if (accName !== wantText && ownTxt !== wantText && fullTxt !== wantText) {
              return false;
            }
          } else {
            const hay = `${accName} ${fullTxt}`.toLowerCase();
            if (!hay.includes(wantTextLower)) {
              return false;
            }
          }
        }
        return true;
      });

    const partitionCandidates = (filtered: Element[]) => {
      const activeFiles: Element[] = [];
      const closedFiles: Element[] = [];
      const activeOthers: Element[] = [];
      const activeAll: Element[] = [];

      for (let i = 0; i < filtered.length; i++) {
        const el = filtered[i]!;
        if (includeHiddenFile && isFileInputElement(el)) {
          if (isInsideClosedOverlayOrHiddenPanel(el, getModals)) {
            closedFiles.push(el);
          } else {
            activeFiles.push(el);
            activeAll.push(el);
          }
        } else {
          activeOthers.push(el);
          activeAll.push(el);
        }
      }
      return { activeFiles, closedFiles, activeOthers, activeAll };
    };

    const pickFromPartition = (parts: ReturnType<typeof partitionCandidates>): Element | undefined => {
      if (preferFile) {
        if (parts.activeFiles.length > 0) return parts.activeFiles[nth];
        if (!excludeClosedOverlay && parts.closedFiles.length > 0) return parts.closedFiles[nth];
        return parts.activeOthers[nth];
      }
      if (includeHiddenFile) {
        if (parts.activeAll.length > 0) return parts.activeAll[nth];
        if (!excludeClosedOverlay && parts.closedFiles.length > 0) return parts.closedFiles[nth];
        return undefined;
      }
      return parts.activeAll[nth];
    };

    const lightFiltered = filterCssCandidates(Array.from(doc.querySelectorAll(locator.css)));
    const lightParts = partitionCandidates(lightFiltered);
    const lightSatisfiedTopTier = preferFile
      ? lightParts.activeFiles.length > nth
      : lightParts.activeAll.length > nth;

    let picked = lightSatisfiedTopTier ? pickFromPartition(lightParts) : undefined;
    if (!picked) {
      const shadowFiltered = filterCssCandidates(querySelectorAllInShadowRoots(doc, locator.css));
      const mergedParts =
        shadowFiltered.length > 0
          ? partitionCandidates([...lightFiltered, ...shadowFiltered])
          : lightParts;
      picked = pickFromPartition(mergedParts);
    }
    if (!picked) return null;
    return { el: picked, ref: assignElementRef(picked, store) };
  }

  const fileMatches: Element[] = [];
  const closedOverlayFileMatches: Element[] = [];
  const matches: Element[] = [];
  const wantRole = locator.role?.trim().toLowerCase();
  const wantText = locator.text?.trim();
  const wantTextLower = wantText?.toLowerCase();

  const matchesLocatorFilters = (el: Element): boolean => {
    let ok = true;
    if (wantRole) {
      ok = inferRole(el) === wantRole;
    } else {
      ok = isInteractiveElement(el) || Boolean(wantText && directTextContent(el));
    }
    if (ok && wantText && wantTextLower) {
      const accName = getAccessibleName(el);
      const ownTxt = directTextContent(el);
      if (locator.exact) {
        ok = accName === wantText || ownTxt === wantText;
      } else {
        ok =
          accName.toLowerCase().includes(wantTextLower) ||
          ownTxt.toLowerCase().includes(wantTextLower);
      }
    }
    return ok;
  };

  function search(
    root: ParentNode & { children?: HTMLCollection },
    ancestorHidden = false,
    insideClosedOverlay = false,
  ): void {
    const kids = root.children;
    if (!kids) return;
    for (let i = 0; i < kids.length; i++) {
      if (preferFile ? fileMatches.length > nth : matches.length > nth) return;
      const el = kids[i]!;
      const tag = el.tagName.toLowerCase();
      if (
        tag === 'script' ||
        tag === 'style' ||
        tag === 'noscript' ||
        tag === 'template' ||
        tag === 'svg'
      ) {
        continue;
      }

      const isFile = isFileInputElement(el);
      const isClosedForSelf = insideClosedOverlay || isInertElement(el);
      const visible = ancestorHidden ? false : isElementVisibleFast(el);

      if (!visible) {
        if (!includeHiddenFile) continue;
        if (isFile && matchesLocatorFilters(el)) {
          if (isClosedForSelf) {
            closedOverlayFileMatches.push(el);
          } else if (preferFile) {
            fileMatches.push(el);
            if (fileMatches.length > nth) return;
          } else {
            matches.push(el);
            if (matches.length > nth) return;
          }
        }
        const nextClosedOverlay =
          isClosedForSelf ||
          isClosedOverlayOrHiddenPanel(el) ||
          isBackgroundObscuredByModal(el, getModals);
        const shadow = (el as HTMLElement).shadowRoot;
        if (shadow) search(shadow, true, nextClosedOverlay);
        if (tag !== 'select') {
          search(el, true, nextClosedOverlay);
        }
        continue;
      }

      if (matchesLocatorFilters(el)) {
        if (includeHiddenFile && isFile && isClosedForSelf) {
          closedOverlayFileMatches.push(el);
        } else if (preferFile && isFile) {
          fileMatches.push(el);
          if (fileMatches.length > nth) return;
        } else {
          matches.push(el);
          if (!preferFile && matches.length > nth) return;
        }
      }

      const shadow = (el as HTMLElement).shadowRoot;
      if (shadow) search(shadow, false, isClosedForSelf);
      if (tag !== 'select') {
        search(el, false, isClosedForSelf);
      }
    }
  }

  if (doc.body) {
    search(doc.body);
  }

  const pool = preferFile
    ? fileMatches.length > 0
      ? fileMatches
      : !excludeClosedOverlay && closedOverlayFileMatches.length > 0
        ? closedOverlayFileMatches
        : matches
    : matches.length > 0
      ? matches
      : !excludeClosedOverlay
        ? closedOverlayFileMatches
        : [];
  const target = pool[nth];
  if (!target) return null;
  return { el: target, ref: assignElementRef(target, store) };
}
