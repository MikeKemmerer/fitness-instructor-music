import { Check, X } from 'lucide';
import { t } from './i18n';
import { element, field, iconButton } from './ui';

export interface ImportNameCandidate {
  id: string;
  name: string;
  description: string;
  replaceable: boolean;
}
export interface ImportNameChoice { name: string; replaceId?: string }
export const importNameKey = (name: string): string => name.trim().toLocaleLowerCase('en-US');

export function chooseImportName(kind: 'routine' | 'playlist', initial: string,
  candidates: ImportNameCandidate[], host: HTMLElement, signal: AbortSignal): Promise<ImportNameChoice | null> {
  const initialName = initial.trim().slice(0, 160);
  const matches = (name: string) => candidates.filter(value => importNameKey(value.name) === importNameKey(name));
  if (signal.aborted) return Promise.resolve(null);
  if (initialName && !matches(initialName).length) return Promise.resolve({ name: initialName });
  return new Promise(resolve => {
    const dialog = element('dialog', 'library-dialog import-name-dialog');
    const heading = element('h2', '', t(kind === 'routine' ? 'plexNameRoutine' : 'plexNamePlaylist'));
    heading.id = `import-name-${crypto.randomUUID()}`;
    dialog.setAttribute('aria-labelledby', heading.id);
    const form = element('form');
    const input = element('input'); input.type = 'text'; input.value = initialName; input.maxLength = 160; input.required = true;
    const feedback = element('p'); feedback.id = `${heading.id}-feedback`; feedback.setAttribute('role', 'status');
    input.setAttribute('aria-describedby', feedback.id);
    const target = element('select');
    const targetField = field(t('plexReplaceTarget'), target);
    const actions = element('div', 'dialog-actions import-name-actions');
    let finished = false;
    const finish = (result: ImportNameChoice | null) => {
      if (finished) return;
      finished = true; signal.removeEventListener('abort', abort);
      dialog.close(); dialog.remove(); resolve(result);
    };
    const abort = () => finish(null);
    const cancel = iconButton(t('cancel'), X, () => finish(null), true);
    cancel.autofocus = kind === 'playlist';
    const create = iconButton(t('plexImportNew'), Check, () => {}, true); create.type = 'submit'; create.classList.add('primary');
    const replace = iconButton(t('plexReplacePlaylist'), Check, () => {
      const selected = matches(input.value).find(value => value.id === target.value && value.replaceable);
      if (kind === 'playlist' && selected && !signal.aborted) finish({ name: input.value.trim(), replaceId: selected.id });
    }, true);
    replace.classList.add('danger');
    const update = () => {
      const collisions = matches(input.value);
      const replaceable = kind === 'playlist' ? collisions.filter(value => value.replaceable) : [];
      const previous = target.value;
      const empty = element('option', '', t('plexReplaceTarget')); empty.value = '';
      target.replaceChildren(empty);
      for (const value of replaceable) {
        const option = element('option', '', `${value.name} / ${value.description}`); option.value = value.id; target.append(option);
      }
      target.value = replaceable.length === 1 ? replaceable[0]!.id : replaceable.some(value => value.id === previous) ? previous : '';
      targetField.hidden = replaceable.length < 2;
      replace.hidden = !replaceable.length; replace.disabled = !target.value;
      create.disabled = !input.value.trim() || !!collisions.length;
      input.setAttribute('aria-invalid', String(!input.value.trim() || (kind === 'routine' && !!collisions.length)));
      feedback.textContent = !input.value.trim() ? t('invalidName') : !collisions.length ? t('plexNewNameReady')
        : kind === 'routine' ? t('plexRoutineNameExists') : replaceable.length ? t('plexReplaceExplanation') : t('plexNameReadOnly');
    };
    input.addEventListener('input', update);
    target.addEventListener('change', () => { replace.disabled = !target.value; });
    form.addEventListener('submit', event => {
      event.preventDefault();
      const name = input.value.trim();
      if (name && name.length <= 160 && !matches(name).length && !signal.aborted) finish({ name });
      else update();
    });
    actions.append(cancel, create, replace);
    form.append(field(t(kind === 'routine' ? 'routineName' : 'playlistName'), input), feedback, targetField, actions);
    dialog.append(heading, form);
    dialog.addEventListener('close', () => finish(null));
    signal.addEventListener('abort', abort, { once: true });
    update(); host.append(dialog); dialog.showModal();
    if (kind === 'routine') { input.focus(); input.select(); }
  });
}
