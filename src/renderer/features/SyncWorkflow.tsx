import { useEffect, useMemo, useRef, type ReactNode } from 'react';
import styled from 'styled-components';
import type { Analysis, CodeComparison, Direction, Finding, ImportPreview, Profile, Settings } from '../../shared/types';
import { Icon } from '../Appearance';
import { Comparison } from '../Comparison';
import { SecurityReview } from './SecurityReview';
import { Button, EmptyState, Muted, Row, Status, StepIndicator, WorkflowActions } from '../ui/components';
const Review = styled('section')({ maxWidth: 960, margin: '24px 0', '& > section': { padding: '20px 0', borderBottom: '1px solid var(--line)' }, '& p': { maxWidth: '72ch' }, '& ul': { paddingLeft: 20, lineHeight: 1.8, overflowWrap: 'anywhere' } });
const ActionBar = styled(WorkflowActions)({ position: 'sticky', bottom: 0, zIndex: 3, padding: '16px 20px', background: 'var(--surface)', marginTop: 16, '@media(max-height: 600px)': { position: 'static' } });
const ReviewActionBar = styled(ActionBar)({ position: 'fixed', left: 88, right: 0, bottom: 0, zIndex: 5, flexDirection: 'column', alignItems: 'stretch', gap: 12, padding: '12px 20px 16px', marginTop: 0, '& > div': { width: '100%' }, '@media(max-width: 700px)': { left: 64 }, '@media(max-height: 600px)': { position: 'static', left: 'auto', right: 'auto', bottom: 'auto', marginTop: 16 } });
const ReviewActionBarSpace = styled('div')({ height: 156, '@media(max-width: 700px)': { height: 210 }, '@media(max-height: 600px)': { display: 'none' } });
export type SyncStep = 'loading' | 'source' | 'compare' | 'security' | 'apply' | 'done';
interface Props {
  localProblem: boolean; operationLabel: string; sourceSummary: ReactNode;
  includeImages: boolean; toggleImages: (enabled: boolean) => void;
  failedPath?: string;
  workingSource: boolean; overwriteConfirmed: boolean; confirmOverwrite: (checked: boolean) => void;
  fileFilters: ReactNode; redactedIds: string[]; automaticMaskIds: string[]; reviewFindings?: Finding[];
  localStatus: ReactNode; sourceControls: ReactNode; profile: Profile; settings: Settings; direction: Direction; step: SyncStep;
  localBranchControl: ReactNode;
  analysis: Analysis | null; importPreview: ImportPreview | null; comparison: CodeComparison | null;
  kept: string[]; override: boolean; exported: string[]; busy: boolean; locked: boolean;
  reviewReady: boolean; error: string; retryReview?: () => void; retryComparison?: () => void; choosePackage: () => void;
  pending: React.MutableRefObject<Promise<void> | null>; setPreviewBusy: (busy: boolean) => void;
  setStep: (step: SyncStep) => void; setOverride: (override: boolean) => void;
  close: () => void; decide: (ids: string[], choice: 'keep' | 'mask' | 'undecided') => void;
  showFinding: (finding: Finding) => void;
  chooseOutput: () => void; exportPackage: () => void;
  restore: () => void; acceptAllConflicts: () => void; resolveConflict: (path: string, accept: boolean) => void; checkSelection: (applyClean?: boolean) => void; apply: () => void; openRepository: () => void; openOutputDirectory: () => void;
  selectedIncomingPaths: string[]; onSelectedIncomingPathsChange: (paths: string[]) => void; toggleReviewPath: (path: string, included: boolean) => void;
}
export function SyncWorkflow({ localProblem, operationLabel, sourceSummary, localBranchControl, includeImages, toggleImages, failedPath, workingSource, overwriteConfirmed, confirmOverwrite, fileFilters, redactedIds, automaticMaskIds, reviewFindings, reviewReady, localStatus, sourceControls, profile, settings, direction, step, analysis, importPreview, comparison, kept, override, exported, busy, locked, error, retryReview, retryComparison, choosePackage, pending, setPreviewBusy, setStep, setOverride, close, decide, showFinding, chooseOutput, exportPackage, resolveConflict, acceptAllConflicts, checkSelection, apply, openRepository, openOutputDirectory, restore, selectedIncomingPaths, onSelectedIncomingPathsChange, toggleReviewPath }: Props): React.JSX.Element {
  const shownConflicts = useMemo(() => { const entry = comparison?.entries.find(item => item.path === failedPath); return entry && error ? [...(importPreview?.conflicts ?? []), { path: entry.path, operation: entry.operation, message: error }] : importPreview?.conflicts; }, [comparison?.entries, failedPath, error, importPreview?.conflicts]);
  const remainingPaths = new Set(importPreview?.entries.map(entry => entry.path));
  const working = analysis?.workingChanges ?? importPreview?.workingChanges;
  const current = step === 'done' ? 3 : step === 'compare' ? 1 : step === 'apply' || step === 'security' ? 2 : 0;
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, [step]);
  const findings = reviewFindings ?? analysis?.findings ?? [];
  const selectedPathSet = new Set(selectedIncomingPaths);
  const undecided = findings.filter(finding => selectedIncomingPaths.includes(finding.path) && !kept.includes(finding.id) && !redactedIds.includes(finding.id)).length;
  const includedFindingCount = findings.filter(finding => selectedPathSet.has(finding.path)).length;
  const excludedFileCount = (analysis?.entries ?? []).filter(entry => !selectedPathSet.has(entry.path)).length;
  const maskedFindingCount = findings.filter(finding => selectedPathSet.has(finding.path) && redactedIds.includes(finding.id)).length;
  const reviewing = step === 'apply' || step === 'security';
  const conflicts = importPreview?.conflicts ?? [];
  const count = importPreview?.entries.length ?? 0;
  const blocked = locked || !!error || (direction === 'incoming' ? !importPreview || conflicts.length > 0 || (!!importPreview.overwritePaths?.length && !overwriteConfirmed) : !reviewReady || !selectedIncomingPaths.length || !settings.outputDirectory || undecided > 0 || (!!analysis?.findings.some(finding => finding.severity === 'block') && !override));
  const quickApply = direction === 'incoming' && profile.role === 'internal' && !!comparison?.entries.length;
  const unavailablePaths = comparison?.unavailablePaths ?? [];
  const attachmentsRequired = unavailablePaths.length > 0 && comparison?.entries.length === 0;
  const selectionBlocked = locked || !comparison || !!error || attachmentsRequired || (!selectedIncomingPaths.length && (direction === 'outgoing' || comparison.entries.length > 0));
  const missingAttachments = unavailablePaths.length > 0 && <Status role="status">
    <strong>Операций без вложений: {unavailablePaths.length}</strong>
    <p>Добавьте недостающие вложения в папку с частями .md и откройте пакет заново.</p>
    <details><summary>Какие операции пропущены</summary>{unavailablePaths.map(name => <p key={name}><code>{name}</code></p>)}</details>
  </Status>;
  const comparisonRetry = step !== 'done' && retryComparison && <Row style={{ marginTop: 12 }}>
    <Button disabled={locked} onClick={retryComparison}>{retryReview ? 'Обновить сравнение' : step === 'loading' ? 'Повторить загрузку' : profile.role === 'external' ? 'Повторить чтение пакета' : 'Повторить сравнение'}</Button>
  </Row>;
  const preview = comparison && <Comparison fileFilters={step === 'compare' ? fileFilters : undefined} comparison={comparison} busy={busy} onBusy={setPreviewBusy} request={pending} selectable={step === 'compare'} conflicts={shownConflicts} divergences={importPreview?.divergences} alreadyAppliedPaths={importPreview ? selectedIncomingPaths.filter(path => !remainingPaths.has(path) && !conflicts.some(conflict => conflict.path === path)) : []} selectedPaths={selectedIncomingPaths} onSelectedPathsChange={onSelectedIncomingPathsChange} />;
  return <>
    <Row style={{ justifyContent: 'space-between', alignItems: 'start' }}><div><h1>{direction === 'outgoing' ? 'Подготовить пакет изменений' : profile.role === 'external' ? 'Применить пакет изменений' : 'Получить изменения из Git'}</h1><Row style={{ fontSize: 13 }}><strong>{profile.name}</strong><span style={{ color: 'var(--muted)' }}>{direction === 'outgoing' ? 'Локальный репозиторий → пакет' : profile.role === 'external' ? 'Пакет → локальный репозиторий' : 'Удалённый Git → локальный репозиторий'}</span></Row></div><Button disabled={locked} onClick={close}>{step === 'done' ? 'К репозиторию' : 'Закрыть'}</Button></Row>
    <StepIndicator steps={['Источник', 'Файлы', 'Проверка', 'Готово']} current={current} />
    {!attachmentsRequired && localBranchControl}
    <h2 ref={heading} tabIndex={-1} style={{ outline: 'none', marginBottom: 12 }}>{step === 'loading' ? 'Загружаем источник' : step === 'source' ? direction === 'outgoing' ? 'Какие версии выгрузить' : 'Откуда получить изменения' : step === 'compare' ? attachmentsRequired ? 'Для применения пакета нужны вложения' : 'Выберите файлы для переноса' : reviewing ? direction === 'outgoing' ? 'Проверьте пакет перед созданием' : 'Проверьте изменения перед применением' : 'Результат переноса'}</h2>
    <p role="status" aria-live="polite" style={{ color: 'var(--muted)', margin: '12px 0', minHeight: 20, visibility: busy ? 'visible' : 'hidden' }}>{busy ? operationLabel : ' '}</p>
    {error && <Status $error role="alert">{error}{comparisonRetry}</Status>}
    {step === 'loading' && !error && <div aria-busy="true" aria-label="Загрузка источника"><div className="reposync-skeleton" style={{ height: 260, maxWidth: 760, marginTop: 24 }} /></div>}
    {step === 'source' && sourceControls}
    {((step === 'compare' && !attachmentsRequired) || reviewing) && <>
      <Row style={{ justifyContent: 'space-between', padding: '8px 0 16px', fontSize: 13 }}><div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{sourceSummary}</div><Button disabled={locked} onClick={profile.role === 'external' ? choosePackage : () => setStep('source')}>{profile.role === 'external' ? unavailablePaths.length ? 'Открыть пакет заново' : 'Выбрать другой пакет' : 'Изменить источник'}</Button></Row>
      {analysis?.incomingMode === 'repositories' && <Status>Файлы, которые есть только в локальной ветке, предложены к удалению. Проверьте их перед применением.</Status>}
      {missingAttachments}
    </>}
    {localProblem && step !== 'loading' && step !== 'done' && !attachmentsRequired && localStatus}
    {step === 'compare' && attachmentsRequired && <>
      {missingAttachments}
      <Button $primary disabled={locked} onClick={choosePackage}>Открыть пакет заново</Button>
    </>}
    {step === 'compare' && comparison && !attachmentsRequired && <>
      <p style={{ fontSize: 13, color: 'var(--muted)' }}>{direction === 'incoming' ? 'Выбранные операции могут добавить, изменить, удалить или переименовать файлы в рабочей копии.' : workingSource ? 'В пакет войдут выбранные текущие файлы с диска, включая незакоммиченные изменения.' : 'В пакет войдут выбранные версии из коммита. Незакоммиченные изменения не включаются.'}{direction === 'outgoing' && !!analysis?.changes.DELETE && ' Удаления по умолчанию не выбраны.'}</p>
      {direction === 'outgoing' && <details style={{ marginBottom: 16 }}><summary>Состав пакета · {includeImages ? 'с изображениями' : 'без изображений'}</summary><label style={{ display: 'flex', gap: 8, margin: '12px 0' }}><input type="checkbox" disabled={locked} checked={includeImages} onChange={event => toggleImages(event.target.checked)} />Включать изображения</label><small>При выключении изображения, их удаления и переименования не передаются. Изображения у получателя сохраняются.</small></details>}
      {preview}
      <ActionBar><div><strong>Выбрано файлов: {selectedIncomingPaths.length}</strong><small style={{ display: 'block', marginTop: 4 }}>{comparison?.entries.length === 0 ? 'Новых изменений нет.' : !selectedIncomingPaths.length ? 'Выберите хотя бы один файл или папку.' : quickApply ? 'При расхождениях вы сможете проверить локальные версии перед записью.' : 'Далее — проверка выбранного набора.'}</small></div><Row>{quickApply && <Button disabled={selectionBlocked} onClick={() => checkSelection()}>Только проверить</Button>}<Button $primary disabled={selectionBlocked} onClick={() => checkSelection(quickApply)}>{quickApply ? 'Проверить и применить' : comparison?.entries.length === 0 && direction === 'incoming' ? 'Проверить результат' : 'Проверить выбранные файлы'} <Icon name="arrow" /></Button></Row></ActionBar>
      {comparison?.entries.length === 0 && <Button disabled={locked} onClick={close}>К репозиторию</Button>}
    </>}
    {!localProblem && !attachmentsRequired && (step === 'source' || step === 'compare' || reviewing) && <details style={{ margin: '20px 0' }}><summary>Локальный репозиторий · {profile.sources.internal?.branch}</summary>{localStatus}{working && <small>В индексе: {working.staged} · вне индекса: {working.unstaged} · новых: {working.untracked}</small>}</details>}
    {reviewing && <>
      <Review aria-label="Результат проверки">
        {direction === 'incoming' && importPreview && <section><h3>{count ? `Операций к применению: ${count}` : conflicts.length ? 'Для всех выбранных операций нужно решение' : 'Запись файлов не требуется'}</h3>{(count > 0 || conflicts.length > 0) && <Muted style={{ margin: 0 }}>{count ? 'Перед записью RepoSync снова проверит файлы и сохранит локальные версии в резервной копии.' : 'Примите входящую версию или вернитесь к выбору файлов.'}</Muted>}</section>}
        {!!importPreview?.divergences?.length && <section><h3>Локальные версии отличаются от исходных</h3>{importPreview.divergences.map(file => <p key={file.path}><code>{file.path}</code> · {file.message}</p>)}</section>}
        {!!conflicts.length && <section><Row style={{ justifyContent: 'space-between' }}><h3 style={{ margin: 0 }}>Нужно решение: {conflicts.length}</h3><Button disabled={locked} onClick={acceptAllConflicts}>Принять все входящие версии</Button></Row><p>Для каждого конфликта примите входящую версию или оставьте локальную. До решения всех конфликтов применение недоступно. Принятие версии подготавливает замену; запись произойдёт только после применения.</p>{conflicts.map(conflict => <div key={`${conflict.operation}:${conflict.path}`} style={{ padding: '16px 0', borderTop: '1px solid var(--line)', overflowWrap: 'anywhere' }}><code>{conflict.path}</code><p style={{ margin: '8px 0' }}>{conflict.message}</p>{conflict.operation === 'RENAME' && <p>В «До» показан локальный файл по новому пути. Исходный путь удалится; обе локальные версии сохранятся в резервной копии.</p>}{conflict.operation === 'DELETE' && <p>Входящее изменение удалит локальный файл с резервной копией.</p>}<Row><Button disabled={locked} onClick={() => resolveConflict(conflict.path, true)}>Принять входящую версию</Button><Button disabled={locked} onClick={() => resolveConflict(conflict.path, false)}>Оставить локальную</Button></Row></div>)}</section>}
        {!!importPreview?.acceptedPaths?.length && <details style={{ margin: '16px 0' }}><summary>Принята входящая версия: {importPreview.acceptedPaths.length}</summary><ul>{importPreview.acceptedPaths.map(name => <li key={name}><code>{name}</code></li>)}</ul></details>}
        {!!importPreview?.overwritePaths?.length && <section aria-label="Перезапись локальных изменений"><h3>Будут заменены незакоммиченные изменения</h3><p>Резервная копия сохранится перед записью. Чтобы оставить рабочие версии, вернитесь к выбору и снимите эти файлы.</p><ul>{importPreview.overwritePaths.map(file => <li key={file.path}><code>{file.path}</code>{file.staged && ' · есть версия в индексе'}</li>)}</ul>{importPreview.overwritePaths.some(file => file.staged) && <p>Версия в индексе сохранится; изменится рабочая версия файла.</p>}<label style={{ display: 'flex', alignItems: 'start', gap: 8 }}><input type="checkbox" disabled={locked} checked={overwriteConfirmed} onChange={event => confirmOverwrite(event.target.checked)} />Разрешаю перезаписать перечисленные локальные изменения</label></section>}
        {direction === 'outgoing' && analysis && <section><h3>Куда сохранить пакет</h3><Row style={{ justifyContent: 'space-between' }}><div style={{ minWidth: 0 }}><p style={{ margin: '0 0 6px', overflowWrap: 'anywhere' }}>{settings.outputDirectory || 'Папка ещё не выбрана'}</p><small>Частей и вложений: {analysis.parts} · {(analysis.estimatedBytes / 1024).toFixed(1)} КБ · выбрано файлов: {selectedIncomingPaths.length}</small></div><Button disabled={locked} onClick={chooseOutput}>{settings.outputDirectory ? 'Изменить папку' : 'Выбрать папку'}</Button></Row></section>}
      </Review>
      {direction === 'outgoing' && analysis && <SecurityReview selectedPaths={selectedIncomingPaths} togglePath={toggleReviewPath} redactedIds={redactedIds} automaticMaskIds={automaticMaskIds} decide={decide} analysis={{ ...analysis, findings }} kept={kept} open={showFinding} busy={locked} />}
      {direction === 'outgoing' && analysis?.findings.some(finding => finding.severity === 'block') && <label style={{ display: 'flex', alignItems: 'start', gap: 8, margin: '20px 0' }}><input type="checkbox" disabled={locked} checked={override} onChange={event => setOverride(event.target.checked)} />Разрешаю включить в пакет значения, отмеченные как возможные данные доступа.</label>}
      {direction === 'incoming' && <details><summary>Просмотреть изменения файлов</summary>{preview}</details>}
      <ReviewActionBar>
        {direction === 'outgoing' && analysis && <Row role="status" style={{ justifyContent: 'space-between', paddingBottom: 10, borderBottom: '1px solid var(--line)', fontVariantNumeric: 'tabular-nums' }}><strong>Файлов в пакете: {selectedIncomingPaths.length}</strong><span>Исключено: {excludedFileCount}</span><span>Совпадений до замен: {includedFindingCount}</span><span>{reviewReady ? 'Заменено' : 'Замены к проверке'}: {maskedFindingCount}</span><strong style={{ color: undecided ? 'var(--warning)' : 'var(--text)' }}>Не решено: {undecided}</strong></Row>}
        <Row style={{ justifyContent: 'space-between', width: '100%' }}><Button disabled={locked} onClick={() => setStep('compare')}>Назад к файлам</Button><div><small style={{ display: 'block', marginBottom: 6 }}>{direction === 'outgoing' ? locked && !reviewReady ? operationLabel : !reviewReady ? 'Проверку нужно повторить.' : undecided ? `Осталось решений: ${undecided}` : !settings.outputDirectory ? 'Выберите папку для пакета.' : analysis?.findings.some(finding => finding.severity === 'block') && !override ? 'Подтвердите включение возможных данных доступа.' : null : conflicts.length ? `Конфликтов без решения: ${conflicts.length}` : importPreview?.overwritePaths?.length && !overwriteConfirmed ? 'Подтвердите перезапись локальных изменений.' : count ? 'Правки будут записаны в рабочую копию.' : null}</small><Button $primary disabled={retryReview ? locked : blocked} onClick={retryReview ?? (direction === 'incoming' ? apply : exportPackage)}>{retryReview ? 'Повторить проверку данных' : direction === 'outgoing' ? 'Создать пакет' : count ? `Применить изменения · ${count}` : 'Подтвердить результат'} <Icon name="arrow" /></Button></div></Row>
      </ReviewActionBar>
      <ReviewActionBarSpace aria-hidden="true" />
    </>}
    {step === 'done' && <EmptyState title={exported.length ? 'Пакет создан' : importPreview?.entries.length === 0 ? 'Запись файлов не потребовалась' : 'Изменения применены в рабочую копию'}>
      {exported.length > 0 && <Muted>Передайте получателю все части .md и бинарные вложения. После применения нажмите «К репозиторию», затем «Подтвердить применение».</Muted>}
      {!exported.length && count > 0 && <Muted>Проверьте результат в репозитории и создайте коммит своими Git-инструментами.</Muted>}
      {missingAttachments}
      {exported.map(file => <p key={file}><code>{file}</code></p>)}
      <Row>{!exported.length && count > 0 && <Button disabled={locked} onClick={restore}>Восстановить предыдущие файлы</Button>}<Button disabled={locked} onClick={direction === 'outgoing' ? openOutputDirectory : openRepository}><Icon name="folder" />{direction === 'outgoing' ? 'Открыть папку пакета' : 'Открыть репозиторий'}</Button></Row>
    </EmptyState>}
  </>;
}
