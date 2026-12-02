import { createElement, Minus, Plus, type IconNode } from 'lucide';
import type { Cue, Track } from '../../shared/routine';
import type { PlayerState } from '../../shared/player-contract';
import { formatNumber, formatTime, t } from './i18n';

export function cueAtSeconds(track: Track, cue: Cue, seconds: number, duration: number): Cue | null {
  const end = Math.min(track.duration, duration);
  if (!Number.isFinite(seconds) || !Number.isFinite(duration) || !Number.isFinite(track.duration) || end <= 0) return null;
  const maximum = end - Math.min(0.001, end / 2);
  const position = Math.max(0, Math.min(maximum, seconds));
  if (cue.anchor.kind !== 'count') return { ...cue, anchor: { kind: cue.anchor.kind, seconds: position } };
  if (track.bpm === undefined || !Number.isFinite(track.bpm) || track.bpm <= 0 || !Number.isFinite(track.firstBeat)
    || track.firstBeat < 0 || track.firstBeat >= end) return null;
  let lastCount = Math.ceil((end - track.firstBeat) * track.bpm / 60);
  if (track.firstBeat + (lastCount - 1) * 60 / track.bpm >= end) lastCount -= 1;
  const count = Math.max(1, Math.min(lastCount, Math.round((position - track.firstBeat) * track.bpm / 60) + 1));
  return { ...cue, anchor: { kind: 'count', count } };
}

export function nextMoveCountdown(state: Pick<PlayerState, 'nextCue' | 'nextCueIn'>): string {
  if (!state.nextCue) return '';
  if (state.nextCueIn === null || !Number.isFinite(state.nextCueIn)) return t('nextWaiting');
  return t('nextIn', { time: formatTime(Math.ceil(Math.max(0, state.nextCueIn))) });
}

export function createClassMode(root: HTMLElement, exitButton: HTMLButtonElement,
  returnFocus: () => void, changed: (active: boolean) => void) {
  const owner = root.ownerDocument;
  let active = false;
  let disposed = false;
  let requestPending = false;
  let nativeEntered = false;
  const exitFullscreen = () => {
    if (owner.fullscreenElement !== root || typeof owner.exitFullscreen !== 'function') return;
    try { void owner.exitFullscreen().catch(() => {}); }
    catch {}
  };
  const leave = (restoreFocus = true) => {
    if (!active) return;
    active = false;
    nativeEntered = false;
    root.classList.toggle('class-mode', false);
    owner.documentElement.classList.toggle('class-mode-open', false);
    exitButton.hidden = true;
    changed(false);
    if (restoreFocus) returnFocus();
    exitFullscreen();
  };
  const fullscreenChanged = () => {
    if (owner.fullscreenElement === root) {
      nativeEntered = true;
      if (!active || disposed) exitFullscreen();
    } else if (nativeEntered) {
      nativeEntered = false;
      leave();
    }
  };
  const keydown = (event: KeyboardEvent) => {
    if (active && event.key === 'Escape') { event.preventDefault(); leave(); }
  };
  const exitClicked = () => leave();
  owner.addEventListener('fullscreenchange', fullscreenChanged);
  owner.addEventListener('keydown', keydown);
  exitButton.addEventListener('click', exitClicked);
  exitButton.hidden = true;
  return {
    enter(fullscreen = true): void {
      if (disposed) return;
      if (!active) {
        active = true;
        root.classList.toggle('class-mode', true);
        owner.documentElement.classList.toggle('class-mode-open', true);
        exitButton.hidden = false;
        changed(true);
        exitButton.focus({ preventScroll: true });
      }
      if (!fullscreen || typeof root.requestFullscreen !== 'function' || owner.fullscreenElement || requestPending) return;
      requestPending = true;
      try {
        void root.requestFullscreen().then(() => {
          requestPending = false;
          fullscreenChanged();
        }, () => { requestPending = false; });
      } catch { requestPending = false; }
    },
    exit: leave,
    dispose(): void {
      disposed = true;
      leave(false);
      owner.removeEventListener('fullscreenchange', fullscreenChanged);
      owner.removeEventListener('keydown', keydown);
      exitButton.removeEventListener('click', exitClicked);
    },
  };
}

export async function watchOfflineShell(
  serviceWorker: Pick<ServiceWorkerContainer, 'register' | 'ready'>,
  status: (value: 'pending' | 'ready' | 'failed') => void,
  updateWaiting: (waiting: boolean) => void,
): Promise<void> {
  status('pending');
  try {
    const registration = await serviceWorker.register('/sw.js');
    const update = () => updateWaiting(Boolean(registration.waiting));
    const watchInstallation = () => {
      update();
      const installing = registration.installing;
      installing?.addEventListener('statechange', () => {
        update();
        if (installing.state === 'redundant' && !registration.active) status('failed');
      });
    };
    registration.addEventListener('updatefound', watchInstallation);
    watchInstallation();
    await serviceWorker.ready;
    status('ready');
    update();
  } catch { status('failed'); }
}

type UpdateWorkers = Pick<ServiceWorkerContainer, 'getRegistration'>;

function settled(worker: ServiceWorker, states: readonly ServiceWorkerState[], timeout: number): Promise<ServiceWorkerState> {
  return new Promise(resolve => {
    const finish = () => { clearTimeout(timer); worker.removeEventListener('statechange', changed); resolve(worker.state); };
    const changed = () => { if (states.includes(worker.state)) finish(); };
    const timer = setTimeout(finish, timeout);
    worker.addEventListener('statechange', changed);
    changed();
  });
}

async function activeBuildId(registration: ServiceWorkerRegistration, timeout: number): Promise<string> {
  const active = registration.active;
  if (!active || await settled(active, ['activated', 'redundant'], timeout) !== 'activated') {
    throw new Error('update_unavailable');
  }
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    const cleanup = () => {
      clearTimeout(timer);
      channel.port1.onmessage = channel.port1.onmessageerror = null;
      channel.port1.close(); channel.port2.close();
    };
    const fail = (error: unknown) => { cleanup(); reject(error); };
    const timer = setTimeout(() => fail(new Error('update_timeout')), Math.min(timeout, 5_000));
    channel.port1.onmessage = (event: MessageEvent<unknown>) => {
      const data = event.data;
      if (!data || typeof data !== 'object' || !('buildId' in data) ||
        typeof data.buildId !== 'string' || !data.buildId.trim()) {
        fail(new Error('update_unavailable'));
        return;
      }
      cleanup();
      resolve(data.buildId);
    };
    channel.port1.onmessageerror = () => fail(new Error('update_unavailable'));
    try { active.postMessage({ type: 'GET_APP_BUILD' }, [channel.port2]); }
    catch (error) { fail(error); }
  });
}

export async function checkForAppUpdate(
  serviceWorker: UpdateWorkers, runningBuildId: string, timeout = 120_000,
): Promise<'current' | 'waiting' | 'reload'> {
  if (typeof runningBuildId !== 'string' || !runningBuildId.trim()) throw new Error('update_unavailable');
  const registration = await serviceWorker.getRegistration();
  if (!registration) throw new Error('update_unavailable');
  let installing = registration.installing;
  const found = () => { installing = registration.installing ?? installing; };
  registration.addEventListener('updatefound', found);
  try {
    await registration.update();
    found();
    if (installing) {
      const state = await settled(installing, ['installed', 'activated', 'redundant'], timeout);
      if (state === 'redundant') throw new Error('update_failed');
      if (state !== 'installed' && state !== 'activated') throw new Error('update_timeout');
    }
    if (registration.waiting) return 'waiting';
    return await activeBuildId(registration, timeout) === runningBuildId ? 'current' : 'reload';
  } finally { registration.removeEventListener('updatefound', found); }
}

export async function activateAppUpdate(serviceWorker: UpdateWorkers, runningBuildId: string, timeout = 30_000): Promise<void> {
  if (typeof runningBuildId !== 'string' || !runningBuildId.trim()) throw new Error('update_unavailable');
  const registration = await serviceWorker.getRegistration();
  if (!registration) throw new Error('update_unavailable');
  const waiting = registration.waiting;
  if (!waiting) {
    if (await activeBuildId(registration, timeout) !== runningBuildId) return;
    throw new Error('update_unavailable');
  }
  const activated = settled(waiting, ['activated', 'redundant'], timeout);
  waiting.postMessage({ type: 'ACTIVATE_UPDATE' });
  if (await activated !== 'activated') throw new Error('update_failed');
}

export function createTransportOperation(changed: () => void, failed: (error: unknown) => void) {
  let generation = 0;
  let pending = false;
  return {
    get pending(): boolean { return pending; },
    async run(action: (current: () => boolean) => Promise<void>): Promise<void> {
      if (pending) return;
      const operation = ++generation;
      const current = () => operation === generation;
      pending = true;
      changed();
      try { await action(current); }
      catch (error) { if (current()) failed(error); }
      finally { if (current()) { pending = false; changed(); } }
    },
    cancel(action: () => void): void {
      generation += 1;
      pending = false;
      try { action(); }
      catch (error) { failed(error); }
      finally { changed(); }
    },
  };
}

export function element<Tag extends keyof HTMLElementTagNameMap>(tag: Tag, className = '', text?: string): HTMLElementTagNameMap[Tag] {
  const result = document.createElement(tag);
  result.className = className;
  if (text !== undefined) result.textContent = text;
  return result;
}

export function iconButton(label: string, icon: IconNode, action: () => void, showLabel = false): HTMLButtonElement {
  const button = element('button', showLabel ? 'button labeled' : 'button icon-button');
  button.type = 'button';
  button.title = label;
  button.setAttribute('aria-label', label);
  setButtonIcon(button, icon);
  if (showLabel) button.append(element('span', '', label));
  button.addEventListener('click', action);
  return button;
}

export function setButtonIcon(button: HTMLElement, icon: IconNode): void {
  button.querySelector('svg')?.remove();
  button.prepend(createElement(icon, { width: 22, height: 22, 'aria-hidden': 'true', 'stroke-width': 1.8 }));
}

export function actionMenu(label: string, icon: IconNode, showLabel = false) {
  const menu = element('details', 'command-menu');
  const trigger = element('summary', `button${showLabel ? '' : ' icon-button'}`);
  trigger.title = label; trigger.setAttribute('aria-label', label);
  if (typeof document.createElementNS === 'function') setButtonIcon(trigger, icon);
  trigger.append(element('span', showLabel ? '' : 'visually-hidden', label));
  trigger.addEventListener('click', event => {
    if (trigger.getAttribute('aria-disabled') === 'true') event.preventDefault();
  });
  const commands = element('div', 'command-menu-items');
  menu.append(trigger, commands);
  const closeMenu = () => { menu.open = false; };
  const outside = (event: Event) => {
    if (typeof Node !== 'undefined' && event.target instanceof Node && !menu.contains(event.target)) closeMenu();
  };
  document.addEventListener('pointerdown', outside);
  menu.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); closeMenu(); trigger.focus({ preventScroll: true }); }
  });
  commands.addEventListener('click', event => {
    if (!(event.target as HTMLElement)?.closest?.('button')) return;
    closeMenu();
    if (document.activeElement && commands.contains(document.activeElement)) trigger.focus({ preventScroll: true });
  });
  return { element: menu, trigger, commands, close: closeMenu, dispose: () => document.removeEventListener('pointerdown', outside) };
}

/**
 * The one button row every dialog uses: wraps instead of overlapping, stacks on narrow screens, and
 * pushes the button marked `danger` away from the primary action.
 */
export function dialogActions(...buttons: HTMLElement[]): HTMLDivElement {
  const row = element('div', 'dialog-actions');
  row.append(...buttons);
  return row;
}

export function field(label: string, control: HTMLElement): HTMLLabelElement {
  const wrapper = element('label', 'field');
  wrapper.append(element('span', 'field-label', label), control);
  return wrapper;
}

export function textInput(value: string, maximum: number, change: (value: string) => void): HTMLInputElement {
  const input = element('input');
  input.type = 'text';
  input.value = value;
  input.maxLength = maximum;
  input.addEventListener('input', () => change(input.value));
  return input;
}

export function numberInput(value: number, minimum: number, maximum: number, change: (value: number) => void, step = 'any'): HTMLInputElement {
  const input = element('input');
  input.type = 'number';
  input.inputMode = step === '1' ? 'numeric' : 'decimal';
  input.min = String(minimum);
  input.max = String(maximum);
  input.step = step;
  input.value = String(value);
  input.required = true;
  input.addEventListener('input', () => change(input.valueAsNumber));
  return input;
}

export function makeRange(label: string, minimum: number, maximum: number, value: number,
  change: (value: number) => void, unit: 'pixels' | 'percent' = 'percent', step = 1,
  committed?: (value: number) => void): HTMLLabelElement {
  const input = element('input');
  input.type = 'range';
  input.min = String(minimum);
  input.max = String(maximum);
  input.step = String(step);
  input.value = String(value);
  const output = element('output', 'range-value', t(unit, { count: formatNumber(value) }));
  const labelElement = field(label, input);
  labelElement.classList.add('range-field');
  labelElement.append(output);
  input.setAttribute('aria-valuetext', output.value);
  input.addEventListener('input', () => {
    output.value = t(unit, { count: formatNumber(input.valueAsNumber) });
    input.setAttribute('aria-valuetext', output.value);
    change(input.valueAsNumber);
  });
  if (committed) input.addEventListener('change', () => committed(input.valueAsNumber));
  return labelElement;
}

export interface NumberStepperOptions {
  label: string;
  value: number | undefined;
  min: number;
  max: number;
  step?: number;
  /** Digits kept after the decimal point (default 0). */
  decimals?: number;
  /** Suffix shown after the number, such as "s". */
  unit?: string;
  /** Text shown instead of the number when the value is 0 or empty, such as "off". */
  offLabel?: string;
  editable?: () => boolean;
  /** Hide the -/+ buttons (plain compact field). */
  buttons?: boolean;
  /**
   * Called when the text is emptied (no "off" label to fall back to). The returned value, if any,
   * is shown when the field settles (blur/Enter); otherwise the field stays blank.
   */
  onClear?: () => number | undefined;
  /** Called after a value settles (blur/Enter/-/+), for work that should not run on every keystroke. */
  committed?: () => void;
  change: (value: number) => void;
}

let stepperIds = 0;

/**
 * Compact label + [-] [value unit] [+] control (WAI-ARIA spinbutton on a text input so the
 * unit and "off" can live in the field). Values commit while typing when they are in range,
 * out-of-range text is clamped on blur/Enter, and the buttons clamp rather than disable so
 * keyboard focus is never lost at a limit.
 */
export function numberStepper(options: NumberStepperOptions) {
  const { min, max, offLabel, unit } = options;
  const step = options.step ?? 1;
  const decimals = options.decimals ?? 0;
  const id = `stepper-${++stepperIds}`;
  const root = element('div', 'field number-stepper');
  const label = element('label', 'field-label', options.label);
  label.htmlFor = id;
  const row = element('div', 'stepper');
  const box = element('div', 'stepper-box');
  const input = element('input', 'stepper-input');
  input.id = id; input.type = 'text'; input.inputMode = decimals > 0 ? 'decimal' : 'numeric';
  input.autocomplete = 'off'; input.setAttribute('role', 'spinbutton');
  input.setAttribute('aria-valuemin', String(min)); input.setAttribute('aria-valuemax', String(max));
  const unitText = element('span', 'stepper-unit', unit ?? '');
  unitText.setAttribute('aria-hidden', 'true');
  let current = options.value;
  let pending = false;
  const clamp = (value: number) => Math.min(max, Math.max(min, Number(value.toFixed(decimals))));
  const display = (value: number | undefined) => value === undefined ? ''
    : value <= 0 && offLabel !== undefined && min <= 0 ? offLabel : String(Number(value.toFixed(decimals)));
  const isOff = () => current !== undefined && current <= 0 && offLabel !== undefined && min <= 0;
  const render = (rewrite: boolean) => {
    if (rewrite) input.value = display(current);
    if (current === undefined) input.removeAttribute('aria-valuenow'); else input.setAttribute('aria-valuenow', String(current));
    input.setAttribute('aria-valuetext', isOff() ? offLabel! : current === undefined ? '' : unit ? `${display(current)} ${unit}` : display(current));
    unitText.hidden = !unit || isOff() || current === undefined;
    const locked = options.editable ? !options.editable() : false;
    input.disabled = locked; decrease.disabled = locked; increase.disabled = locked;
    box.classList.toggle('is-off', isOff());
  };
  const commit = (value: number) => { pending = false; current = clamp(value); render(true); options.change(current); options.committed?.(); };
  const nudge = (direction: 1 | -1) => {
    if (options.editable && !options.editable()) return;
    commit((current ?? min) + direction * step);
  };
  const decrease = iconButton(t('decreaseValue', { label: options.label }), Minus, () => nudge(-1));
  const increase = iconButton(t('increaseValue', { label: options.label }), Plus, () => nudge(1));
  decrease.classList.add('stepper-button'); increase.classList.add('stepper-button');
  const parse = (): number | undefined => {
    const text = input.value.trim().toLowerCase().replace(',', '.');
    if (offLabel !== undefined && (text === '' || text === offLabel.toLowerCase())) return min <= 0 ? 0 : undefined;
    const parsed = Number(text.replace(/[^0-9.+-]/g, ''));
    return text !== '' && Number.isFinite(parsed) ? parsed : undefined;
  };
  input.addEventListener('input', () => {
    if (options.editable && !options.editable()) { render(true); return; }
    const parsed = parse();
    if (parsed === undefined) {
      if (options.onClear && input.value.trim() === '') { input.removeAttribute('aria-invalid'); current = undefined; render(false); options.onClear(); pending = true; }
      else input.setAttribute('aria-invalid', 'true');
      return;
    }
    if (offLabel !== undefined && min <= 0 && parsed <= 0) { input.removeAttribute('aria-invalid'); current = 0; render(false); options.change(0); pending = true; return; }
    if (parsed < min || parsed > max) {
      if (parsed > max) { commit(max); return; }
      input.setAttribute('aria-invalid', 'true'); return;
    }
    input.removeAttribute('aria-invalid'); current = clamp(parsed); render(false); options.change(current); pending = true;
  });
  const settle = () => {
    input.removeAttribute('aria-invalid');
    const parsed = parse();
    if (parsed === undefined) {
      if (options.onClear && input.value.trim() === '') {
        const fallback = options.onClear();
        current = fallback; render(true); pending = false; options.committed?.(); return;
      }
      render(true); return;
    }
    commit(parsed);
  };
  input.addEventListener('change', settle);
  input.addEventListener('blur', () => {
    if (input.value !== display(current)) settle();
    else if (pending) { pending = false; options.committed?.(); }
  });
  input.addEventListener('focus', () => { if (typeof input.select === 'function') input.select(); });
  input.addEventListener('keydown', event => {
    if (event.key === 'ArrowUp') { event.preventDefault(); nudge(1); }
    else if (event.key === 'ArrowDown') { event.preventDefault(); nudge(-1); }
    else if (event.key === 'Enter') settle();
  });
  box.append(input, unitText);
  if (options.buttons === false) row.append(box); else row.append(decrease, box, increase);
  row.classList.toggle('no-buttons', options.buttons === false);
  root.append(label, row);
  render(true);
  return {
    element: root, input, decrease, increase,
    /** Reflect an externally changed value; text under the cursor is left alone unless it differs. */
    sync(value: number | undefined) {
      current = value;
      render(!(typeof document !== 'undefined' && document.activeElement === input) || parse() !== value);
    },
  };
}

/** iPhone-style toggle: a native checkbox with role="switch" over a CSS track and thumb. */
export function switchControl(labelText: string, checked: boolean, change: (checked: boolean) => void, editable: () => boolean = () => true) {
  const root = element('label', 'switch-control');
  const input = element('input', 'switch-input');
  input.type = 'checkbox'; input.setAttribute('role', 'switch');
  const track = element('span', 'switch-track'); track.setAttribute('aria-hidden', 'true');
  track.append(element('span', 'switch-thumb'));
  root.append(input, track, element('span', 'switch-text', labelText));
  input.checked = checked;
  input.setAttribute('aria-checked', String(checked));
  input.addEventListener('change', () => {
    if (!editable()) { input.checked = !input.checked; return; }
    input.setAttribute('aria-checked', String(input.checked));
    change(input.checked);
  });
  return {
    element: root, input,
    sync(value: boolean) {
      input.checked = value; input.setAttribute('aria-checked', String(value)); input.disabled = !editable();
    },
  };
}

/**
 * One disclosure style for every per-song section: <details class="track-section"> with a
 * chevron summary row, optional status text, closed by default.
 */
export function sectionDisclosure(label: string, className = '', status = '') {
  const details = element('details', `track-section ${className}`.trim());
  const summary = element('summary', 'track-section-summary');
  const title = element('span', 'track-section-label', label);
  const statusText = element('span', 'track-section-status', status);
  statusText.hidden = !status;
  summary.append(title, statusText);
  const body = element('div', 'track-section-body');
  details.append(summary, body);
  return {
    element: details, summary, body, status: statusText,
    setStatus(text: string) { statusText.textContent = text; statusText.hidden = !text; },
  };
}

export function gainSlider(label: string, read: () => number, write: (gain: number) => void, editable: () => boolean = () => true) {
  const root = element('div', 'gain-control');
  const input = element('input'); input.type = 'range'; input.min = '0'; input.max = '125'; input.step = '1';
  const output = element('output', 'gain-percent');
  const warning = element('span', 'muted gain-warning'); warning.setAttribute('role', 'status');
  // The percent stays after the slider in the DOM so it never joins the slider's accessible
  // name; CSS `order` shows it beside the label on one line.
  const wrapper = field(label, input); wrapper.append(output); root.append(wrapper, warning);
  const sync = () => {
    const gain = read();
    const percent = Math.round(gain * 100);
    // Linear: slider position == percent, so the knob, the readout and the stored gain agree.
    input.value = String(Math.min(125, Math.max(0, percent)));
    output.textContent = `${percent}%`; input.setAttribute('aria-valuetext', output.textContent);
    input.disabled = !editable(); warning.hidden = percent <= 125;
    warning.textContent = percent > 125 ? t('legacyGain', { percent }) : '';
  };
  input.addEventListener('input', () => {
    if (!editable()) { sync(); return; }
    const position = input.valueAsNumber;
    if (Number.isFinite(position) && position >= 0 && position <= 125) write(position / 100);
    sync();
  });
  sync(); return { element: root, sync };
}

const errorDocuments = new WeakMap<Document, { callbacks: Set<() => void>; changed: () => void }>();

export function transientText(node: HTMLElement, visibility?: (visible: boolean) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let disposed = false;
  let deadline = 0;
  let lastText = '';
  let lastError = false;
  let initialized = false;
  const owner = node.ownerDocument;
  const expire = () => {
    if (!disposed && deadline && Date.now() >= deadline) {
      clearTimeout(timer); deadline = 0;
      node.textContent = ''; node.hidden = true;
      visibility?.(false);
    }
  };
  let subscription = errorDocuments.get(owner);
  if (!subscription) {
    const callbacks = new Set<() => void>();
    subscription = { callbacks, changed: () => { for (const callback of callbacks) callback(); } };
    errorDocuments.set(owner, subscription); owner.addEventListener('visibilitychange', subscription.changed);
  }
  const activeSubscription = subscription; activeSubscription.callbacks.add(expire);
  const display = {
    show(text: string, error = true, refresh = false) {
      if (disposed) return;
      // On the very first call, lastText/lastError still hold their unset defaults, which can
      // equal an empty first render -- without `initialized`, that call would short-circuit below
      // and skip applying `node.hidden`, leaving the node visible (but empty) indefinitely.
      if (refresh && initialized && text === lastText && error === lastError) { expire(); return; }
      initialized = true;
      clearTimeout(timer); const current = ++generation;
      lastText = text; lastError = error;
      deadline = error && text ? Date.now() + 30_000 : 0;
      node.textContent = text; node.hidden = !text;
      visibility?.(!!text);
      if (deadline) timer = setTimeout(() => { if (current === generation) expire(); }, 30_000);
    },
    refresh(text: string, error = true) { display.show(text, error, true); },
    dismiss() { clearTimeout(timer); generation++; deadline = 0; lastText = ''; node.textContent = ''; node.hidden = true; visibility?.(false); },
    dispose() {
      disposed = true; generation++; clearTimeout(timer); activeSubscription.callbacks.delete(expire);
      if (!activeSubscription.callbacks.size) { owner.removeEventListener('visibilitychange', activeSubscription.changed); errorDocuments.delete(owner); }
    },
  };
  return display;
}

export function selectInput<Value extends string>(value: Value, options: readonly { value: Value; label: string }[], change: (value: Value) => void): HTMLSelectElement {
  const select = element('select');
  for (const option of options) {
    const node = element('option', '', option.label);
    node.value = option.value;
    select.append(node);
  }
  select.value = value;
  select.addEventListener('change', () => change(select.value as Value));
  return select;
}