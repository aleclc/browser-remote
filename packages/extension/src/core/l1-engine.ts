import type {
  ActKind,
  ElementLocator,
  KeyModifier,
  UploadedFilePayload,
} from '@browser-remote/protocol';
import {
  assignElementRef,
  getElementByRef,
  getOrCreateRefStore,
  isFileInputElement,
  resolveElementByLocator,
} from './snapshot.js';

export interface L1ActInput {
  kind: ActKind;
  ref?: string;
  locator?: ElementLocator;
  toRef?: string;
  toLocator?: ElementLocator;
  deltaX?: number;
  deltaY?: number;
  steps?: number;
  value?: string;
  key?: string;
  modifiers?: KeyModifier[];
  scrollX?: number;
  scrollY?: number;
  uploadedFiles?: UploadedFilePayload[];
  clearFirst?: boolean;
  frameId?: number;
}

export interface L1ActOutput {
  targetRef: string;
  rect?: { x: number; y: number; width: number; height: number };
  navigationExpected?: boolean;
}

const KEY_DEFINITIONS: Record<string, { key: string; code: string; keyCode: number }> = {
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13 },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  Space: { key: ' ', code: 'Space', keyCode: 32 },
  ' ': { key: ' ', code: 'Space', keyCode: 32 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  Home: { key: 'Home', code: 'Home', keyCode: 36 },
  End: { key: 'End', code: 'End', keyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
};

export function resolveTargetElement(
  doc: Document,
  input: L1ActInput,
): { el: Element; ref: string } {
  const frameId = input.frameId ?? 0;
  const locatorOptions =
    input.kind === 'upload'
      ? { includeHiddenFileInputs: true, preferFileInputs: true }
      : { includeHiddenFileInputs: false, preferFileInputs: false };

  if (input.ref) {
    const el = getElementByRef(doc, input.ref, frameId);
    if (!el) {
      if (input.locator) {
        const byLocator = resolveElementByLocator(doc, input.locator, frameId, locatorOptions);
        if (byLocator) return byLocator;
      }
      throw new Error(
        `Element ref "${input.ref}" is stale or no longer attached to DOM. Call snapshot or pass a locator.`,
      );
    }
    const store = getOrCreateRefStore(doc, frameId);
    return { el, ref: assignElementRef(el, store) };
  }

  if (input.locator) {
    const resolved = resolveElementByLocator(doc, input.locator, frameId, locatorOptions);
    if (!resolved) {
      throw new Error(
        input.kind === 'upload'
          ? `No file input or visible element matched locator: ${JSON.stringify(input.locator)}`
          : `No visible element matched locator: ${JSON.stringify(input.locator)}`,
      );
    }
    return resolved;
  }

  throw new Error(`Action "${input.kind}" requires either \`ref\` (e.g. "@e1") or \`locator\`.`);
}

export function scrollElementIntoViewFast(
  el: Element,
  block: ScrollLogicalPosition = 'center',
): void {
  if (typeof (el as HTMLElement).scrollIntoView === 'function') {
    try {
      (el as HTMLElement).scrollIntoView({
        block,
        inline: block,
        behavior: 'instant' as ScrollBehavior,
      });
    } catch {
      (el as HTMLElement).scrollIntoView();
    }
  }
}

export function measureElementCenter(el: Element): {
  x: number;
  y: number;
  width: number;
  height: number;
} {
  const r = el.getBoundingClientRect();
  const x = Math.round(r.left + r.width / 2);
  const y = Math.round(r.top + r.height / 2);
  return { x, y, width: Math.round(r.width), height: Math.round(r.height) };
}

/**
 * Synchronous scroll & center-point calculation WITHOUT `requestAnimationFrame`!
 * Prevents Chrome background tab rAF throttling (1s-2s delay).
 */
export function scrollAndMeasureElement(el: Element): {
  x: number;
  y: number;
  width: number;
  height: number;
} {
  scrollElementIntoViewFast(el, 'center');
  return measureElementCenter(el);
}

function modifierFlags(modifiers?: KeyModifier[]) {
  const set = new Set(modifiers ?? []);
  return {
    altKey: set.has('Alt'),
    ctrlKey: set.has('Control'),
    metaKey: set.has('Meta'),
    shiftKey: set.has('Shift'),
  };
}

type DomWindow = Window & typeof globalThis;

function dispatchPointerAndMouseSequence(
  el: Element,
  win: DomWindow,
  coords: { x: number; y: number },
  kind: 'click' | 'dblclick' | 'rightclick' | 'hover',
  modifiers?: KeyModifier[],
): void {
  const mods = modifierFlags(modifiers);
  const button = kind === 'rightclick' ? 2 : 0;
  const buttons = kind === 'rightclick' ? 2 : 1;

  const baseInit: MouseEventInit = {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: win,
    clientX: coords.x,
    clientY: coords.y,
    screenX: coords.x,
    screenY: coords.y,
    button,
    ...mods,
  };

  const PointerCtor = (win as Window & { PointerEvent?: typeof PointerEvent }).PointerEvent;

  if (PointerCtor) {
    el.dispatchEvent(new PointerCtor('pointerover', { ...baseInit, pointerType: 'mouse' }));
    el.dispatchEvent(new PointerCtor('pointerenter', { ...baseInit, bubbles: false, pointerType: 'mouse' }));
  }
  el.dispatchEvent(new win.MouseEvent('mouseover', baseInit));
  el.dispatchEvent(new win.MouseEvent('mouseenter', { ...baseInit, bubbles: false }));

  if (PointerCtor) {
    el.dispatchEvent(new PointerCtor('pointermove', { ...baseInit, pointerType: 'mouse' }));
  }
  el.dispatchEvent(new win.MouseEvent('mousemove', baseInit));

  if (kind === 'hover') {
    return;
  }

  if (PointerCtor) {
    el.dispatchEvent(
      new PointerCtor('pointerdown', { ...baseInit, buttons, pointerType: 'mouse' }),
    );
  }
  const mousedownAllowed = el.dispatchEvent(
    new win.MouseEvent('mousedown', { ...baseInit, buttons }),
  );

  if (mousedownAllowed && typeof (el as HTMLElement).focus === 'function') {
    try {
      (el as HTMLElement).focus({ preventScroll: true });
    } catch {
      // Ignore focus error on non-focusable element
    }
  }

  if (PointerCtor) {
    el.dispatchEvent(
      new PointerCtor('pointerup', { ...baseInit, buttons: 0, pointerType: 'mouse' }),
    );
  }
  el.dispatchEvent(new win.MouseEvent('mouseup', { ...baseInit, buttons: 0 }));

  if (kind === 'rightclick') {
    el.dispatchEvent(new win.MouseEvent('contextmenu', { ...baseInit, buttons: 2 }));
    return;
  }

  if (kind === 'dblclick') {
    el.dispatchEvent(new win.MouseEvent('click', { ...baseInit, detail: 1 }));
    el.dispatchEvent(new win.MouseEvent('click', { ...baseInit, detail: 2 }));
    el.dispatchEvent(new win.MouseEvent('dblclick', { ...baseInit, detail: 2 }));
    return;
  }

  // Standard click: use native HTMLElement.click() when no modifiers are held so
  // <a href>, <input type="checkbox">, <label>, and <button type="submit"> trigger native behaviors
  // AND React/Vue synthetic onClick fires cleanly once!
  const hasMods = mods.altKey || mods.ctrlKey || mods.metaKey || mods.shiftKey;
  if (!hasMods && typeof (el as HTMLElement).click === 'function') {
    (el as HTMLElement).click();
  } else {
    el.dispatchEvent(new win.MouseEvent('click', { ...baseInit, detail: 1 }));
  }
}

/**
 * Set value on React / Vue / Angular / native controlled inputs via prototype property setter
 * + React `_valueTracker` reset.
 */
function setNativeInputValue(
  el: HTMLInputElement | HTMLTextAreaElement,
  win: DomWindow,
  nextValue: string,
): void {
  const prevValue = el.value;
  const tag = el.tagName.toLowerCase();
  const proto =
    tag === 'textarea'
      ? (win as unknown as { HTMLTextAreaElement: typeof HTMLTextAreaElement }).HTMLTextAreaElement
          ?.prototype ?? HTMLTextAreaElement.prototype
      : (win as unknown as { HTMLInputElement: typeof HTMLInputElement }).HTMLInputElement
          ?.prototype ?? HTMLInputElement.prototype;

  const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
  if (descriptor?.set) {
    descriptor.set.call(el, nextValue);
  } else {
    el.value = nextValue;
  }

  // React 16-19 internal _valueTracker invalidation so onChange always fires
  const tracker = (
    el as HTMLInputElement & { _valueTracker?: { setValue: (v: string) => void } }
  )._valueTracker;
  if (tracker && typeof tracker.setValue === 'function') {
    tracker.setValue(prevValue);
  }
}

function fillElement(
  el: Element,
  win: DomWindow,
  text: string,
  clearFirst: boolean,
): void {
  const doc = el.ownerDocument;
  const tag = el.tagName.toLowerCase();

  if (typeof (el as HTMLElement).focus === 'function') {
    (el as HTMLElement).focus({ preventScroll: true });
  }

  const InputEventCtor =
    (win as Window & { InputEvent?: typeof InputEvent }).InputEvent ?? win.Event;

  const isContentEditable =
    (el as HTMLElement).isContentEditable ||
    el.getAttribute('contenteditable') === 'true' ||
    el.getAttribute('contenteditable') === '';

  if (isContentEditable) {
    const finalText = clearFirst ? text : `${el.textContent ?? ''}${text}`;
    el.dispatchEvent(
      new InputEventCtor('beforeinput', {
        bubbles: true,
        cancelable: true,
        composed: true,
        data: text,
        inputType: 'insertText',
      } as InputEventInit),
    );

    let usedExecCommand = false;
    if (typeof doc.execCommand === 'function') {
      try {
        const sel = win.getSelection?.();
        if (sel && clearFirst) {
          const range = doc.createRange();
          range.selectNodeContents(el);
          sel.removeAllRanges();
          sel.addRange(range);
        }
        usedExecCommand = doc.execCommand('insertText', false, text);
      } catch {
        usedExecCommand = false;
      }
    }

    if (!usedExecCommand) {
      el.textContent = finalText;
      el.dispatchEvent(
        new InputEventCtor('input', {
          bubbles: true,
          composed: true,
          data: text,
          inputType: 'insertText',
        } as InputEventInit),
      );
    }
    el.dispatchEvent(new win.Event('change', { bubbles: true }));
    return;
  }

  if (tag !== 'input' && tag !== 'textarea') {
    throw new Error(`Element <${tag}> is not fillable (expected input, textarea, or contenteditable).`);
  }

  const inputEl = el as HTMLInputElement | HTMLTextAreaElement;
  const targetValue = clearFirst ? text : `${inputEl.value}${text}`;

  inputEl.dispatchEvent(
    new InputEventCtor('beforeinput', {
      bubbles: true,
      cancelable: true,
      composed: true,
      data: text,
      inputType: 'insertText',
    } as InputEventInit),
  );

  setNativeInputValue(inputEl, win, targetValue);

  inputEl.dispatchEvent(
    new InputEventCtor('input', {
      bubbles: true,
      composed: true,
      data: text,
      inputType: 'insertText',
    } as InputEventInit),
  );
  inputEl.dispatchEvent(new win.Event('change', { bubbles: true }));
}

function selectOptionOnElement(el: Element, win: DomWindow, valueOrLabel: string): void {
  if (el.tagName.toLowerCase() !== 'select') {
    throw new Error(`Element <${el.tagName.toLowerCase()}> is not a <select> element.`);
  }
  const selectEl = el as HTMLSelectElement;
  const options = Array.from(selectEl.options);
  const needle = valueOrLabel.trim();
  const matched =
    options.find((o) => o.value === needle) ??
    options.find((o) => (o.textContent || '').trim() === needle) ??
    options.find((o) => (o.textContent || '').trim().toLowerCase().includes(needle.toLowerCase()));

  if (!matched) {
    throw new Error(`Option "${valueOrLabel}" not found in <select>.`);
  }

  const proto =
    (win as unknown as { HTMLSelectElement?: typeof HTMLSelectElement }).HTMLSelectElement
      ?.prototype ?? HTMLSelectElement.prototype;
  const desc = Object.getOwnPropertyDescriptor(proto, 'value');
  if (desc?.set) {
    desc.set.call(selectEl, matched.value);
  } else {
    selectEl.value = matched.value;
  }
  matched.selected = true;

  selectEl.dispatchEvent(new win.Event('input', { bubbles: true, composed: true }));
  selectEl.dispatchEvent(new win.Event('change', { bubbles: true, composed: true }));
}

function setCheckboxState(el: Element, win: DomWindow, wantChecked: boolean): void {
  const tag = el.tagName.toLowerCase();
  if (tag === 'input') {
    const input = el as HTMLInputElement;
    const type = (input.getAttribute('type') || '').toLowerCase();
    if (type === 'checkbox' || type === 'radio') {
      if (Boolean(input.checked) !== wantChecked) {
        if (typeof input.click === 'function') {
          input.click();
        } else {
          input.checked = wantChecked;
          input.dispatchEvent(new win.Event('input', { bubbles: true }));
          input.dispatchEvent(new win.Event('change', { bubbles: true }));
        }
      }
      return;
    }
  }
  const ariaChecked = el.getAttribute('aria-checked');
  if ((ariaChecked === 'true') !== wantChecked) {
    dispatchPointerAndMouseSequence(el, win, scrollAndMeasureElement(el), 'click');
  }
}

function pressKeyOnDocument(
  doc: Document,
  win: DomWindow,
  keyInput: string,
  targetEl?: Element | null,
  modifiers?: KeyModifier[],
): void {
  const target = targetEl ?? doc.activeElement ?? doc.body ?? doc.documentElement;
  if (!target) return;

  if (targetEl && typeof (targetEl as HTMLElement).focus === 'function') {
    (targetEl as HTMLElement).focus({ preventScroll: true });
  }

  const def = KEY_DEFINITIONS[keyInput] ?? {
    key: keyInput,
    code: keyInput.length === 1 ? `Key${keyInput.toUpperCase()}` : keyInput,
    keyCode: keyInput.length === 1 ? keyInput.toUpperCase().charCodeAt(0) : 0,
  };
  const mods = modifierFlags(modifiers);

  const keyInit: KeyboardEventInit = {
    bubbles: true,
    cancelable: true,
    composed: true,
    key: def.key,
    code: def.code,
    keyCode: def.keyCode,
    which: def.keyCode,
    ...mods,
  };

  const notCancelled = target.dispatchEvent(new win.KeyboardEvent('keydown', keyInit));
  if (def.key.length === 1 || def.key === 'Enter') {
    target.dispatchEvent(new win.KeyboardEvent('keypress', keyInit));
  }

  // Trigger native form submission when pressing Enter inside a single-line <input>
  if (notCancelled && def.key === 'Enter') {
    const tag = target.tagName?.toLowerCase();
    if (tag === 'input') {
      const form = (target as HTMLInputElement).form;
      if (form) {
        if (typeof form.requestSubmit === 'function') {
          form.requestSubmit();
        } else {
          form.dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }));
        }
      }
    } else if (tag === 'button' || tag === 'a') {
      (target as HTMLElement).click?.();
    }
  }

  target.dispatchEvent(new win.KeyboardEvent('keyup', keyInit));
}

function createSyntheticDragEvent(
  win: DomWindow,
  type: string,
  init: MouseEventInit,
  dataTransfer: DataTransfer | undefined,
): Event {
  const DragEventCtor = (win as Window & { DragEvent?: typeof DragEvent }).DragEvent;
  let ev: Event;
  if (DragEventCtor) {
    try {
      ev = new DragEventCtor(type, { ...init, dataTransfer } as DragEventInit);
    } catch {
      ev = new win.MouseEvent(type, init);
    }
  } else {
    ev = new win.MouseEvent(type, init);
  }
  if (dataTransfer && (ev as DragEvent).dataTransfer !== dataTransfer) {
    try {
      Object.defineProperty(ev, 'dataTransfer', {
        value: dataTransfer,
        enumerable: true,
        configurable: true,
      });
    } catch {
      // Ignore if read-only native DragEvent already populated dataTransfer
    }
  }
  return ev;
}

function createDataTransferInstance(
  win: DomWindow,
  initialEntries?: Array<{ format: string; data: string }>,
): DataTransfer | undefined {
  const DataTransferCtor =
    (win as Window & { DataTransfer?: typeof DataTransfer }).DataTransfer ??
    globalThis.DataTransfer;
  let dt: DataTransfer | undefined;
  if (DataTransferCtor) {
    try {
      dt = new DataTransferCtor();
    } catch {
      dt = undefined;
    }
  }
  if (!dt) {
    const map = new Map<string, string>();
    dt = {
      dropEffect: 'move',
      effectAllowed: 'all',
      files: [] as unknown as FileList,
      items: [] as unknown as DataTransferItemList,
      get types() {
        return [...map.keys()];
      },
      clearData(format?: string) {
        if (format) map.delete(format);
        else map.clear();
      },
      getData(format: string) {
        return map.get(format) ?? '';
      },
      setData(format: string, data: string) {
        map.set(format, String(data));
      },
      setDragImage() {},
    } as DataTransfer;
  }
  if (initialEntries) {
    for (const entry of initialEntries) {
      try {
        dt.setData(entry.format, entry.data);
      } catch {
        // Ignore unsupported custom MIME in restricted DataTransfer
      }
    }
  }
  return dt;
}

function serializeDataTransfer(dt: DataTransfer | undefined): Array<{ format: string; data: string }> {
  if (!dt) return [];
  const entries: Array<{ format: string; data: string }> = [];
  const types = Array.from(dt.types ?? []);
  const candidateTypes = types.length > 0 ? types : ['text/plain', 'text/uri-list', 'text/html'];
  for (const fmt of candidateTypes) {
    try {
      const val = dt.getData(fmt);
      if (val || types.includes(fmt)) {
        entries.push({ format: fmt, data: val });
      }
    } catch {
      // Ignore
    }
  }
  return entries;
}

function dispatchDragSequence(
  sourceEl: Element,
  win: DomWindow,
  startCoords: { x: number; y: number },
  dropTarget: Element,
  endCoords: { x: number; y: number },
  steps = 8,
  modifiers?: KeyModifier[],
): void {
  const mods = modifierFlags(modifiers);
  const totalSteps = Math.min(Math.max(steps, 1), 100);
  const PointerCtor = (win as Window & { PointerEvent?: typeof PointerEvent }).PointerEvent;
  const dt = createDataTransferInstance(win);
  const doc = sourceEl.ownerDocument;

  const mkMouseInit = (x: number, y: number, buttons: number): MouseEventInit => ({
    bubbles: true,
    cancelable: true,
    composed: true,
    view: win,
    clientX: x,
    clientY: y,
    screenX: x,
    screenY: y,
    button: 0,
    buttons,
    ...mods,
  });

  const startHoverInit = mkMouseInit(startCoords.x, startCoords.y, 0);
  if (PointerCtor) {
    sourceEl.dispatchEvent(
      new PointerCtor('pointerover', {
        ...startHoverInit,
        pointerId: 1,
        isPrimary: true,
        pointerType: 'mouse',
      }),
    );
    sourceEl.dispatchEvent(
      new PointerCtor('pointerenter', {
        ...startHoverInit,
        bubbles: false,
        pointerId: 1,
        isPrimary: true,
        pointerType: 'mouse',
      }),
    );
    sourceEl.dispatchEvent(
      new PointerCtor('pointermove', {
        ...startHoverInit,
        pointerId: 1,
        isPrimary: true,
        pointerType: 'mouse',
      }),
    );
  }
  sourceEl.dispatchEvent(new win.MouseEvent('mouseover', startHoverInit));
  sourceEl.dispatchEvent(new win.MouseEvent('mouseenter', { ...startHoverInit, bubbles: false }));
  sourceEl.dispatchEvent(new win.MouseEvent('mousemove', startHoverInit));

  const pressInit = mkMouseInit(startCoords.x, startCoords.y, 1);
  if (PointerCtor) {
    sourceEl.dispatchEvent(
      new PointerCtor('pointerdown', {
        ...pressInit,
        pointerId: 1,
        isPrimary: true,
        pointerType: 'mouse',
      }),
    );
  }
  const mousedownNotCancelled = sourceEl.dispatchEvent(new win.MouseEvent('mousedown', pressInit));

  let html5DragActive = false;
  if (mousedownNotCancelled) {
    html5DragActive = sourceEl.dispatchEvent(
      createSyntheticDragEvent(win, 'dragstart', pressInit, dt),
    );
  }

  let enteredDropTarget = false;
  for (let i = 1; i <= totalSteps; i++) {
    const cx = Math.round(startCoords.x + ((endCoords.x - startCoords.x) * i) / totalSteps);
    const cy = Math.round(startCoords.y + ((endCoords.y - startCoords.y) * i) / totalSteps);
    const moveInit = mkMouseInit(cx, cy, 1);
    const hitMid =
      i < totalSteps && doc && typeof doc.elementFromPoint === 'function'
        ? doc.elementFromPoint(cx, cy)
        : null;
    const stepTarget = i === totalSteps ? dropTarget : (hitMid ?? sourceEl);

    if (i === totalSteps && !enteredDropTarget) {
      enteredDropTarget = true;
      if (dropTarget !== sourceEl) {
        if (PointerCtor) {
          dropTarget.dispatchEvent(
            new PointerCtor('pointerover', {
              ...moveInit,
              pointerId: 1,
              isPrimary: true,
              pointerType: 'mouse',
            }),
          );
          dropTarget.dispatchEvent(
            new PointerCtor('pointerenter', {
              ...moveInit,
              bubbles: false,
              pointerId: 1,
              isPrimary: true,
              pointerType: 'mouse',
            }),
          );
        }
        dropTarget.dispatchEvent(new win.MouseEvent('mouseover', moveInit));
        dropTarget.dispatchEvent(
          new win.MouseEvent('mouseenter', { ...moveInit, bubbles: false }),
        );
      }
      if (html5DragActive) {
        dropTarget.dispatchEvent(createSyntheticDragEvent(win, 'dragenter', moveInit, dt));
      }
    }

    if (PointerCtor) {
      stepTarget.dispatchEvent(
        new PointerCtor('pointermove', {
          ...moveInit,
          pointerId: 1,
          isPrimary: true,
          pointerType: 'mouse',
        }),
      );
    }
    stepTarget.dispatchEvent(new win.MouseEvent('mousemove', moveInit));

    if (html5DragActive) {
      sourceEl.dispatchEvent(createSyntheticDragEvent(win, 'drag', moveInit, dt));
      stepTarget.dispatchEvent(createSyntheticDragEvent(win, 'dragover', moveInit, dt));
    }
  }

  const releaseInit = mkMouseInit(endCoords.x, endCoords.y, 0);
  if (html5DragActive) {
    dropTarget.dispatchEvent(createSyntheticDragEvent(win, 'drop', releaseInit, dt));
    sourceEl.dispatchEvent(createSyntheticDragEvent(win, 'dragend', releaseInit, dt));
  }

  if (PointerCtor) {
    dropTarget.dispatchEvent(
      new PointerCtor('pointerup', {
        ...releaseInit,
        pointerId: 1,
        isPrimary: true,
        pointerType: 'mouse',
      }),
    );
  }
  dropTarget.dispatchEvent(new win.MouseEvent('mouseup', releaseInit));
}

export function startCrossFrameL1Drag(
  doc: Document,
  input: {
    ref?: string;
    locator?: ElementLocator;
    frameId?: number;
    modifiers?: KeyModifier[];
  },
): {
  sourceRef: string;
  coords: { x: number; y: number };
  html5DragActive: boolean;
  dataTransferEntries: Array<{ format: string; data: string }>;
} {
  const win = doc.defaultView as DomWindow | null;
  if (!win) throw new Error('Document has no active window view.');
  const { el, ref } = resolveTargetElement(doc, {
    kind: 'drag',
    ref: input.ref,
    locator: input.locator,
    frameId: input.frameId,
  });
  const elWin = (el.ownerDocument?.defaultView ?? win) as DomWindow;
  const coords = scrollAndMeasureElement(el);
  const mods = modifierFlags(input.modifiers);
  const PointerCtor = (elWin as Window & { PointerEvent?: typeof PointerEvent }).PointerEvent;
  const dt = createDataTransferInstance(elWin);

  const hoverInit: MouseEventInit = {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: elWin,
    clientX: coords.x,
    clientY: coords.y,
    screenX: coords.x,
    screenY: coords.y,
    button: 0,
    buttons: 0,
    ...mods,
  };
  if (PointerCtor) {
    el.dispatchEvent(new PointerCtor('pointerover', { ...hoverInit, pointerId: 1, isPrimary: true, pointerType: 'mouse' }));
    el.dispatchEvent(new PointerCtor('pointerenter', { ...hoverInit, bubbles: false, pointerId: 1, isPrimary: true, pointerType: 'mouse' }));
    el.dispatchEvent(new PointerCtor('pointermove', { ...hoverInit, pointerId: 1, isPrimary: true, pointerType: 'mouse' }));
  }
  el.dispatchEvent(new elWin.MouseEvent('mouseover', hoverInit));
  el.dispatchEvent(new elWin.MouseEvent('mouseenter', { ...hoverInit, bubbles: false }));
  el.dispatchEvent(new elWin.MouseEvent('mousemove', hoverInit));

  const pressInit: MouseEventInit = { ...hoverInit, buttons: 1 };
  if (PointerCtor) {
    el.dispatchEvent(new PointerCtor('pointerdown', { ...pressInit, pointerId: 1, isPrimary: true, pointerType: 'mouse' }));
  }
  const mousedownNotCancelled = el.dispatchEvent(new elWin.MouseEvent('mousedown', pressInit));
  let html5DragActive = false;
  if (mousedownNotCancelled) {
    html5DragActive = el.dispatchEvent(
      createSyntheticDragEvent(elWin, 'dragstart', pressInit, dt),
    );
    if (html5DragActive) {
      el.dispatchEvent(createSyntheticDragEvent(elWin, 'drag', pressInit, dt));
    }
  }

  return {
    sourceRef: ref,
    coords: { x: coords.x, y: coords.y },
    html5DragActive,
    dataTransferEntries: serializeDataTransfer(dt),
  };
}

export function finishCrossFrameL1Drag(
  doc: Document,
  input: {
    toRef?: string;
    toLocator?: ElementLocator;
    deltaX?: number;
    deltaY?: number;
    steps?: number;
    frameId?: number;
    modifiers?: KeyModifier[];
    html5DragActive: boolean;
    dataTransferEntries: Array<{ format: string; data: string }>;
  },
): { destRef: string; coords: { x: number; y: number } } {
  const win = doc.defaultView as DomWindow | null;
  if (!win) throw new Error('Document has no active window view.');
  const dest = resolveTargetElement(doc, {
    kind: 'drag',
    ref: input.toRef,
    locator: input.toLocator,
    frameId: input.frameId,
  });
  const elWin = (dest.el.ownerDocument?.defaultView ?? win) as DomWindow;
  scrollElementIntoViewFast(dest.el, 'nearest');
  const center = measureElementCenter(dest.el);
  const endCoords = {
    x: Math.round(center.x + (input.deltaX ?? 0)),
    y: Math.round(center.y + (input.deltaY ?? 0)),
  };
  const mods = modifierFlags(input.modifiers);
  const PointerCtor = (elWin as Window & { PointerEvent?: typeof PointerEvent }).PointerEvent;
  const dt = createDataTransferInstance(elWin, input.dataTransferEntries);
  const totalSteps = Math.min(Math.max(input.steps ?? 4, 1), 100);

  const mkInit = (x: number, y: number, buttons: number): MouseEventInit => ({
    bubbles: true,
    cancelable: true,
    composed: true,
    view: elWin,
    clientX: x,
    clientY: y,
    screenX: x,
    screenY: y,
    button: 0,
    buttons,
    ...mods,
  });

  const enterInit = mkInit(endCoords.x, endCoords.y, 1);
  if (PointerCtor) {
    dest.el.dispatchEvent(new PointerCtor('pointerover', { ...enterInit, pointerId: 1, isPrimary: true, pointerType: 'mouse' }));
    dest.el.dispatchEvent(new PointerCtor('pointerenter', { ...enterInit, bubbles: false, pointerId: 1, isPrimary: true, pointerType: 'mouse' }));
  }
  dest.el.dispatchEvent(new elWin.MouseEvent('mouseover', enterInit));
  dest.el.dispatchEvent(new elWin.MouseEvent('mouseenter', { ...enterInit, bubbles: false }));
  if (input.html5DragActive) {
    dest.el.dispatchEvent(createSyntheticDragEvent(elWin, 'dragenter', enterInit, dt));
  }

  for (let i = 1; i <= totalSteps; i++) {
    const moveInit = mkInit(endCoords.x, endCoords.y, 1);
    if (PointerCtor) {
      dest.el.dispatchEvent(new PointerCtor('pointermove', { ...moveInit, pointerId: 1, isPrimary: true, pointerType: 'mouse' }));
    }
    dest.el.dispatchEvent(new elWin.MouseEvent('mousemove', moveInit));
    if (input.html5DragActive) {
      dest.el.dispatchEvent(createSyntheticDragEvent(elWin, 'dragover', moveInit, dt));
    }
  }

  const releaseInit = mkInit(endCoords.x, endCoords.y, 0);
  if (input.html5DragActive) {
    dest.el.dispatchEvent(createSyntheticDragEvent(elWin, 'drop', releaseInit, dt));
  }
  if (PointerCtor) {
    dest.el.dispatchEvent(new PointerCtor('pointerup', { ...releaseInit, pointerId: 1, isPrimary: true, pointerType: 'mouse' }));
  }
  dest.el.dispatchEvent(new elWin.MouseEvent('mouseup', releaseInit));

  return { destRef: dest.ref, coords: endCoords };
}

export function endCrossFrameL1DragSource(
  doc: Document,
  input: {
    ref?: string;
    frameId?: number;
    modifiers?: KeyModifier[];
    html5DragActive: boolean;
    dataTransferEntries: Array<{ format: string; data: string }>;
  },
): void {
  if (!input.html5DragActive || !input.ref) return;
  const win = doc.defaultView as DomWindow | null;
  if (!win) return;
  const el = getElementByRef(doc, input.ref, input.frameId ?? 0);
  if (!el) return;
  const elWin = (el.ownerDocument?.defaultView ?? win) as DomWindow;
  const dt = createDataTransferInstance(elWin, input.dataTransferEntries);
  const center = measureElementCenter(el);
  const mods = modifierFlags(input.modifiers);
  el.dispatchEvent(
    createSyntheticDragEvent(
      elWin,
      'dragend',
      {
        bubbles: true,
        cancelable: true,
        composed: true,
        view: elWin,
        clientX: center.x,
        clientY: center.y,
        screenX: center.x,
        screenY: center.y,
        button: 0,
        buttons: 0,
        ...mods,
      },
      dt,
    ),
  );
}

function base64ToUint8Array(base64: string): Uint8Array {
  if (typeof atob === 'function') {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }
  return new Uint8Array(Buffer.from(base64, 'base64'));
}

function uploadFilesToInput(
  el: Element,
  win: DomWindow,
  uploadedFiles: UploadedFilePayload[],
): void {
  if (!isFileInputElement(el)) {
    throw new Error('Target element for `upload` must be `<input type="file">`.');
  }
  if (!uploadedFiles || uploadedFiles.length === 0) {
    throw new Error('No file payload provided for `upload`.');
  }

  const input = el as HTMLInputElement;
  const prevValue = input.value;
  const DataTransferCtor =
    (win as Window & { DataTransfer?: typeof DataTransfer }).DataTransfer ??
    globalThis.DataTransfer;
  const FileCtor = (win as Window & { File?: typeof File }).File ?? globalThis.File;

  const dt = new DataTransferCtor();
  for (const f of uploadedFiles) {
    const bytes = base64ToUint8Array(f.base64);
    const fileObj = new FileCtor([bytes as unknown as BlobPart], f.name, { type: f.mimeType });
    dt.items.add(fileObj);
  }

  const proto =
    (win as unknown as { HTMLInputElement?: typeof HTMLInputElement }).HTMLInputElement
      ?.prototype ?? HTMLInputElement.prototype;
  const desc = Object.getOwnPropertyDescriptor(proto, 'files');
  if (desc?.set) {
    desc.set.call(input, dt.files);
  } else {
    Object.defineProperty(input, 'files', {
      value: dt.files,
      configurable: true,
    });
  }

  // Invalidate React 16-19 internal _valueTracker so synthetic onChange fires reliably
  // (including Semi Design / Ant Design upload components & same-filename re-uploads).
  const tracker = (
    input as HTMLInputElement & { _valueTracker?: { setValue: (v: string) => void } }
  )._valueTracker;
  if (tracker && typeof tracker.setValue === 'function') {
    tracker.setValue(
      prevValue === input.value
        ? input.value === ''
          ? '__brem_file_change__'
          : ''
        : prevValue,
    );
  }

  input.dispatchEvent(new win.Event('input', { bubbles: true, composed: true }));
  input.dispatchEvent(new win.Event('change', { bubbles: true, composed: true }));
}

function isSameTabTargetAttr(
  rawTarget: string | null | undefined,
  frameId: number,
  doc?: Document,
): boolean {
  const explicit = (rawTarget || '').trim();
  const baseTarget =
    explicit === ''
      ? (doc?.querySelector?.('base[target]')?.getAttribute?.('target') || '').trim()
      : '';
  const target = (explicit || baseTarget).toLowerCase();
  if (frameId === 0) {
    return target === '' || target === '_self' || target === '_top' || target === '_parent';
  }
  return target === '_top';
}

function getAnchorHrefAttr(anchor: Element): string {
  return (anchor.getAttribute('href') ?? anchor.getAttribute('xlink:href') ?? '').trim();
}

function findClosestAnchorWithHref(el: Element | null, composedPath?: EventTarget[]): Element | null {
  if (el) {
    const direct = el.closest?.('a, area') ?? null;
    if (direct && getAnchorHrefAttr(direct)) {
      return direct;
    }
  }
  if (composedPath) {
    for (const node of composedPath) {
      if (node && typeof node === 'object' && 'tagName' in node && 'getAttribute' in node) {
        const elem = node as Element;
        const tag = elem.tagName?.toLowerCase?.();
        if ((tag === 'a' || tag === 'area') && getAnchorHrefAttr(elem)) {
          return elem;
        }
      }
    }
  }
  return null;
}

function isSameTabNavigableAnchor(
  el: Element | null,
  doc: Document,
  frameId = 0,
  modifiers?: KeyModifier[],
  composedPath?: EventTarget[],
  currentHrefOverride?: string,
): boolean {
  if (!el && !composedPath?.length) return false;
  if (modifiers && modifiers.length > 0) return false;
  const anchor = findClosestAnchorWithHref(el, composedPath);
  if (!anchor) return false;
  if (anchor.hasAttribute('download')) return false;
  if (!isSameTabTargetAttr(anchor.getAttribute('target'), frameId, doc)) return false;

  const rawHref = getAnchorHrefAttr(anchor);
  if (!rawHref || rawHref.startsWith('#')) return false;
  if (/^(?:javascript|mailto|tel|sms|blob|data):/i.test(rawHref)) return false;

  const currentHref = currentHrefOverride ?? (doc.defaultView?.location?.href || doc.baseURI || '');
  if (!currentHref) return true;
  try {
    const prev = new URL(currentHref);
    const next = new URL(rawHref, doc.baseURI || currentHref);
    if (next.protocol !== 'http:' && next.protocol !== 'https:' && next.protocol !== 'file:') {
      return false;
    }
    const hasHash = Boolean(next.hash) || rawHref.includes('#');
    const isSameDocHash =
      hasHash &&
      prev.origin === next.origin &&
      prev.pathname === next.pathname &&
      prev.search === next.search;
    return !isSameDocHash;
  } catch {
    return false;
  }
}

function isSameTabNavigableForm(
  form: HTMLFormElement | null,
  submitter: Element | null,
  doc: Document,
  frameId = 0,
): boolean {
  if (!form) return false;
  const method = (
    submitter?.getAttribute?.('formmethod') ||
    form.getAttribute('method') ||
    ''
  )
    .trim()
    .toLowerCase();
  if (method === 'dialog') return false;
  const action = (
    submitter?.getAttribute?.('formaction') ||
    form.getAttribute('action') ||
    ''
  ).trim();
  if (action && /^(?:javascript|mailto|tel|sms|blob|data):/i.test(action)) {
    return false;
  }
  const targetAttr = submitter?.getAttribute?.('formtarget') ?? form.getAttribute('target');
  return isSameTabTargetAttr(targetAttr, frameId, doc);
}

function isSameTabSubmitControl(
  el: Element | null,
  doc: Document,
  frameId = 0,
  kind: ActKind = 'click',
): boolean {
  if (!el) return false;
  const tag = el.tagName?.toLowerCase();
  if (kind === 'press' && tag === 'input') {
    const form = (el as HTMLInputElement).form;
    return isSameTabNavigableForm(form, null, doc, frameId);
  }
  const submitBtn = el.closest?.('button, input') as
    | HTMLButtonElement
    | HTMLInputElement
    | null;
  if (!submitBtn) return false;
  const btnTag = submitBtn.tagName.toLowerCase();
  const btnType = (submitBtn.getAttribute('type') || '').trim().toLowerCase();
  const isSubmit =
    (btnTag === 'button' && (btnType === '' || btnType === 'submit')) ||
    (btnTag === 'input' && (btnType === 'submit' || btnType === 'image'));
  if (!isSubmit) return false;
  const form = submitBtn.form ?? (submitBtn.closest?.('form') as HTMLFormElement | null);
  return isSameTabNavigableForm(form, submitBtn, doc, frameId);
}

/**
 * Predict whether dispatching `kind` on `el` (e.g. L2 CDP click/Enter) may trigger a
 * same-tab document navigation so the coordinator can watch briefly for browser navigation events.
 */
export function mayElementTriggerSameTabNavigation(
  el: Element | null,
  doc: Document,
  frameId = 0,
  kind: ActKind = 'click',
  modifiers?: KeyModifier[],
  key?: string,
): boolean {
  if (kind === 'click') {
    return (
      isSameTabNavigableAnchor(el, doc, frameId, modifiers) ||
      isSameTabSubmitControl(el, doc, frameId, 'click')
    );
  }
  if (kind === 'press' && key === 'Enter') {
    return (
      isSameTabNavigableAnchor(el, doc, frameId, modifiers) ||
      isSameTabSubmitControl(el, doc, frameId, 'press')
    );
  }
  return false;
}

function runWithNavigationObservation(
  el: Element | null,
  doc: Document,
  win: DomWindow,
  frameId: number,
  modifiers: KeyModifier[] | undefined,
  dispatch: () => void,
): boolean {
  const preHref = doc.defaultView?.location?.href || doc.baseURI || '';
  const candidateAnchorNav = isSameTabNavigableAnchor(el, doc, frameId, modifiers, undefined, preHref);
  const capturedClicks: Event[] = [];
  const capturedSubmits: Event[] = [];
  let unloadTriggered = false;

  const onClickCapture = (ev: Event) => {
    capturedClicks.push(ev);
  };
  const onSubmitCapture = (ev: Event) => {
    capturedSubmits.push(ev);
  };
  const onUnload = () => {
    unloadTriggered = true;
  };

  // Capture-phase listeners grab the Event reference BEFORE any target/bubble listener can call
  // `event.stopPropagation()`, then we inspect `ev.defaultPrevented` AFTER `dispatch()` returns!
  win.addEventListener('click', onClickCapture, true);
  win.addEventListener('submit', onSubmitCapture, true);
  win.addEventListener('beforeunload', onUnload, false);
  win.addEventListener('pagehide', onUnload, false);
  try {
    dispatch();
  } finally {
    win.removeEventListener('click', onClickCapture, true);
    win.removeEventListener('submit', onSubmitCapture, true);
    win.removeEventListener('beforeunload', onUnload, false);
    win.removeEventListener('pagehide', onUnload, false);
  }

  if (unloadTriggered) return true;

  const ElementCtor = (win as Window & { Element?: typeof Element }).Element ?? Element;
  for (const ev of capturedClicks) {
    if (ev.defaultPrevented) continue;
    const path = typeof ev.composedPath === 'function' ? ev.composedPath() : undefined;
    const targetEl =
      ev.target && typeof ElementCtor === 'function' && ev.target instanceof ElementCtor
        ? (ev.target as Element)
        : null;
    if (
      (ev.target === el && candidateAnchorNav) ||
      isSameTabNavigableAnchor(targetEl, doc, frameId, modifiers, path, preHref)
    ) {
      return true;
    }
  }

  for (const ev of capturedSubmits) {
    if (ev.defaultPrevented) continue;
    const form = ev.target as HTMLFormElement | null;
    const submitter = (ev as SubmitEvent).submitter ?? null;
    if (isSameTabNavigableForm(form, submitter, doc, frameId)) {
      return true;
    }
  }

  return false;
}

/**
 * Execute an L1 DOM action on `doc` synchronously (<5ms).
 */
export function executeL1Action(doc: Document, input: L1ActInput): L1ActOutput {
  const win = doc.defaultView as DomWindow | null;
  if (!win) {
    throw new Error('Document has no active window view.');
  }

  if (input.kind === 'press' && !input.ref && !input.locator) {
    if (!input.key) throw new Error('`press` action requires `key` (e.g. "Enter").');
    const frameId = input.frameId ?? 0;
    const navigationExpected =
      input.key === 'Enter'
        ? runWithNavigationObservation(
            doc.activeElement,
            doc,
            win,
            frameId,
            input.modifiers,
            () => pressKeyOnDocument(doc, win, input.key!, null, input.modifiers),
          )
        : (pressKeyOnDocument(doc, win, input.key, null, input.modifiers), false);
    return {
      targetRef: 'activeElement',
      ...(navigationExpected ? { navigationExpected: true } : {}),
    };
  }

  if (input.kind === 'scroll' && !input.ref && !input.locator) {
    const dx = input.scrollX ?? 0;
    const dy = input.scrollY ?? 500;
    win.scrollBy?.(dx, dy);
    return { targetRef: 'window' };
  }

  const { el, ref } = resolveTargetElement(doc, input);
  const elDoc = el.ownerDocument ?? doc;
  const elWin = (elDoc.defaultView ?? win) as DomWindow;
  const rect =
    input.kind === 'upload' ? measureElementCenter(el) : scrollAndMeasureElement(el);
  const frameId = input.frameId ?? 0;
  let navigationExpected = false;

  switch (input.kind) {
    case 'click':
      navigationExpected = runWithNavigationObservation(
        el,
        elDoc,
        elWin,
        frameId,
        input.modifiers,
        () => dispatchPointerAndMouseSequence(el, elWin, rect, 'click', input.modifiers),
      );
      break;

    case 'dblclick':
    case 'rightclick':
    case 'hover':
      dispatchPointerAndMouseSequence(el, elWin, rect, input.kind, input.modifiers);
      break;

    case 'drag': {
      let dropTarget: Element;
      let startCoords: { x: number; y: number };
      let endCoords: { x: number; y: number };
      let targetLabel: string;

      if (input.toRef || input.toLocator) {
        const dest = resolveTargetElement(doc, {
          kind: 'drag',
          ref: input.toRef,
          locator: input.toLocator,
          frameId: input.frameId,
        });
        scrollElementIntoViewFast(el, 'nearest');
        scrollElementIntoViewFast(dest.el, 'nearest');
        const srcCenter = measureElementCenter(el);
        const destCenter = measureElementCenter(dest.el);
        startCoords = { x: srcCenter.x, y: srcCenter.y };
        endCoords = {
          x: Math.round(destCenter.x + (input.deltaX ?? 0)),
          y: Math.round(destCenter.y + (input.deltaY ?? 0)),
        };
        dropTarget = dest.el;
        targetLabel = `${ref} -> ${dest.ref}`;
      } else if (input.deltaX !== undefined || input.deltaY !== undefined) {
        startCoords = { x: rect.x, y: rect.y };
        endCoords = {
          x: Math.round(rect.x + (input.deltaX ?? 0)),
          y: Math.round(rect.y + (input.deltaY ?? 0)),
        };
        const hit =
          typeof elDoc.elementFromPoint === 'function'
            ? elDoc.elementFromPoint(endCoords.x, endCoords.y)
            : null;
        dropTarget = hit ?? elDoc.body ?? el;
        targetLabel = `${ref} -> (${input.deltaX ?? 0}, ${input.deltaY ?? 0})`;
      } else {
        throw new Error(
          'Action "drag" requires either `toRef`/`toLocator` or `deltaX`/`deltaY`.',
        );
      }

      dispatchDragSequence(
        el,
        elWin,
        startCoords,
        dropTarget,
        endCoords,
        input.steps ?? 8,
        input.modifiers,
      );
      return { targetRef: targetLabel, rect };
    }

    case 'fill':
      fillElement(el, elWin, input.value ?? '', input.clearFirst ?? true);
      break;

    case 'type':
      fillElement(el, elWin, input.value ?? '', false);
      break;

    case 'select':
      selectOptionOnElement(el, elWin, input.value ?? '');
      break;

    case 'check':
      setCheckboxState(el, elWin, true);
      break;

    case 'uncheck':
      setCheckboxState(el, elWin, false);
      break;

    case 'press':
      if (!input.key) throw new Error('`press` action requires `key`.');
      if (input.key === 'Enter') {
        navigationExpected = runWithNavigationObservation(
          el,
          elDoc,
          elWin,
          frameId,
          input.modifiers,
          () => pressKeyOnDocument(elDoc, elWin, input.key!, el, input.modifiers),
        );
      } else {
        pressKeyOnDocument(elDoc, elWin, input.key, el, input.modifiers);
      }
      break;

    case 'scroll': {
      const dx = input.scrollX ?? 0;
      const dy = input.scrollY ?? 400;
      if (typeof (el as HTMLElement).scrollBy === 'function') {
        (el as HTMLElement).scrollBy(dx, dy);
      } else {
        (el as HTMLElement).scrollTop += dy;
        (el as HTMLElement).scrollLeft += dx;
      }
      el.dispatchEvent(new elWin.Event('scroll', { bubbles: true }));
      break;
    }

    case 'upload':
      uploadFilesToInput(el, elWin, input.uploadedFiles ?? []);
      break;
  }

  return {
    targetRef: ref,
    rect,
    ...(navigationExpected ? { navigationExpected: true } : {}),
  };
}
