import { useId, useRef, useState } from 'react';
import styled from 'styled-components';
import { effectiveRules, excludedRule, isSupportedFilePath, MAX_FILE_RULE_LENGTH, MAX_FILE_RULES, validFileRule } from '../../shared/fileRules';
import type { Profile, ProjectFilters, Settings } from '../../shared/types';
import { Icon } from '../Appearance';
import { Button, Row } from '../ui/components';

interface Props {
  settings: Settings;
  profile?: Profile;
  busy: boolean;
  save: (global: string[] | null, filters?: ProjectFilters) => Promise<void>;
  onSaveRejected: () => void;
}
interface DraftIssue { field: 'add' | 'edit' | 'save'; message: string }

const Editor = styled('section')({
  display: 'grid', gap: 14, margin: '14px 0', maxWidth: 680, minWidth: 0,
  '& h3, & p': { margin: 0 }, '& small': { lineHeight: 1.5 },
  '& textarea, & input:not([type=checkbox])': { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' },
  '& [aria-invalid=true]': { borderColor: 'var(--danger)' },
});
const RuleList = styled('ul')({
  listStyle: 'none', margin: 0, padding: '0 4px', maxHeight: 244, overflow: 'auto',
  background: 'var(--surface)', borderBlock: '1px solid var(--line)',
  '& li + li': { borderTop: '1px solid var(--line)' },
});
const RuleRow = styled('li')({
  display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px 12px', padding: '6px 4px',
  '& > code, & > input': { flex: '1 1 180px', minWidth: 0 }, '& button': { background: 'transparent' },
});

export function FileFilters({ settings, profile, busy, save, onSaveRejected }: Props): React.JSX.Element {
  const original = [...new Set(profile ? profile.filters?.extra ?? profile.exclusions : settings.globalExclusions)];
  const originalDisabled = profile?.filters?.disabled ?? [];
  const inherited = settings.globalExclusions;
  const [rules, setRules] = useState(original);
  const [disabled, setDisabled] = useState(originalDisabled);
  const [input, setInput] = useState('');
  const [bulk, setBulk] = useState(false);
  const [edit, setEdit] = useState<{ rule: string; value: string } | null>(null);
  const [issue, setIssue] = useState<DraftIssue | null>(null);
  const [path, setPath] = useState('');
  const addField = useRef<HTMLTextAreaElement>(null);
  const editField = useRef<HTMLInputElement>(null);
  const id = useId();
  const inheritanceChanged = disabled.length !== originalDisabled.length || disabled.some(rule => !originalDisabled.includes(rule));
  const inputChanged = bulk ? input !== rules.join('\n') : !!input.trim();
  const pendingRules = inputChanged || !!(edit && edit.value.trim() !== edit.rule);
  const changed = JSON.stringify(rules) !== JSON.stringify(original) || inheritanceChanged || pendingRules;
  const activeRules = profile ? effectiveRules(settings, { ...profile, filters: { extra: rules, disabled } }) : rules;
  const sampleValid = isSupportedFilePath(path);
  const matched = !pendingRules && sampleValid ? excludedRule(path, undefined, activeRules) : undefined;

  function revise(current: string[], value: string, oldRule?: string): string[] | undefined {
    const field = oldRule === undefined ? 'add' : 'edit';
    const additions = value.split('\n').map(rule => rule.trim()).filter(Boolean);
    const next = [...new Set(oldRule === undefined ? [...current, ...additions] : current.map(rule => rule === oldRule ? additions[0]! : rule))];
    let message = '';
    if (!additions.length) message = 'Введите маску файла.';
    else if (additions.some(rule => rule.length > MAX_FILE_RULE_LENGTH)) message = `В маске не может быть больше ${MAX_FILE_RULE_LENGTH} символов.`;
    else if (additions.some(rule => !validFileRule(rule))) message = 'Введите относительную маску с разделителем / без отрицания !.';
    else if (next.length > MAX_FILE_RULES) message = `В списке может быть до ${MAX_FILE_RULES} масок.`;
    else if (oldRule !== undefined && next.length < current.length) message = 'Такая маска уже есть в списке.';
    if (!message) return next;
    setIssue({ field, message });
    (field === 'add' ? addField : editField).current?.focus();
    return undefined;
  }
  function rulesWithInput(current: string[]): string[] | undefined {
    if (!input.trim()) return bulk ? [] : current;
    return revise(bulk ? [] : current, input);
  }
  function closeInput(): void {
    setInput(''); setBulk(false); setIssue(null); addField.current?.focus();
  }
  function stageInput(): void {
    if (busy || (!bulk && !input.trim())) return;
    const next = rulesWithInput(rules);
    if (!next) return;
    if (!bulk && next.length === rules.length) { setIssue({ field: 'add', message: 'Эти маски уже есть в списке.' }); addField.current?.focus(); return; }
    setRules(next); closeInput();
  }
  function finishEdit(): void {
    if (!edit || busy) return;
    const next = revise(rules, edit.value, edit.rule);
    if (!next) return;
    setRules(next); setEdit(null); setIssue(null); addField.current?.focus();
  }
  function resetDraft(nextRules: string[], nextDisabled: string[]): void {
    addField.current?.focus();
    setRules(nextRules); setDisabled(nextDisabled); setInput(''); setBulk(false); setEdit(null); setIssue(null);
  }
  async function apply(): Promise<void> {
    const edited = edit ? revise(rules, edit.value, edit.rule) : rules;
    const next = edited && rulesWithInput(edited);
    if (!next) { onSaveRejected(); return; }
    if (!inheritanceChanged && JSON.stringify(next) === JSON.stringify(original)) {
      resetDraft(original, originalDisabled);
      return;
    }
    setIssue(null);
    try { await save(profile ? null : next, profile ? { extra: next, disabled } : undefined); }
    catch (cause) { setIssue({ field: 'save', message: cause instanceof Error ? cause.message : 'Не удалось сохранить маски.' }); }
  }
  const issueText = issue && <small id={`${id}-issue`} role="alert" style={{ color: 'var(--danger)', overflowWrap: 'anywhere' }}>{issue.message}</small>;

  return <Editor aria-labelledby={`${id}-title`}>
    <div><h3 id={`${id}-title`}>{profile ? 'Маски проекта' : 'Общие маски файлов'}</h3>
      <small>{profile ? 'Совпавшие файлы видны в сравнении и недоступны для переноса.' : 'Совпавшие файлы исключаются из переноса. Каждый проект может отключить отдельные общие маски.'}</small></div>
    <form onSubmit={event => { event.preventDefault(); stageInput(); }} style={{ display: 'grid', gap: 6 }}>
      <label htmlFor={`${id}-new`}>{bulk ? 'Редактировать список масок' : 'Добавить маски'}</label>
      <Row style={{ alignItems: 'start', gap: 8 }}>
        <textarea id={`${id}-new`} ref={addField} rows={bulk ? 5 : 2} disabled={busy} value={input} placeholder="**/*.test.ts" spellCheck={false}
          aria-invalid={issue?.field === 'add' || undefined} aria-describedby={`${id}-help${issue?.field === 'add' ? ` ${id}-issue` : ''}`}
          style={{ flex: '1 1 210px', resize: 'vertical' }} onChange={event => { setInput(event.target.value); setIssue(null); }}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return;
            if (!bulk && event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); stageInput(); }
            if (bulk && event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeInput(); }
          }} />
        {bulk ? <Row style={{ gap: 4 }}><Button type="submit" disabled={busy}>Готово</Button><Button type="button" disabled={busy} onClick={closeInput}>Отмена</Button></Row>
          : <Button type="submit" disabled={busy || !input.trim()}><Icon name="plus" />Добавить</Button>}
      </Row>
      <small id={`${id}-help`}>{bulk ? 'Одна маска на строку. Пустой список удалит все собственные маски.' : 'Одна маска на строку. Вставьте список целиком или используйте Shift+Enter для новой строки.'}</small>
      {issue?.field === 'add' && issueText}
    </form>
    {!bulk && (rules.length > 0 ? <RuleList aria-label={profile ? 'Маски этого проекта' : 'Список общих масок'}>{rules.map(rule => <RuleRow key={rule}>
      {edit?.rule === rule ? <>
        <input ref={editField} autoFocus aria-label="Новая маска" aria-invalid={issue?.field === 'edit' || undefined} aria-describedby={issue?.field === 'edit' ? `${id}-issue` : undefined} disabled={busy} spellCheck={false} value={edit.value}
          onChange={event => { setEdit({ rule, value: event.target.value }); setIssue(null); }} onKeyDown={event => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Enter') { event.preventDefault(); finishEdit(); }
            if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setEdit(null); setIssue(null); addField.current?.focus(); }
          }} />
        <Row style={{ gap: 4 }}><Button type="button" disabled={busy} onClick={finishEdit}>Готово</Button><Button type="button" disabled={busy} onClick={() => { setEdit(null); setIssue(null); addField.current?.focus(); }}>Отмена</Button></Row>
        {issue?.field === 'edit' && <span style={{ flexBasis: '100%' }}>{issueText}</span>}
      </> : <><code>{rule}</code><Row style={{ gap: 4 }}>
        <Button type="button" aria-label={`Изменить маску: ${rule}`} disabled={busy || !!edit} onClick={() => { setEdit({ rule, value: rule }); setIssue(null); }}>Изменить</Button>
        <Button type="button" aria-label={`Удалить маску: ${rule}`} disabled={busy} onClick={() => { setRules(rules.filter(item => item !== rule)); setIssue(null); addField.current?.focus(); }}>Удалить</Button>
      </Row></>}
    </RuleRow>)}</RuleList> : <small>{profile ? 'У проекта пока нет собственных масок.' : 'Общих масок пока нет.'}</small>)}
    {!bulk && rules.length > 0 && <Button type="button" disabled={busy || !!edit || !!input.trim()} style={{ justifySelf: 'start', background: 'transparent' }}
      onClick={() => { setBulk(true); setInput(rules.join('\n')); setIssue(null); addField.current?.focus(); }}>Изменить весь список</Button>}
    {profile && inherited.length > 0 && <details><summary>Общие маски · включено {inherited.filter(rule => !disabled.includes(rule)).length} из {inherited.length}</summary>
      <RuleList aria-label="Унаследованные маски" style={{ marginTop: 8 }}>{inherited.map(rule => <RuleRow key={rule}>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 26 }}><input type="checkbox" disabled={busy} checked={!disabled.includes(rule)} onChange={event => { setDisabled(event.target.checked ? disabled.filter(item => item !== rule) : [...disabled, rule]); setIssue(null); }} /><code>{rule}</code></label>
      </RuleRow>)}</RuleList>
    </details>}
    <details><summary>Проверить путь</summary><label style={{ marginTop: 8 }}>
      Путь относительно корня<input value={path} onChange={event => setPath(event.target.value)} aria-invalid={!!path && !sampleValid} aria-describedby={`${id}-path-status`} placeholder="src/example.test.ts" spellCheck={false} />
    </label><small id={`${id}-path-status`} role="status" style={{ display: 'block', marginTop: 6 }}>{path && !sampleValid ? 'Недопустимый путь. Укажите путь от корня репозитория.' : pendingRules ? 'Добавьте введённые маски или завершите правку кнопкой «Готово».' : !path ? 'Проверка использует маски из списков выше.' : matched ? <>Будет исключён по маске <code>{matched}</code></> : 'Ни одна маска не исключает этот путь.'}</small></details>
    <Row style={{ gap: 8, paddingTop: 12, borderTop: '1px solid var(--line)' }}>
      <Button type="button" $primary disabled={busy || !changed} onClick={() => void apply()}>Сохранить маски</Button>
      {changed && <Button type="button" disabled={busy} onClick={() => resetDraft(original, originalDisabled)}>Отменить изменения</Button>}
      {profile && (rules.length > 0 || disabled.length > 0) && <Button type="button" disabled={busy} onClick={() => resetDraft([], [])}>Восстановить наследование</Button>}
    </Row>
    {changed && <small role="status">Изменения начнут действовать после сохранения.</small>}
    {issue?.field === 'save' && issueText}
  </Editor>;
}
