import { effectiveRules, excludedRule } from '../shared/fileRules';
import { randomUUID } from 'node:crypto';
import { matchingComparisonFilters } from './comparison';
import { chmod, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { applyPatch, createTwoFilesPatch, diffLines, parsePatch } from 'diff';
import type { Analysis, BackupSummary, RestorePreview, Baseline, CodeComparison, CodePreview, CompareSelection, Direction, Environment, ExportReview, FileEntry, ImportPreview, IncomingSelection, OutgoingSelection, Operation, PackageType, Profile, RecordData, Settings, Transport } from '../shared/types';
import { localState, requireLocalReady, git, readTree, readWorkingTree, workingPaths, writeGitGuard, refreshSource, resolveSource, safePath, scopeHash, sha256, validatePath, validateSource, type ResolvedSource, type Tree } from './infra/git';
import { atomicJSON, parseSettings, SettingsStore } from './infra/settings';
import { decode, encode, exportArtifacts, loadTransport, MAX_BYTES, newPackageId, parseTransport, splitTransport, object, string, integer } from './transport';
import { checkFindingLimit, findingLocation, scan, type PrivateFinding } from './security';

function scanOutgoing(records: RecordData[], local: boolean): PrivateFinding[] {
  const current = scan(records, local);
  const bases = records.filter(record => record.mergeBase).map(record => ({ ...record, operation: 'REPLACE' as const, encoding: record.mergeBase!.encoding, payload: record.mergeBase!.payload }));
  const baseFindings = scan(bases, false);
  checkFindingLimit(current.length + baseFindings.length);
  return [...current, ...baseFindings.map(finding => ({ ...finding, public: { ...finding.public, id: `base-${finding.public.id}`, reason: `${finding.public.reason} · исходная версия для слияния`, canReplace: false } }))];
}
export const counts = (records: RecordData[]): Record<Operation, number> => {
  const result = { ADD: 0, MODIFY: 0, DELETE: 0, RENAME: 0, REPLACE: 0 };
  for (const record of records) result[record.operation]++;
  return result;
};
interface ExportSession {
  outgoing?: OutgoingSelection | CompareSelection; compareSelection?: CompareSelection;
  branchComparison?: Analysis['branchComparison']; selectedTransport?: Transport; originalFindings?: PrivateFinding[]; reviewRequired?: PrivateFinding[]; redactedIds?: string[];
  incomingMode?: IncomingSelection['mode']; sourceBaseline?: Baseline; sourceBytes?: Map<string, Buffer>;
  token: string; profileId: string; environment: Environment; resolved: ResolvedSource;
  tree: Tree; workingChanges: Analysis['workingChanges']; transport: Transport; findings: PrivateFinding[]; target: Baseline; maxBytes: number;
}
interface PreparedFile { path: string; before: Buffer | null; after: Buffer | null; beforeMode: number | null; afterMode: number }
interface ImportSession { acceptedPaths: string[]; unresolvedPaths: string[]; dirtyStatus: string; overwritePaths: NonNullable<ImportPreview['overwritePaths']>; localHead: string; incoming?: ExportSession; token: string; environment: Environment; profileId: string; target: string; transport: Transport; records: RecordData[]; files: PreparedFile[]; baseline?: Baseline; updateCommon: boolean }
interface BackupEntry { path: string; file: string | null; mode: number | null; afterMode?: number; beforeSha256: string | null; afterSha256: string | null; touched: boolean }
interface Journal { action?: string; schemaVersion?: 2 | 3; profileId?: string; branch?: string; at?: string; target: string; entries: BackupEntry[]; createdDirectories: string[]; temporaryFiles: string[]; settingsBefore: Settings; committed: boolean }
interface WriteSession { target: string; profileId: string; localHead: string; dirtyStatus: string }
interface RestoreSession extends WriteSession { token: string; files: PreparedFile[] }
interface CodeSession { localFiles?: Map<string, PreparedFile>; sourceToken?: string; mergePreview?: boolean; token: string; from: string | null; to: string; entries: Analysis['entries']; before: Map<string, Buffer>; after: Map<string, Buffer> }
export class Engine {
  readonly cache: string;
  private codeSession: CodeSession | null = null;
  private exportSession: ExportSession | null = null;
  private packageSession: { token: string; profileId: string; transport: Transport; target: string } | null = null;
  private importSession: ImportSession | null = null;
  private restoreSession: RestoreSession | null = null;
  private replacement: { token: string; filename: string; root: string; path: string; branch: string; before: Buffer; after: Buffer } | null = null;
  private blocked = false;
  constructor(readonly store: SettingsStore) { this.cache = path.join(store.directory, 'git-cache'); }
  invalidate(): void { this.packageSession = null; this.codeSession = null; this.exportSession = null; this.importSession = null; this.restoreSession = null; this.replacement = null; }
  private context(id: string, mode: Environment = 'internal'): { settings: Settings; profile: Profile; mode: Environment } {
    if (this.blocked) throw new Error('Откат не завершён, дальнейшие операции заблокированы. Не изменяйте файлы репозитория. Перезапустите RepoSync для повторного восстановления.');
    const settings = this.store.get();
    const profile = settings.profiles.find(p => p.id === id);
    if (!profile) throw new Error('Профиль не найден');
    return { settings, profile, mode };
  }
  async switchLocalBranch(id: string, requestedBranch?: string): Promise<import('../shared/types').LocalGitState> {
    const { profile } = this.context(id); const source = profile.sources.internal;
    if (!source) throw new Error('Укажите локальный репозиторий в настройках.');
    if (profile.pending) throw new Error('Сначала подтвердите передачу пакета или отмените ожидание.');
    const root = await realpath(source.location);
    const branch = requestedBranch ?? source.branch;
    validateSource({ ...source, branch }, 'internal');
    const target = { ...source, branch };
    const state = await localState(target);
    if (await realpath(source.location) !== root) throw new Error('Папка репозитория изменилась. Выберите её снова.');
    const useOpenBranch = branch !== source.branch && state.branch === branch
      && !!state.head && !state.conflicts && !state.operations.length && state.branches.includes(branch);
    if (!state.canSwitch && !useOpenBranch) {
      if (state.head && !state.conflicts && !state.operations.length && state.branches.includes(branch)) {
        throw new Error('Переключение ветки недоступно: сохраните локальные изменения и обновите список веток.');
      }
      throw new Error(state.issue ?? 'Переключение ветки недоступно.');
    }
    if (state.branch !== branch) {
      this.invalidate();
      try { await git(root, ['switch', '--no-guess', '--', branch]); }
      catch { throw new Error('Не удалось переключить локальную ветку. Проверьте изменения, блокировки Git и использование ветки в другом worktree, затем проверьте состояние снова.'); }
    }
    const switched = await localState(target);
    if (switched.branch !== branch) throw new Error(`Git переключился не на ожидаемую ветку «${branch}». Проверьте состояние репозитория перед продолжением.`);
    if (branch !== source.branch) {
      try {
        const settings = this.store.get();
        const current = settings.profiles.find(item => item.id === id);
        if (!current?.sources.internal || current.pending) throw new Error('Профиль изменился или ожидает подтверждения пакета.');
        current.sources.internal.branch = branch;
        current.lastAction = { type: useOpenBranch ? 'Выбор локальной ветки' : 'Переключение локальной ветки', at: new Date().toISOString() };
        await this.store.save(settings);
      } catch {
        if (useOpenBranch) throw new Error(`Ветка «${branch}» уже открыта в Git, но сохранить её для синхронизации не удалось. Проверьте настройки профиля и повторите.`);
        throw new Error(`Git переключился на «${branch}», но сохранить ветку в настройках не удалось. Проверьте локальный Git и сохраните выбранную ветку в настройках проекта перед продолжением.`);
      }
    }
    this.invalidate();
    return switched;
  }
  invalidateRemote(location: string, branches: string[]): void {
    const source = this.exportSession?.resolved.source;
    if (source?.kind === 'remote' && source.location === location && ((!source.commit && branches.includes(source.branch)) || (source.base && !source.base.commit && branches.includes(source.base.branch)) || (this.exportSession?.branchComparison && branches.includes(this.exportSession.branchComparison.baseBranch)))) { this.exportSession = null; this.importSession = null; this.replacement = null; }
  }
  async previewComparison(profile: Profile, direction: Direction): Promise<CodeComparison> {
    const analysis = await this.analyze(profile.id, direction);
    return { token: analysis.token, from: analysis.sourceState, to: analysis.state, entries: analysis.entries, lineChanges: analysis.lineChanges };
  }
  private async saveBaseline(bytes: Map<string, Buffer>): Promise<void> {
    const directory = path.join(this.cache, 'sync-bytes');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    for (const content of bytes.values()) {
      const name = path.join(directory, sha256(content));
      const saved = await optionalRead(name);
      if (saved) { if (!saved.equals(content)) throw new Error('Сохранённые данные синхронизации повреждены. Сохраните папку данных RepoSync для восстановления.'); continue; }
      const temporary = `${name}.${randomUUID()}.tmp`;
      const handle = await open(temporary, 'wx', 0o600);
      try {
        try { await handle.writeFile(content); await handle.sync(); } finally { await handle.close(); }
        await rename(temporary, name);
      } finally { await rm(temporary, { force: true }); }
    }
  }
  private async baselineContent(baseline: Baseline): Promise<Map<string, Buffer>> {
    const result = new Map<string, Buffer>();
    for (const file of baseline.files) {
      const bytes = await optionalRead(path.join(this.cache, 'sync-bytes', file.sha256));
      if (!bytes || bytes.length !== file.size || sha256(bytes) !== file.sha256) throw new Error('Сохранённое состояние синхронизации недоступно. Требуется первичная синхронизация.');
      result.set(file.path, bytes);
    }
    return result;
  }
  private permitted(profileId: string, records: RecordData[]): RecordData[] {
    const { settings, profile } = this.context(profileId); const rules = effectiveRules(settings, profile); const blocked = new Set(this.codeSession?.entries.filter(entry => entry.excludedBy).map(entry => entry.path));
    if (records.some(record => excludedRule(record.path, record.oldPath, rules) || blocked.has(record.path))) throw new Error('Выбраны исключённые файлы. Обновите выбор и повторите проверку.');
    return records;
  }
  private codeFor(token: string, transport: Transport, before: Map<string, Buffer>, after: Map<string, Buffer>, beforeModes: Map<string, number>): Analysis['entries'] {
    const entries: Analysis['entries'] = transport.records.map(record => {
      const old = before.get(record.path); const next = after.get(record.path);
      const ignoredBy = (record.operation === 'MODIFY' || record.operation === 'REPLACE') && beforeModes.get(record.path) === record.mode && old && next ? matchingComparisonFilters(old, next) : [];
      return { path: record.path, oldPath: record.oldPath, operation: record.operation, size: record.size, ignoredBy };
    });
    this.codeSession = { token, from: transport.sourceState, to: transport.targetState, entries, before, after };
    return entries;
  }
  async previewCode(token: string, name: string): Promise<CodePreview> {
    const session = this.codeSession;
    if (!session || (session.token !== token && session.sourceToken !== token)) throw new Error('Сравнение устарело. Запустите синхронизацию заново.');
    const entry = session.entries.find(item => item.path === name);
    if (!entry) throw new Error('Файл отсутствует в сравнении');
    if (token === session.token && session.localFiles?.has(name)) {
      const result = filePreview(session.localFiles.get(name)!, 'Локальная версия', session.mergePreview ? 'Итог после слияния' : 'Входящая версия');
      if (entry.oldPath && session.localFiles.has(entry.oldPath)) result.source = filePreview(session.localFiles.get(entry.oldPath)!, `Исходный путь: ${entry.oldPath}`, 'После применения');
      const base = session.before.get(entry.oldPath ?? name);
      if (session.mergePreview && base) { result.source = filePreview({ path: name, before: null, after: base, beforeMode: null, afterMode: 0o644 }, 'Нет файла', 'Исходная версия A'); result.sourceLabel = 'Исходная версия A'; }
      return result;
    }
    const old = session.before.get(entry.oldPath ?? name); const next = session.after.get(name);
    const result = filePreview({ path: name, before: old ?? null, after: next ?? null, beforeMode: null, afterMode: 0 }, 'Исходная версия сравнения', 'Конечная версия сравнения');
    if (session.mergePreview && old) { result.source = filePreview({ path: name, before: null, after: old, beforeMode: null, afterMode: 0o644 }, 'Нет файла', 'Исходная версия A'); result.sourceLabel = 'Исходная версия A'; }
    return result;
  }
  async analyze(id: string, direction: Direction, selection?: IncomingSelection, outgoing?: OutgoingSelection | CompareSelection): Promise<Analysis> {
    const incoming = direction === 'incoming' ? parseIncomingSelection(selection) : undefined;
    this.invalidate();
    const mode: Environment = direction === 'incoming' ? 'global' : 'internal';
    const { profile } = this.context(id, mode);
    if (profile.role !== 'internal') throw new Error('Эта операция доступна только для локального профиля.');
    if (!profile.sources.internal) throw new Error('Укажите локальный репозиторий в настройках.');
    if (profile.pending) throw new Error('Предыдущий пакет ожидает подтверждения. Подтвердите его применение или отмените ожидание перед новой синхронизацией.');
    let source = profile.sources[mode];
    if (!source) throw new Error('Укажите источник изменений в настройках репозитория.');
    const comparison = outgoing?.mode === 'compare' ? outgoing : undefined;
    if (outgoing && (direction !== 'outgoing' || (!comparison && !['commit', 'working'].includes(outgoing.mode)) || (outgoing.mode === 'commit' && outgoing.commit !== undefined && (typeof outgoing.commit !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(outgoing.commit))) || (comparison && (![comparison.fromBranch, comparison.toBranch].every(name => typeof name === 'string' && name.length > 0 && name.length <= 255) || [comparison.fromCommit, comparison.toCommit].some(sha => sha !== undefined && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(sha)))))) throw new Error('Некорректный источник исходящих изменений.');
    if (outgoing?.mode === 'working') { await requireLocalReady(profile.sources.internal); source = { ...source, commit: undefined }; }
    if (outgoing?.mode === 'commit') source = { ...source, commit: outgoing.commit };
    if (comparison) source = { ...source, branch: comparison.toBranch, commit: comparison.toWorking ? undefined : comparison.toCommit };
    if (comparison?.toWorking) await requireLocalReady({ ...profile.sources.internal, branch: comparison.toBranch });
    if (incoming) source = { ...source, branch: incoming.branch ?? source.branch, commit: incoming.commit, base: undefined };
    if (source.kind === 'remote') await refreshSource(incoming?.baseBranch ? { ...source, base: { branch: incoming.baseBranch } } : source, 'global', this.cache);
    const branch = incoming ? await resolveSource({ ...source, branch: incoming?.branch ?? source.branch, commit: undefined, base: undefined }, mode, this.cache) : undefined;
    const resolved = await resolveSource(source, mode, this.cache);
    if (branch) await selectedAncestor(resolved.root, resolved.commit, branch.commit);
    if (outgoing?.mode === 'commit' && outgoing.commit) await selectedAncestor(resolved.root, resolved.commit, (await resolveSource({ ...source, commit: undefined }, mode, this.cache)).commit);
    let comparisonBase: ResolvedSource | undefined;
    if (comparison) {
      comparisonBase = await resolveSource({ ...source, branch: comparison.fromBranch, commit: comparison.fromCommit }, mode, this.cache);
      if (comparisonBase.root !== resolved.root) throw new Error('Обе версии должны принадлежать выбранному локальному репозиторию.');
      const fromBranch = await resolveSource({ ...source, branch: comparison.fromBranch, commit: undefined }, mode, this.cache);
      const toBranch = await resolveSource({ ...source, branch: comparison.toBranch, commit: undefined }, mode, this.cache);
      await selectedAncestor(resolved.root, comparisonBase.commit, fromBranch.commit);
      await selectedAncestor(resolved.root, resolved.commit, toBranch.commit);
    }
    const filteredProfile = { ...profile, exclusions: effectiveRules(this.store.get(), profile) };
    const tree = outgoing?.mode === 'working' || comparison?.toWorking ? await readWorkingTree(resolved.root, filteredProfile) : await readTree(resolved, filteredProfile);
    let initialExcluded: NonNullable<Tree['excluded']> = [];
    if (tree.files.reduce((total, file) => total + file.size, 0) > MAX_BYTES) throw new Error('Размер выбранных файлов превышает 512 МБ. Исключите часть файлов.');
    const scope = scopeHash(profile);
    let baseline = profile.baseline;
    let branchComparison: Analysis['branchComparison'];
    let initialBytes: Map<string, Buffer> | undefined;
    if (incoming) {
      baseline = undefined;
      if (incoming.mode !== 'zero') {
        let initial: Tree; let state: string;
        if (incoming.mode === 'branches') {
          const baseBranch = incoming.baseBranch!;
          if (baseBranch === source.branch) throw new Error('Выберите две разные ветки для сравнения.');
          const baseSource = { ...source, branch: baseBranch, commit: undefined, base: undefined };
          const base = await resolveSource(baseSource, mode, this.cache);
          state = base.commit; initial = await readTree(base, filteredProfile);
          branchComparison = { branch: source.branch, baseBranch, baseHead: base.commit };
        } else if (incoming.mode === 'branch') {
          const baseBranch = incoming.baseBranch!;
          if (baseBranch === source.branch) throw new Error('Выбрана основная ветка. Смените ветку или способ сравнения.');
          const baseSource = { ...source, branch: baseBranch, commit: undefined, base: undefined };
          const base = await resolveSource(baseSource, mode, this.cache);
          let ancestors: string[];
          try { ancestors = (await git(resolved.root, ['merge-base', '--all', base.commit, resolved.commit])).toString().trim().split('\n').filter(Boolean); }
          catch (error) { if (error instanceof Error && error.message.startsWith('Git завершился с кодом 1.')) throw new Error('У ветки и основы нет общего предка. Выберите другую основу или способ сравнения.'); throw error; }
          if (ancestors.length !== 1) throw new Error('Найдено несколько общих предков. Выберите сравнение между двумя коммитами.');
          state = ancestors[0]!; initial = await readTree({ ...resolved, commit: state }, filteredProfile);
          branchComparison = { branch: source.branch, baseBranch, baseHead: base.commit };
        } else if (incoming.mode === 'repositories') {
          const local = await resolveSource(profile.sources.internal, 'internal', this.cache);
          initial = await readTree(local, filteredProfile); state = local.commit;
        } else {
          state = incoming.from ?? '';
          if (incoming.mode === 'commit') {
            state = (await git(resolved.root, ['rev-list', '--parents', '-n', '1', resolved.commit])).toString().trim().split(' ')[1] ?? '';
            if (!state) throw new Error('У корневого коммита нет родителя. Для полного переноса выберите «От нулевого состояния».');
          }
          // Both endpoints belong to the selected external history; compare their
          // trees directly, without a merge-base or an A-is-ancestor-of-B condition.
          if (branch) await selectedAncestor(resolved.root, state, branch.commit);
          initial = await readTree({ ...resolved, commit: state }, filteredProfile);
        }
        initialExcluded = initial.excluded ?? [];
        baseline = { state, files: initial.files, scope }; initialBytes = initial.bytes;
      }
    }
    if (comparisonBase) {
      const initial = await readTree(comparisonBase, filteredProfile); initialBytes = initial.bytes;
      initialExcluded = initial.excluded ?? [];
      baseline = { state: comparisonBase.commit, files: initial.files, scope };
    } else if (!incoming && !comparisonBase) {
      const external = profile.sources.global;
      if (!external) throw new Error('Настройте удалённый Git для сравнения исходящих файлов.');
      await refreshSource(external, 'global', this.cache);
      const base = await resolveSource(external, 'global', this.cache);
      const initial = await readTree(base, filteredProfile); initialBytes = initial.bytes;
      initialExcluded = initial.excluded ?? [];
      baseline = { state: base.commit, files: initial.files, scope };
    }
    if (baseline && baseline.scope !== scope) throw new Error('Исключения изменились после синхронизации. Верните прежний список или создайте отдельный профиль для первичной синхронизации.');
    const type: PackageType = baseline ? 'diff' : 'snapshot';
    const before = initialBytes ?? (baseline ? await this.baselineContent(baseline) : new Map<string, Buffer>());
    let records: RecordData[];
    if (type === 'snapshot') records = tree.files.map(file => ({ path: file.path, mode: file.mode, operation: 'ADD', size: file.size, afterSha256: file.sha256, ...encode(tree.bytes.get(file.path)!) }));
    else {
      if (!baseline) throw new Error('Общее состояние синхронизации отсутствует. Требуется первичная синхронизация.');
      records = buildDiff(baseline.files, tree, before, !incoming);
    }
    const targetState = outgoing?.mode === 'working' || comparison?.toWorking || profile.includeIgnored.length ? `content:${sha256(JSON.stringify(tree.files))}` : resolved.commit;
    const transport: Transport = { protocolVersion: 3, schemaVersion: 3, packageId: newPackageId(), packageType: type,
      sourceState: type === 'diff' ? baseline!.state : null, targetState, scope, files: tree.files, records };
    if (!incoming) {
      transport.protocolVersion = 6; transport.schemaVersion = 6;
      transport.targetState = `content:files:${sha256(JSON.stringify(tree.files))}`;
      const prior = new Map(baseline!.files.map(file => [file.path, file]));
      transport.records = records.map(record => ({ ...record, beforeMode: prior.get(record.oldPath ?? record.path)?.mode, ...(record.operation === 'RENAME' ? encode(tree.bytes.get(record.path)!) : {}) }));
      const changed = new Set(transport.records.filter(record => record.operation !== 'DELETE').map(record => record.path));
      transport.files = tree.files.filter(file => changed.has(file.path));
    }
    if (comparisonBase) {
      transport.protocolVersion = 7; transport.schemaVersion = 7;
      transport.sourceState = comparisonBase.commit;
      transport.records = transport.records.map(record => {
        const sourcePath = record.oldPath ?? record.path;
        const bytes = initialBytes!.get(sourcePath);
        const file = baseline!.files.find(item => item.path === sourcePath);
        const result = record.operation === 'RENAME' ? { ...record, ...encode(tree.bytes.get(record.path)!) } : record;
        if (!bytes || !file) return result;
        const encoded = encode(bytes);
        return { ...result, mergeBase: { size: bytes.length, sha256: sha256(bytes), mode: file.mode, encoding: encoded.encoding === 'RAW' ? 'RAW' : 'BASE64', payload: encoded.payload } };
      });
      transport.targetState = comparison?.toWorking ? `content:files:${sha256(JSON.stringify(tree.files))}` : resolved.commit;
    }
    parseTransport(transport);
    const findings: PrivateFinding[] = [];
    const maxBytes = profile.maxPartMB * 1024 * 1024;
    const parts = incoming ? [] : splitTransport(transport, maxBytes, profile.transportMode);
    const target: Baseline = { state: targetState, files: tree.files, scope };
    if (profile.includeIgnored.length) target.localRepository = resolved.root;
    this.exportSession = { outgoing, compareSelection: comparison, incomingMode: incoming?.mode, branchComparison, sourceBaseline: baseline, sourceBytes: before, token: randomUUID(), profileId: id, environment: mode, resolved, tree, workingChanges: { staged: 0, unstaged: 0, untracked: 0 }, transport, findings, target, maxBytes };
    const workingChanges = await workingStatus(profile.sources.internal.location);
    this.exportSession.workingChanges = workingChanges;
    const entries = this.codeFor(this.exportSession.token, transport, before, tree.bytes, new Map(baseline?.files.map(file => [file.path, file.mode]) ?? []));
    const beforeExcluded = new Map(initialExcluded.map(file => [file.path, file])); const afterExcluded = new Map((tree.excluded ?? []).map(file => [file.path, file]));
    for (const name of new Set([...beforeExcluded.keys(), ...afterExcluded.keys()])) { const old = beforeExcluded.get(name); const next = afterExcluded.get(name); if (old?.oid !== next?.oid) entries.push({ path: name, operation: !old ? 'ADD' : !next ? 'DELETE' : 'REPLACE', size: next?.size ?? 0, excludedBy: excludedRule(name, undefined, filteredProfile.exclusions) }); }
    if (initialExcluded.length) {
      const targetOids = new Map(tree.gitEntries?.map(file => [file.path, file.oid]));
      const removedByOid = new Map<string, string>();
      for (const file of initialExcluded) {
        if (!targetOids.has(file.path) && !removedByOid.has(file.oid)) removedByOid.set(file.oid, file.path);
      }
      for (const entry of entries) {
        if (entry.operation !== 'ADD' || entry.excludedBy) continue;
        const prior = removedByOid.get(targetOids.get(entry.path) ?? '');
        if (prior) { entry.oldPath = prior; entry.excludedBy = excludedRule(prior, undefined, filteredProfile.exclusions); }
      }
    }
    entries.sort((a, b) => a.path.localeCompare(b.path));
    await this.store.action(id, direction === 'outgoing' ? 'Сравнение для выгрузки' : 'Сравнение входящих изменений');
    return { incomingMode: incoming?.mode, branchComparison, token: this.exportSession.token, state: targetState, sourceState: transport.sourceState, packageType: type,
      files: tree.files.length, changes: counts(records), excludedGit: tree.excludedGit, excludedCustom: tree.excludedCustom,
      estimatedBytes: parts.reduce((sum, part) => sum + part.length, 0), parts: parts.length,
      findings: findings.map(f => f.public), lineChanges: textChanges({ ...transport, records }, before), local: source.kind === 'local', ignored: tree.ignored, workingChanges,
      entries };
  }
  session(token: string): ExportSession {
    const current = this.exportSession;
    if (!current || current.token !== token) throw new Error('Просмотр устарел. Запустите синхронизацию заново.');
    return current;
  }
  async selectExport(token: string, paths?: string[], redactedIds: string[] = []): Promise<ExportReview> {
    const session = this.session(token);
    if (session.environment !== 'internal') throw new Error('Выберите исходящее сравнение.');
    const sourceRecords = this.permitted(session.profileId, paths?.length === 0 ? [] : selectRecords(session.transport.records, paths));
    const sourcePaths = new Set(sourceRecords.map(record => record.path));
    const activeSourceFindings = scanOutgoing(sourceRecords, true);
    const original = [...(session.originalFindings ?? []).filter(finding => !sourcePaths.has(finding.public.path)), ...activeSourceFindings];
    const known = new Map(original.map(finding => [finding.public.id, finding.public]));
    for (const id of redactedIds) {
      const finding = known.get(id);
      if (!finding) throw new Error('Решения проверки устарели. Повторите проверку.');
      if (!finding.canReplace) throw new Error('Это совпадение нельзя заменить. Оставьте значение или исключите файл.');
    }
    const redactedSet = new Set(redactedIds); const covered = new Set(redactedIds); const groups = new Map<string, PrivateFinding[]>();
    for (const finding of original) { const group = groups.get(finding.public.path) ?? []; group.push(finding); groups.set(finding.public.path, group); }
    const records = sourceRecords.map(record => {
      const selected = (groups.get(record.path) ?? []).filter(finding => redactedSet.has(finding.public.id));
      if (!selected.length) return record;
      const text = decode(record).toString('utf8'); const spans = selected.map(finding => ({ start: finding.offset, end: finding.offset + finding.value.length })).sort((a, b) => a.start - b.start);
      const merged: typeof spans = []; for (const span of spans) { const last = merged[merged.length - 1]; if (last && span.start <= last.end) last.end = Math.max(last.end, span.end); else merged.push({ ...span }); }
      for (const finding of groups.get(record.path) ?? []) if (finding.public.canReplace && merged.some(span => span.start <= finding.offset && span.end >= finding.offset + finding.value.length)) covered.add(finding.public.id);
      let next = text; for (const span of merged.reverse()) next = next.slice(0, span.start) + next.slice(span.start, span.end).replace(/[^\r\n]/gu, '*') + next.slice(span.end);
      const bytes = Buffer.from(next);
      return { ...record, ...encode(bytes), size: bytes.length, afterSha256: sha256(bytes) };
    });
    const selected = new Map(records.map(record => [record.path, record]));
    const files = session.transport.files.filter(file => selected.has(file.path)).map(file => { const record = selected.get(file.path)!; return { ...file, size: record.size, sha256: record.afterSha256! }; });
    const transport = parseTransport({ ...session.transport, files, records, targetState: `content:files:${sha256(JSON.stringify(files))}` });
    materialize(transport, session.sourceBytes ?? new Map());
    const { profile } = this.context(session.profileId); const parts = splitTransport(transport, session.maxBytes, profile.transportMode);
    const findings = scanOutgoing(records, true);
    const survivors = new Map<string, PrivateFinding[]>();
    const findingKey = (finding: PrivateFinding): string => JSON.stringify([finding.public.path, finding.public.line, finding.public.reason]);
    for (const finding of original.filter(f => !covered.has(f.public.id))) { const key = findingKey(finding); const group = survivors.get(key) ?? []; group.push(finding); survivors.set(key, group); }
    for (const found of findings) { const prior = survivors.get(findingKey(found))?.shift(); if (prior) found.public.id = prior.public.id; }
    const activeOriginal = original.filter(finding => selected.has(finding.public.path));
    await this.store.action(session.profileId, 'Проверка данных');
    session.originalFindings = original; session.selectedTransport = transport; session.findings = findings;
    session.reviewRequired = activeOriginal; session.redactedIds = [...covered];
    return { findings: findings.map(item => item.public), originalFindings: original.map(item => item.public), redactedIds: activeOriginal.filter(f => covered.has(f.public.id)).map(f => f.public.id), parts: parts.length, estimatedBytes: parts.reduce((sum, part) => sum + part.length, 0) };
  }
  async exportPackage(token: string, keep: string[], override: boolean): Promise<string[]> {
    const session = this.session(token);
    const { settings, profile, mode } = this.context(session.profileId, session.environment);
    if (mode !== 'internal') throw new Error('Входящие изменения нельзя сохранить как исходящий пакет.');
    if (!settings.outputDirectory) throw new Error('Выберите папку для пакетов в настройках.');
    const transport = session.selectedTransport ?? session.transport;
    this.permitted(session.profileId, transport.records);
    const findings = session.selectedTransport ? session.findings : scanOutgoing(transport.records, session.resolved.source.kind === 'local');
    if (session.reviewRequired?.some(f => !keep.includes(f.public.id) && !session.redactedIds?.includes(f.public.id))) throw new Error('Рассмотрите каждое найденное совпадение.');
    if (findings.some(f => !keep.includes(f.public.id))) throw new Error('Рассмотрите каждое найденное совпадение.');
    if (findings.some(f => f.public.severity === 'block') && !override) throw new Error('В пакете остались возможные данные доступа. Исключите файл, замените данные в выгрузке или явно разрешите их включение в пакет.');
    // Повторно читаем selected branch и included ignored-файлы перед записью.
    if (session.outgoing?.mode === 'working' || session.compareSelection?.toWorking) await requireLocalReady({ ...profile.sources.internal!, ...(session.compareSelection?.toWorking ? { branch: session.compareSelection.toBranch } : {}) });
    const working = session.outgoing?.mode === 'working' || session.compareSelection?.toWorking;
    const current = working ? await readWorkingTree(session.resolved.root, { ...profile, exclusions: effectiveRules(settings, profile) }) : await readTree(session.resolved, { ...profile, exclusions: effectiveRules(settings, profile) });
    const head = await git(session.resolved.root, ['rev-parse', '--verify', session.resolved.source.commit || `refs/heads/${session.resolved.source.branch}`]);
    const selectedSources = new Set(transport.records.flatMap(record => record.oldPath ? [record.path, record.oldPath] : [record.path]));
    if (head.toString().trim() !== session.resolved.commit || JSON.stringify(current.files.filter(file => selectedSources.has(file.path))) !== JSON.stringify(session.tree.files.filter(file => selectedSources.has(file.path)))) throw new Error('Источник изменился. Запустите синхронизацию заново.');
    if (session.compareSelection) {
      if (!session.compareSelection.fromCommit) {
        const baseHead = await git(session.resolved.root, ['rev-parse', '--verify', `refs/heads/${session.compareSelection.fromBranch}`]);
        if (baseHead.toString().trim() !== session.transport.sourceState) throw new Error('Исходная ветка A изменилась. Обновите сравнение.');
      }
    } else if (transport.protocolVersion >= 4) {
      const external = profile.sources.global!; await refreshSource(external, 'global', this.cache);
      if ((await resolveSource(external, 'global', this.cache)).commit !== session.transport.sourceState) throw new Error('Удалённая ветка изменилась. Обновите сравнение.');
    }
    const base = session.resolved.source.base;
    if (session.transport.packageType === 'diff' && base && !base.commit) {
      const baseHead = await git(session.resolved.root, ['rev-parse', '--verify', `refs/heads/${base.branch}`]);
      if (baseHead.toString().trim() !== session.transport.sourceState) throw new Error('Исходная ветка изменилась. Запустите синхронизацию заново.');
    }
    const artifacts = exportArtifacts(transport, session.maxBytes, profile.transportMode);
    const parts = artifacts.map(file => file.bytes);
    const names = artifacts.map(file => path.join(settings.outputDirectory, file.name));
    const written: string[] = [];
    try {
      for (let index = 0; index < parts.length; index++) {
        const handle = await open(names[index]!, 'wx', 0o600);
        written.push(names[index]!);
        try { await handle.writeFile(parts[index]!); await handle.sync(); } finally { await handle.close(); }
      }
      await this.saveBaseline(materialize(transport, session.sourceBytes ?? new Map()));
      profile.lastAction = { type: 'Создание пакета', at: new Date().toISOString() };
      profile.pending = { partial: transport.protocolVersion >= 4 || transport.targetState.startsWith('content:partial:'), packageId: transport.packageId, target: { state: transport.targetState, files: transport.files, scope: transport.scope }, paths: names };
      await this.store.save(settings);
    } catch (error) { for (const name of written) await rm(name, { force: true }); throw error; }
    this.exportSession = null;
    return names;
  }
  async confirmTransfer(id: string): Promise<Settings> {
    const { settings, profile } = this.context(id);
    const pending = profile.pending;
    if (!pending) throw new Error('Нет пакета, ожидающего подтверждения.');
    await this.baselineContent(pending.target);
    if (!pending.partial) profile.baseline = pending.target;
    profile.lastAction = { type: 'Подтверждение передачи', at: new Date().toISOString() };
    profile.syncedAt = new Date().toISOString();
    profile.commitRequired = false;
    delete profile.pending;
    this.invalidate();
    return this.store.save(settings);
  }
  async discardPending(id: string): Promise<Settings> {
    const { settings, profile } = this.context(id);
    delete profile.pending;
    this.invalidate();
    return this.store.save(settings);
  }
  finding(token: string, findingId: string): { session: ExportSession; finding: PrivateFinding } {
    const session = this.session(token);
    const finding = session.originalFindings?.find(f => f.public.id === findingId) ?? session.findings.find(f => f.public.id === findingId);
    if (!finding) throw new Error('Совпадение больше недоступно. Повторите проверку данных.');
    return { session, finding };
  }
  findingURL(token: string, findingId: string): string {
    const { session, finding } = this.finding(token, findingId);
    const source = session.resolved.source.location;
    const record = session.transport.records.find(item => item.path === finding.public.path);
    if (!record) throw new Error('Файл отсутствует в пакете');
    const location = findingLocation(record, finding.payloadLine ?? finding.public.line);
    const revision = location.before ? session.transport.sourceState : session.resolved.commit;
    const match = /^(?:https:\/\/|ssh:\/\/(?:git@)?|git@)(github\.com|gitlab\.com|bitbucket\.org)[:/]([^?#]+)$/.exec(source);
    if (!match || !revision || !/^[a-f0-9]{40,64}$/i.test(revision)) throw new Error('Для этого Git-сервера нет ссылки на файл. Контекст срабатывания доступен в карточке.');
    const host = match[1]; const repository = match[2]!.replace(/\.git$/, '').replace(/\/$/, '');
    const file = (record.oldPath && location.before ? record.oldPath : record.path).split('/').map(encodeURIComponent).join('/');
    const route = host === 'gitlab.com' ? '-/blob' : host === 'bitbucket.org' ? 'src' : 'blob';
    return `https://${host}/${repository}/${route}/${revision}/${file}${host === 'bitbucket.org' ? '#lines-' : '#L'}${location.line}`;
  }
  async excludeFinding(token: string, findingId: string): Promise<{ settings: Settings; analysis: Analysis }> {
    const { session, finding } = this.finding(token, findingId);
    const { settings, profile } = this.context(session.profileId, session.environment);
    const name = finding.public.path;
    const literal = name.replace(/[\\*?\[\]{}()!+@]/g, '\\$&');
    profile.exclusions = [...new Set([...profile.exclusions, literal])];
    const wasIgnored = profile.includeIgnored.includes(name);
    profile.includeIgnored = profile.includeIgnored.filter(item => item !== name);
    const files = session.transport.files.filter(file => file.path !== name);
    const records = session.transport.records.filter(record => record.path !== name && record.oldPath !== name);
    const scope = scopeHash(profile);
    const previousBaseline = profile.baseline;
    if (!session.resolved.source.base && previousBaseline && previousBaseline.scope === session.transport.scope) {
      profile.baseline = { ...previousBaseline, scope, files: previousBaseline.files.filter(file => file.path !== name) };
    }
    const targetState = profile.includeIgnored.length || session.transport.targetState.startsWith('content:') ? `content:${sha256(JSON.stringify(files))}` : session.resolved.commit;
    const transport = { ...session.transport, files, records, scope, targetState };
    parseTransport(transport);
    const findings: PrivateFinding[] = [];
    const parts = splitTransport(transport, session.maxBytes, profile.transportMode);
    const before = session.transport.protocolVersion >= 4 ? session.sourceBytes! : profile.baseline ? await this.baselineContent(profile.baseline) : new Map<string, Buffer>();
    const saved = await this.store.save(settings);
    const tree = { ...session.tree, files: session.tree.files.filter(file => file.path !== name), bytes: new Map([...session.tree.bytes].filter(([file]) => file !== name)), excludedGit: session.tree.excludedGit + (wasIgnored ? 1 : 0), excludedCustom: session.tree.excludedCustom + (wasIgnored ? 0 : 1) };
    this.exportSession = { ...session, selectedTransport: undefined, sourceBaseline: session.transport.protocolVersion >= 4 ? session.sourceBaseline : profile.baseline, sourceBytes: before, token: randomUUID(), tree, transport, findings, target: { ...session.target, state: targetState, files, scope } };
    const entries = this.codeFor(this.exportSession.token, transport, before, tree.bytes, new Map(this.exportSession.sourceBaseline?.files.map(file => [file.path, file.mode]) ?? [])); this.replacement = null;
    return { settings: saved, analysis: { token: this.exportSession.token, state: targetState, sourceState: transport.sourceState, packageType: transport.packageType, files: files.length, changes: counts(records), excludedGit: tree.excludedGit, excludedCustom: tree.excludedCustom, estimatedBytes: parts.reduce((sum, part) => sum + part.length, 0), parts: parts.length, findings: findings.map(item => item.public), lineChanges: textChanges(transport, before), local: session.resolved.source.kind === 'local', ignored: tree.ignored, workingChanges: session.workingChanges, entries } };
  }
  async previewReplacement(token: string, findingId: string): Promise<{ token: string; path: string; line: number; preview: string; replacement: string }> {
    const { session, finding } = this.finding(token, findingId);
    if (!finding.public.canReplace || session.resolved.source.kind !== 'local' || !finding.value) throw new Error('Автоматическая замена недоступна');
    if ((await git(session.resolved.root, ['symbolic-ref', '--short', 'HEAD'])).toString().trim() !== session.resolved.source.branch) throw new Error('Для замены переключите локальный репозиторий на ветку, указанную в настройках.');
    const filename = await safePath(session.resolved.root, finding.public.path);
    const before = await optionalRead(filename);
    if (before === null) throw new Error('Локальный файл отсутствует');
    const needle = Buffer.from(finding.value);
    const start = before.indexOf(needle);
    if (start < 0 || before.indexOf(needle, start + 1) >= 0) throw new Error('Не удалось однозначно найти значение в локальном файле. Выполните замену вручную.');
    const after = Buffer.concat([before.subarray(0, start), Buffer.from(finding.public.replacement), before.subarray(start + needle.length)]);
    const replacementToken = randomUUID();
    this.replacement = { token: replacementToken, filename, root: session.resolved.root, path: finding.public.path, branch: session.resolved.source.branch, before, after };
    return { token: replacementToken, path: finding.public.path, line: before.subarray(0, start).toString('utf8').split('\n').length,
      preview: finding.public.preview, replacement: finding.public.replacement };
  }
  async applyReplacement(token: string): Promise<void> {
    const replacement = this.replacement;
    if (!replacement || replacement.token !== token) throw new Error('Просмотр замены устарел. Выберите замену ещё раз.');
    await safePath(replacement.root, replacement.path);
    if ((await git(replacement.root, ['symbolic-ref', '--short', 'HEAD'])).toString().trim() !== replacement.branch) throw new Error('Ветка изменилась после просмотра замены. Выберите замену ещё раз.');
    const stat = await lstat(replacement.filename);
    if (!stat.isFile() || stat.isSymbolicLink() || !(await readFile(replacement.filename)).equals(replacement.before)) throw new Error('Файл изменился. Выберите замену ещё раз.');
    const temporary = path.join(path.dirname(replacement.filename), `.reposync-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, replacement.after, { flag: 'wx', mode: stat.mode & 0o777 });
      await rename(temporary, replacement.filename);
    } finally { await rm(temporary, { force: true }); }
    this.invalidate();
  }
  private async importBaseline(root: string, transport: Transport, profile: Profile): Promise<Baseline | undefined> {
    if (transport.protocolVersion >= 4) return undefined;
    if (scopeHash(profile) !== transport.scope) throw new Error('Исключения не совпадают с пакетом. Проверьте список исключений на обоих компьютерах.');
    if (transport.packageType === 'snapshot') {
      if (profile.baseline) throw new Error('Первичный пакет нельзя применить к уже синхронизированному профилю. Проверьте выбранный пакет и профиль.');
      return undefined;
    }
    const saved = profile.baseline;
    if (saved?.state === transport.sourceState && saved.scope === transport.scope) return saved;
    if (saved) throw new Error('Пакет создан для другого состояния синхронизации. Проверьте порядок применения пакетов и выбранный профиль.');
    if (!transport.sourceState || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(transport.sourceState)) throw new Error('Исходное состояние синхронизации недоступно. Требуется первичная синхронизация.');
    let tree: Tree;
    try { tree = await readTree({ root, commit: transport.sourceState, source: { kind: 'local', location: root, branch: 'HEAD' } }, profile); }
    catch { throw new Error('Исходное состояние синхронизации не найдено. Сначала выполните первичную синхронизацию.'); }
    await this.saveBaseline(tree.bytes);
    return { state: transport.sourceState, files: tree.files, scope: transport.scope };
  }
  private async checkIncoming(session: ExportSession): Promise<void> {
    const source = session.resolved.source;
    await refreshSource({ ...source, commit: undefined, base: session.branchComparison ? { branch: session.branchComparison.baseBranch } : source.base }, 'global', this.cache);
    const latest = await resolveSource(source, 'global', this.cache);
    if (latest.commit !== session.resolved.commit) throw new Error('Удалённая ветка изменилась. Обновите сравнение.');
    if (session.branchComparison) {
      const baseSource = { ...source, branch: session.branchComparison.baseBranch, commit: undefined };
      const base = await resolveSource(baseSource, 'global', this.cache);
      if (base.commit !== session.branchComparison.baseHead) throw new Error(session.incomingMode === 'branches' ? 'Исходная ветка A изменилась. Обновите сравнение.' : 'Основная ветка изменилась. Обновите сравнение.');
    }
    if (session.incomingMode === 'repositories') {
      const { profile } = this.context(session.profileId);
      const local = await resolveSource(profile.sources.internal!, 'internal', this.cache);
      if (local.commit !== session.transport.sourceState) throw new Error('Локальная ветка изменилась. Обновите сравнение.');
    }
  }
  async loadPackage(filename: string | string[], profileId: string): Promise<CodeComparison> {
    this.invalidate();
    const { profile } = this.context(profileId);
    if (profile.role !== 'external' || !profile.sources.internal) throw new Error('Для применения пакета выберите удалённый профиль.');
    const transport = await loadTransport(filename);
    const root = await realpath(profile.sources.internal.location);
    const baseline = await this.importBaseline(root, transport, profile);
    const before = baseline ? await this.baselineContent(baseline) : transportBaseContent(transport);
    const after = materialize(transport, before); const token = randomUUID();
    const entries = this.codeFor(token, transport, before, after, new Map(baseline?.files.map(file => [file.path, file.mode]) ?? []));
    const rules = effectiveRules(this.store.get(), profile); for (const entry of entries) entry.excludedBy = excludedRule(entry.path, entry.oldPath, rules);
    this.packageSession = { token, profileId, transport, target: root };
    return { token, from: transport.sourceState, to: transport.targetState, entries, unavailablePaths: transport.unavailablePaths, lineChanges: textChanges(transport, before) };
  }
  async preparePackage(token: string, paths?: string[], acceptedPaths: string[] = []): Promise<ImportPreview> {
    const session = this.packageSession;
    if (!session || session.token !== token) throw new Error('Пакет устарел. Откройте его заново.');
    return this.prepareTransport(session.transport, session.target, session.profileId, undefined, this.permitted(session.profileId, selectRecords(session.transport.records, paths)), acceptedPaths);
  }
  async prepareIncoming(token: string, selectedPaths?: string[], acceptedPaths: string[] = []): Promise<ImportPreview> {
    const session = this.session(token);
    if (session.environment !== 'global') throw new Error('Для применения нужно сравнение входящих изменений.');
    const { profile } = this.context(session.profileId);
    await this.checkIncoming(session);
    const records = this.permitted(session.profileId, selectRecords(session.transport.records, selectedPaths));
    return this.prepareTransport(session.transport, profile.sources.internal!.location, profile.id, session, records, acceptedPaths);
  }
  async preflight(filename: string, target: string, profileId: string): Promise<ImportPreview> {
    const { profile } = this.context(profileId);
    if (profile.role !== 'external') throw new Error('Для применения пакета выберите удалённый профиль.');
    this.invalidate();
    const preview = await this.prepareTransport(await loadTransport(filename), target, profileId);
    const session = this.importSession!;
    const before = new Map(session.files.filter(file => file.before !== null).map(file => [file.path, file.before!]));
    const after = new Map(session.files.filter(file => file.after !== null).map(file => [file.path, file.after!]));
    this.codeFor(preview.token, { ...session.transport, records: session.records.filter(record => preview.entries.some(entry => entry.path === record.path)) }, before, after, new Map());
    this.codeSession!.localFiles = new Map(session.files.map(file => [file.path, file]));
    return preview;
  }
  async listBackups(profileId: string): Promise<BackupSummary[]> {
    const { profile } = this.context(profileId); if (!profile.sources.internal) throw new Error('Укажите локальный репозиторий в настройках.'); const root = await realpath(profile.sources.internal.location);
    const base = path.join(this.store.directory, 'backups'); const result: BackupSummary[] = [];
    const names = await readdir(base).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return []; throw error; });
    for (const id of names.filter(name => /^[a-f0-9-]{36}$/.test(name))) {
      const directory = await safePath(base, id);
      try {
        const journal = await readJournal(directory); if (!journal.committed || journal.target !== root || !journal.entries.length) continue;
        result.push({ id, directory, action: journal.action, at: journal.at ?? (await lstat(directory)).mtime.toISOString(), files: journal.entries.length, branch: journal.branch,
          unavailable: journal.schemaVersion === undefined ? 'Старая копия не содержит ветку и итоговые права. Автоматическое восстановление недоступно; файлы сохранены по указанному пути.' : journal.profileId !== profileId ? 'Копия принадлежит другому профилю.' : undefined });
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') result.push({ id, directory, at: '', files: 0, unavailable: `Журнал повреждён: ${error instanceof Error ? error.message : 'ошибка чтения'}` }); }
    }
    return result.sort((a, b) => b.at.localeCompare(a.at));
  }
  async prepareRestore(profileId: string, backupId: string): Promise<RestorePreview> {
    this.invalidate(); const { profile } = this.context(profileId); const configured = profile.sources.internal;
    if (!configured) throw new Error('Укажите локальный репозиторий в настройках. Восстановление не началось.');
    if (profile.pending) throw new Error('Сначала завершите ожидание передачи пакета. Восстановление не началось.');
    if (!/^[a-f0-9-]{36}$/.test(backupId)) throw new Error('Некорректный идентификатор копии.');
    const directory = await safePath(path.join(this.store.directory, 'backups'), backupId); const journal = await readJournal(directory);
    const target = await realpath(configured.location); const local = await requireLocalReady(configured);
    if (journal.schemaVersion === undefined || !journal.committed || journal.profileId !== profileId || journal.target !== target || journal.branch !== local.branch) throw new Error('Копия не соответствует текущему профилю, папке или ветке. Восстановление не началось. Выберите подходящую копию и ветку.');
    const files: PreparedFile[] = []; const problems: string[] = []; let bytes = 0;
    for (const entry of journal.entries) {
      try {
      const filename = await safePath(target, entry.path); const before = await optionalRead(filename); const mode = before === null ? null : (await lstat(filename)).mode & 0o777;
      const after = entry.file === null ? null : await optionalRead(await safePath(directory, entry.file)); bytes += (before?.length ?? 0) + (after?.length ?? 0); if (bytes > MAX_BYTES * 2) throw new Error('Восстановление не началось: превышен лимит размера копии.');
      if ((after === null ? null : sha256(after)) !== entry.beforeSha256) problems.push(`«${entry.path}»: резервная копия отсутствует или повреждена.`);
      if ((before === null ? null : sha256(before)) !== entry.afterSha256 || (before !== null && process.platform !== 'win32' && mode !== entry.afterMode)) problems.push(`«${entry.path}»: файл или права изменены после операции.`);
      files.push({ path: entry.path, before, after, beforeMode: mode, afterMode: entry.mode ?? 0o644 });
      } catch (error) { throw new Error(`Проверка восстановления «${entry.path}» не выполнена: ${error instanceof Error ? error.message : 'ошибка чтения'}. Запись не началась. Устраните причину и выберите копию заново.`); }
    }
    if (problems.length) throw new Error(`Восстановление не началось:\n${problems.join('\n')} Сохраните последующие изменения отдельно и повторите проверку.`);
    checkFilePaths(files); const dirty = await affectedWorkingPaths(target, files); const token = randomUUID();
    this.restoreSession = { target, profileId, localHead: local.head!, dirtyStatus: dirty.status, files, token };
    return { token, entries: files.map(file => ({ path: file.path, action: file.after === null ? 'Удалить созданный файл' : file.before === null ? 'Вернуть удалённый файл' : 'Вернуть предыдущую версию и права' })) };
  }
  async applyRestore(token: string): Promise<Settings> {
    const session = this.restoreSession; this.restoreSession = null;
    if (!session || session.token !== token) throw new Error('Просмотр восстановления устарел. Выберите копию заново.');
    const { settings, profile } = this.context(session.profileId);
    if (profile.pending || await realpath(profile.sources.internal!.location) !== session.target) throw new Error('Профиль изменился. Восстановление не началось. Повторите проверку.');
    profile.baseline = undefined; profile.syncedAt = undefined; profile.commitRequired = false;
    profile.lastAction = { type: 'Восстановление предыдущих файлов', at: new Date().toISOString() };
    return this.writeFiles(session, session.files, settings);
  }
  private async prepareTransport(transport: Transport, target: string, profileId: string, incoming?: ExportSession, selectedRecords: RecordData[] = transport.records, acceptedPaths: string[] = []): Promise<ImportPreview> {
    this.importSession = null;
    if (!transport.records.length && transport.unavailablePaths?.length) {
      throw new Error('Нужны вложения для применения пакета. Поместите их рядом с частями .md и откройте пакет снова.');
    }
    const { profile } = this.context(profileId);
    if (profile.pending) throw new Error('Сначала подтвердите применение созданного пакета или отмените ожидание.');
    const root = await realpath(target);
    const configured = profile.sources.internal;
    if (!configured || root !== await realpath(configured.location)) throw new Error('Выбранная папка не совпадает с локальным репозиторием в настройках. Проверьте путь.');
    const local = await requireLocalReady(configured);
    const baseline = incoming ? incoming.sourceBaseline : await this.importBaseline(root, transport, profile);
    const before = incoming?.sourceBytes ?? (baseline ? await this.baselineContent(baseline) : transportBaseContent(transport));
    if (baseline && !incoming) await this.saveBaseline(before);
    this.permitted(profileId, selectedRecords);
    const selectedNames = new Set(selectedRecords.map(record => record.path)); const acceptedNames = new Set(acceptedPaths);
    if (acceptedNames.size !== acceptedPaths.length || acceptedPaths.some(name => !selectedNames.has(name))) throw new Error('Решение относится к файлу вне выбранного набора. Повторите проверку.');
    const canonical = materialize(transport, before);
    const prepared = await prepare(root, transport, baseline, canonical, selectedRecords, Boolean(incoming), acceptedNames);
    const files = prepared.files;
    const conflictPaths = new Set(prepared.conflicts.map(conflict => conflict.path));
    const applicableRecords = selectedRecords.filter(record => !conflictPaths.has(record.path));
    const token = randomUUID();
    const completeSelection = selectedRecords.length === transport.records.length && !incoming?.tree.excluded?.length && prepared.conflicts.length === 0;
    const updateCommon = transport.protocolVersion < 4 && completeSelection && !transport.targetState.startsWith('content:partial:') && (!incoming || incoming.incomingMode === 'repositories' || incoming.incomingMode === 'zero');
    if (updateCommon) await this.saveBaseline(canonical);
    const dirty = await affectedWorkingPaths(root, files);
    this.importSession = { acceptedPaths: [...acceptedPaths], unresolvedPaths: prepared.conflicts.map(conflict => conflict.path), dirtyStatus: dirty.status, overwritePaths: dirty.paths, localHead: local.head!, incoming, token, profileId, environment: 'internal', target: root, transport, records: applicableRecords, files, baseline, updateCommon };
    const changedPaths = new Set(files.map(file => file.path));
    const previewTransport = { ...transport, records: applicableRecords.filter(record => changedPaths.has(record.path) || (record.oldPath && changedPaths.has(record.oldPath))) };
    const entries = previewTransport.records.map(record => ({ path: record.path, oldPath: record.oldPath, operation: record.operation, size: record.size }));
    if (this.codeSession) {
      const code = this.codeSession; const localFiles = new Map<string, PreparedFile>();
      const snapshots = new Map(files.map(file => [file.path, file]));
      for (const record of selectedRecords) {
        for (const name of record.oldPath ? [record.oldPath, record.path] : [record.path]) {
          const snapshot = snapshots.get(name); const prior = snapshot ? snapshot.before : await optionalRead(await safePath(root, name));
          const mode = snapshot ? snapshot.beforeMode : prior === null ? null : (await lstat(await safePath(root, name))).mode & 0o777;
          localFiles.set(name, snapshot ? { ...snapshot, after: conflictPaths.has(record.path) ? name === record.oldPath ? null : canonical.get(record.path) ?? null : snapshot.after } : { path: name, before: prior, beforeMode: mode, after: conflictPaths.has(record.path) ? name === record.oldPath ? null : canonical.get(record.path) ?? null : prior, afterMode: conflictPaths.has(record.path) ? record.mode : mode ?? record.mode });
        }
      }
      this.codeSession = { ...code, localFiles, mergePreview: transport.protocolVersion === 7, sourceToken: code.sourceToken ?? code.token, token };
    }
    return { overwritePaths: dirty.paths, incomingMode: incoming?.incomingMode, token, workingChanges: local.workingChanges, packageId: transport.packageId, sourceState: transport.sourceState, targetState: transport.targetState,
      packageType: transport.packageType, changes: counts(previewTransport.records), files: transport.files.length, lineChanges: textChanges(previewTransport, before),
      entries, conflicts: prepared.conflicts, divergences: prepared.divergences, acceptedPaths: incoming ? [] : acceptedPaths };
  }
  async applyImport(token: string, overwrite = false): Promise<Settings> {
    try { return await this.applyPrepared(token, overwrite); }
    catch (error) { this.importSession = null; throw error; }
  }
  private async applyPrepared(token: string, overwrite: boolean): Promise<Settings> {
    const session = this.importSession;
    if (!session || session.token !== token) throw new Error('Просмотр пакета устарел. Выберите пакет заново.');
    if (session.unresolvedPaths.length) throw new Error('Сначала разрешите конфликты или исключите эти файлы из выбранного набора.');
    if (session.overwritePaths.length && !overwrite) throw new Error('Подтвердите перезапись незакоммиченных изменений.');
    const { settings, profile } = this.context(session.profileId, session.environment);
    const configured = profile.sources.internal;
    if (!configured || await realpath(configured.location) !== await realpath(session.target)) throw new Error('Локальный репозиторий или ветка изменились. Запустите синхронизацию заново.');
    const local = await requireLocalReady(configured);
    if (local.head !== session.localHead) throw new Error('Локальный HEAD изменился после просмотра. Проверьте применение заново.');
    if (session.incoming) await this.checkIncoming(session.incoming);
    const baseline = session.baseline;
    this.permitted(session.profileId, session.records);
    const before = session.incoming?.sourceBytes ?? (baseline ? await this.baselineContent(baseline) : new Map());
    const prepared = await prepare(session.target, session.transport, baseline, materialize(session.transport, before), session.records, Boolean(session.incoming), new Set(session.acceptedPaths));
    if (prepared.conflicts.length) throw new Error(`После проверки обнаружены конфликты:\n${prepared.conflicts.map(conflict => conflict.message).join('\n')}`);
    const files = prepared.files;
    if (files.length !== session.files.length || files.some((file, i) => file.path !== session.files[i]?.path || !sameBuffer(file.before, session.files[i]?.before ?? null) || file.beforeMode !== session.files[i]?.beforeMode)) throw new Error('Локальные файлы изменились после просмотра. Запустите синхронизацию заново.');
    const latest = await requireLocalReady(configured);
    if (latest.head !== session.localHead) throw new Error('Локальный HEAD изменился во время проверки. Проверьте применение заново.');
    if ((await affectedWorkingPaths(session.target, session.files)).status !== session.dirtyStatus) throw new Error('Git-статус выбранных файлов изменился. Проверьте применение заново.');
    profile.lastAction = { type: session.incoming ? 'Получение изменений из Git' : 'Применение пакета', at: new Date().toISOString() };
    if (session.updateCommon) profile.baseline = { state: session.transport.targetState, files: session.transport.files, scope: session.transport.scope };
    profile.syncedAt = new Date().toISOString();
    profile.commitRequired = false;
    settings.lastRepositories = [session.target, ...settings.lastRepositories.filter(p => p !== session.target)].slice(0, 10);
    return this.writeFiles(session, files, settings);
  }
  private async writeFiles(session: WriteSession, files: PreparedFile[], settings: Settings): Promise<Settings> {
    const { profile } = this.context(session.profileId); const configured = profile.sources.internal!;
    if (!files.length) { await this.store.save(settings); this.invalidate(); return this.store.get(); }
    const ready = await requireLocalReady(configured); const problems: string[] = [];
    if (await realpath(configured.location) !== session.target || ready.head !== session.localHead || (await affectedWorkingPaths(session.target, files)).status !== session.dirtyStatus) throw new Error('Папка, ветка, HEAD или Git-статус изменились. Запись не началась. Повторите проверку.');
    for (const file of files) { try { const filename = await safePath(session.target, file.path); const bytes = await optionalRead(filename); if (!sameBuffer(bytes, file.before) || (bytes !== null && ((await lstat(filename)).mode & 0o777) !== file.beforeMode)) problems.push(file.path); } catch (error) { throw Object.assign(new Error(`Проверка «${file.path}» не выполнена: ${error instanceof Error ? error.message : 'ошибка чтения'}. Запись не началась. Повторите проверку.`), { syncPath: file.path }); } }
    if (problems.length) throw new Error(`Файлы изменились после просмотра: ${problems.join(', ')}. Запись не началась. Повторите проверку.`);
    const directory = path.join(this.store.directory, 'backups', randomUUID());
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const journal: Journal = { action: settings.profiles.find(item => item.id === session.profileId)?.lastAction?.type ?? 'Применение изменений', schemaVersion: 3, profileId: session.profileId, branch: configured.branch, at: new Date().toISOString(), target: session.target, entries: [], createdDirectories: [], temporaryFiles: [], settingsBefore: this.store.get(), committed: false };
    try { for (const [index, file] of files.entries()) {
      const backup = file.before === null ? null : `${index}.bin`;
      if (backup) await writeFile(path.join(directory, backup), file.before!, { mode: 0o600, flag: 'wx' });
      journal.entries.push({ path: file.path, file: backup, mode: file.beforeMode, afterMode: file.afterMode,
        beforeSha256: file.before === null ? null : sha256(file.before), afterSha256: file.after === null ? null : sha256(file.after), touched: false });
    } } catch (error) { throw new Error(`Не удалось сохранить резервную копию: ${error instanceof Error ? error.message : 'ошибка записи'}. Файлы репозитория не изменены. Проверьте свободное место и права, затем повторите проверку.`); }
    const journalPath = path.join(directory, 'journal.json');
    const temporaries = files.map(file => file.after === null ? null : path.join(path.dirname(path.join(session.target, file.path)), `.reposync-${randomUUID()}.tmp`));
    journal.temporaryFiles = temporaries.filter((name): name is string => name !== null).map(name => path.relative(session.target, name).split(path.sep).join('/'));
    const progress = await open(path.join(directory, 'progress.log'), 'ax', 0o600);
    const append = async (event: ['t', number] | ['d', string]): Promise<void> => { await progress.writeFile(`${JSON.stringify(event)}\n`); await progress.sync(); };
    let writingPath = ''; try {
    await progress.writeFile('{"schemaVersion":1}\n'); await progress.sync();
    await atomicJSON(journalPath, journal);
    try {
      const beforeWrite = await requireLocalReady(configured);
      if (beforeWrite.head !== session.localHead) throw new Error('Локальный HEAD изменился перед записью. Проверьте применение заново.');
      if ((await affectedWorkingPaths(session.target, files)).status !== session.dirtyStatus) throw new Error('Git-статус выбранных файлов изменился. Проверьте применение заново.');
      const checkGit = await writeGitGuard(configured, session.localHead, session.dirtyStatus);
      for (const [index, file] of files.entries()) {
        writingPath = file.path;
        await checkGit();
        const filename = await safePath(session.target, file.path);
        const observed = await optionalRead(filename);
        if (!sameBuffer(observed, file.before) || (observed !== null && (await lstat(filename)).mode % 512 !== file.beforeMode)) throw new Error(`«${file.path}»: файл изменён другим процессом во время записи.`);
        await append(['t', index]); journal.entries[index]!.touched = true;
        if (file.after === null) await rm(filename);
        else {
          const relativeDirectory = path.posix.dirname(file.path);
          let partial = '';
          for (const segment of relativeDirectory === '.' ? [] : relativeDirectory.split('/')) {
            partial = partial ? `${partial}/${segment}` : segment;
            const next = await safePath(session.target, partial);
            try { await lstat(next); } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
              await append(['d', partial]); journal.createdDirectories.push(partial);
              await mkdir(next);
            }
          }
          const temporary = temporaries[index]!;
          try { await writeFile(temporary, file.after, { flag: 'wx', mode: file.afterMode }); await rename(temporary, filename); }
          finally { await rm(temporary, { force: true }); }
          await chmod(filename, file.afterMode);
        }
      }
      for (const file of files) {
        const filename = await safePath(session.target, file.path);
        if (!sameBuffer(await optionalRead(filename), file.after) || (file.after !== null && process.platform !== 'win32' && ((await lstat(filename)).mode & 0o777) !== file.afterMode)) throw new Error('Результат записи не прошёл проверку. Операция остановлена.');
      }
      await checkGit(true);
      await progress.close();
      await this.store.save(settings);
      journal.committed = true;
      await atomicJSON(journalPath, journal);
      this.invalidate();
      return this.store.get();
    } catch (error) {
      try {
        await restore(directory, journal);
        await this.store.save(journal.settingsBefore);
        await rm(journalPath);
      } catch { this.blocked = true; this.invalidate(); throw new Error(`Откат не завершён. Резервная копия сохранена в ${directory}. Не изменяйте файлы репозитория до восстановления.`); }
      this.invalidate();
      throw new Error(`Запись${writingPath ? ` «${writingPath}»` : ''} не выполнена: ${error instanceof Error ? error.message : 'ошибка записи'}. Изменения полностью отменены; повторите проверку.`);
    }
    } finally { await progress.close().catch(() => { /* cleanup after a failed transaction */ }); }
  }
  async recover(): Promise<void> {
    const directory = path.join(this.store.directory, 'backups');
    let names: string[];
    try { names = await readdir(directory); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    for (const name of names) {
      const folder = path.join(directory, name);
      let journal: Journal;
      try { journal = await readJournal(folder); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw new Error(`Журнал восстановления повреждён: ${folder}. Сохраните журнал и резервные копии для ручного восстановления.`); }
      if (!journal.committed) {
        await restore(folder, journal);
        await this.store.save(journal.settingsBefore);
        await rm(path.join(folder, 'journal.json'));
      }
    }
  }
}
export function parseIncomingSelection(value: unknown): IncomingSelection {
  if (value === undefined) throw new Error('Выберите основную ветку для сравнения.');
  if (!value || typeof value !== 'object' || !('mode' in value) || typeof value.mode !== 'string' || !['branch', 'branches', 'commit', 'range', 'repositories', 'zero'].includes(value.mode)) throw new Error('Выберите режим входящего сравнения.');
  const input = value as Record<string, unknown>;
  for (const key of ['commit', 'from']) if (input[key] !== undefined && (typeof input[key] !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(input[key]))) throw new Error('Выберите полный SHA коммита из истории удалённой ветки.');
  if (input.mode === 'range' && (!input.from || !input.commit)) throw new Error('Выберите начало и конец диапазона.');
  if (input.mode !== 'range' && input.from !== undefined) throw new Error('Начальный коммит доступен только для диапазона.');
  if ((input.mode === 'branch' || input.mode === 'branches' || input.mode === 'zero' || input.mode === 'repositories') && input.commit !== undefined) throw new Error('Для этого режима используется вершина удалённой ветки.');
  for (const key of ['branch', 'baseBranch']) if (input[key] !== undefined) { const name = input[key]; if (typeof name !== 'string') throw new Error('Некорректная ветка.'); validateSource({ kind: 'local', location: '.', branch: name }, 'internal'); }
  if ((input.mode === 'branch' || input.mode === 'branches') && !input.baseBranch) throw new Error('Выберите основную ветку.');
  return { branch: input.branch as string | undefined, baseBranch: input.mode === 'branch' || input.mode === 'branches' ? input.baseBranch as string | undefined : undefined, mode: input.mode as IncomingSelection['mode'], commit: input.commit as string | undefined, from: input.from as string | undefined };
}
function selectRecords(records: RecordData[], paths?: string[]): RecordData[] {
  if (paths === undefined) return records;
  const selected = new Set(paths); const available = new Set(records.map(record => record.path));
  if ((records.length > 0 && selected.size === 0) || selected.size !== paths.length || paths.some(name => !available.has(name))) throw new Error('Список выбранных файлов устарел. Обновите сравнение.');
  return records.filter(record => selected.has(record.path));
}
async function selectedAncestor(root: string, from: string, to: string): Promise<void> {
  try { await git(root, ['merge-base', '--is-ancestor', from, to]); }
  catch (error) {
    if (error instanceof Error && error.message.startsWith('Git завершился с кодом 1.')) throw new Error('Выбранный коммит отсутствует в истории выбранной ветки. Обновите историю и выберите коммит заново.');
    throw error;
  }
}
async function workingStatus(root: string): Promise<Analysis['workingChanges']> {
  const result = { staged: 0, unstaged: 0, untracked: 0 };
  const status = (await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])).toString('utf8').split('\0');
  for (let index = 0; index < status.length; index++) {
    const entry = status[index]; if (!entry) continue;
    if (entry.startsWith('??')) result.untracked++;
    else { if (entry[0] !== ' ') result.staged++; if (entry[1] !== ' ') result.unstaged++; }
    if (entry[0] === 'R' || entry[0] === 'C') index++;
  }
  return result;
}
function textChanges(transport: Transport, before: Map<string, Buffer>): { added: number; removed: number } {
  const result = { added: 0, removed: 0 };
  const deadline = Date.now() + 1000;
  const countLines = (bytes: Buffer | undefined): number => {
    if (!bytes || bytes.includes(0) || !Buffer.from(bytes.toString('utf8')).equals(bytes)) return 0;
    const text = bytes.toString('utf8'); return text ? text.split('\n').length - (text.endsWith('\n') ? 1 : 0) : 0;
  };
  for (const record of transport.records) {
    if (record.operation === 'RENAME') continue;
    if (record.operation === 'MODIFY') {
      for (const hunk of parsePatch(decode(record).toString('utf8')).flatMap(patch => patch.hunks)) {
        result.added += hunk.lines.filter(line => line.startsWith('+')).length;
        result.removed += hunk.lines.filter(line => line.startsWith('-')).length;
      }
    } else {
      const old = before.get(record.path); const next = record.operation === 'REPLACE' ? decode(record) : undefined;
      if (transport.protocolVersion >= 4 && Date.now() < deadline && old && next && [old, next].every(bytes => !bytes.includes(0) && Buffer.from(bytes.toString('utf8')).equals(bytes))) {
        const diff = diffLines(old.toString('utf8'), next.toString('utf8'), { timeout: Math.min(50, Math.max(1, deadline - Date.now())) });
        if (diff) { for (const part of diff) { if (part.added) result.added += part.count ?? 0; if (part.removed) result.removed += part.count ?? 0; } continue; }
      }
      if (record.operation !== 'DELETE') result.added += countLines(decode(record));
      if (record.operation !== 'ADD') result.removed += countLines(before.get(record.path));
    }
  }
  return result;
}
function sameBuffer(a: Buffer | null, b: Buffer | null): boolean { return a === null || b === null ? a === b : a.equals(b); }
function buildDiff(previous: FileEntry[], tree: Tree, before: Map<string, Buffer>, fullFiles = false): RecordData[] {
  const old = new Map(previous.map(f => [f.path, f]));
  const current = new Map(tree.files.map(f => [f.path, f]));
  const removed = previous.filter(f => !current.has(f.path));
  const added = tree.files.filter(f => !old.has(f.path));
  const consumed = new Set<string>();
  const patchDeadline = Date.now() + 1000;
  const renamedCandidates = new Map<string, FileEntry[]>();
  for (const file of added) {
    const candidates = renamedCandidates.get(file.sha256) ?? [];
    candidates.push(file); renamedCandidates.set(file.sha256, candidates);
  }
  const records: RecordData[] = [];
  for (const file of removed) {
    const rename = renamedCandidates.get(file.sha256)?.pop();
    if (rename) {
      consumed.add(rename.path);
      records.push({ path: rename.path, oldPath: file.path, operation: 'RENAME', size: rename.size, mode: rename.mode, beforeSha256: file.sha256, afterSha256: rename.sha256, encoding: 'RAW', payload: '' });
    } else records.push({ path: file.path, operation: 'DELETE', size: 0, mode: file.mode, beforeSha256: file.sha256, encoding: 'RAW', payload: '' });
  }
  for (const file of tree.files) {
    if (consumed.has(file.path)) continue;
    const previous = old.get(file.path);
    const bytes = tree.bytes.get(file.path)!;
    if (!previous) records.push({ path: file.path, operation: 'ADD', size: file.size, mode: file.mode, afterSha256: file.sha256, ...encode(bytes) });
    else if (previous.sha256 !== file.sha256 || previous.mode !== file.mode) {
      const prior = before.get(file.path)!;
      const oldText = fullFiles ? '' : prior.toString('utf8');
      const newText = fullFiles ? '' : bytes.toString('utf8');
      const text = !fullFiles && !prior.includes(0) && !bytes.includes(0) && Buffer.from(oldText).equals(prior) && Buffer.from(newText).equals(bytes);
      const remaining = patchDeadline - Date.now();
      const patch = text && remaining > 0 ? createTwoFilesPatch(`a/${file.path}`, `b/${file.path}`, oldText, newText, '', '', { context: 3, timeout: Math.min(50, remaining) }) : undefined;
      if (patch !== undefined && applyPatch(oldText, patch, { fuzzFactor: 0, autoConvertLineEndings: false }) !== newText) throw new Error('Не удалось построить изменения с точным сохранением байтов. Пакет не создан.');
      records.push({ path: file.path, operation: patch !== undefined ? 'MODIFY' : 'REPLACE', size: file.size, mode: file.mode,
        beforeSha256: previous.sha256, afterSha256: file.sha256, ...encode(patch !== undefined ? Buffer.from(patch) : bytes) });
    }
  }
  return records;
}
async function optionalRead(filename: string): Promise<Buffer | null> {
  try {
    const stat = await lstat(filename);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Путь назначения не указывает на обычный файл. Проверьте структуру репозитория.');
    if (stat.size > MAX_BYTES) throw new Error('Локальный файл превышает 512 МБ. Исключите его из синхронизации.');
    return await readFile(filename);
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}
function transportBaseContent(transport: Transport): Map<string, Buffer> {
  return new Map(transport.records.flatMap(record => record.mergeBase ? [[record.oldPath ?? record.path, decode(record.mergeBase)] as const] : []));
}
function materialize(transport: Transport, before: Map<string, Buffer>): Map<string, Buffer> {
  const result = transport.protocolVersion >= 4 ? new Map<string, Buffer>() : new Map(before);
  let decodedBytes = 0;
  for (const record of transport.records) {
    const name = record.oldPath ?? record.path; const old = result.get(name);
    if (transport.protocolVersion < 4 && (record.operation === 'ADD' ? !!old : !old || sha256(old) !== record.beforeSha256)) throw new Error(`Изменения не соответствуют исходному состоянию файла: ${name}. Проверьте выбранный пакет.`);
    let bytes: Buffer | undefined;
    if (record.operation === 'RENAME' && transport.protocolVersion < 4) bytes = old;
    else if (record.operation !== 'DELETE') {
      const payload = decode(record); decodedBytes += payload.length;
      if (decodedBytes > MAX_BYTES) throw new Error('Объём восстановленных данных превышает 512 МБ.');
      if (record.operation === 'MODIFY') {
        if (!old || old.includes(0) || !Buffer.from(old.toString('utf8')).equals(old)) throw new Error('Текстовые изменения требуют файла в кодировке UTF-8.');
        const next = applyPatch(old.toString('utf8'), payload.toString('utf8'), { fuzzFactor: 0, autoConvertLineEndings: false });
        if (next === false) throw new Error(`Изменения файла повреждены: ${name}. Получите исходный пакет заново.`); bytes = Buffer.from(next);
      } else bytes = payload;
    }
    result.delete(name);
    if (bytes) {
      if (bytes.length !== record.size || sha256(bytes) !== record.afterSha256) throw new Error(`Контрольная сумма результата не совпадает: ${record.path}. Получите исходный пакет заново.`);
      if (record.path !== name && result.has(record.path)) throw new Error('Путь после переименования занят другим файлом.');
      result.set(record.path, bytes);
    }
  }
  if (result.size !== transport.files.length || transport.files.some(file => { const bytes = result.get(file.path); return !bytes || bytes.length !== file.size || sha256(bytes) !== file.sha256; })) throw new Error('Состав файлов не соответствует результату пакета. Получите исходный пакет заново.');
  return result;
}
async function prepare(root: string, transport: Transport, baseline: Baseline | undefined, canonical: Map<string, Buffer>, records: RecordData[] = transport.records, overwriteReplacement = false, acceptedPaths: ReadonlySet<string> = new Set()): Promise<{ files: PreparedFile[]; conflicts: NonNullable<ImportPreview['conflicts']>; divergences: NonNullable<ImportPreview['divergences']> }> {
  if (transport.protocolVersion < 4 && transport.packageType === 'diff' && (!baseline || baseline.state !== transport.sourceState || baseline.scope !== transport.scope)) throw new Error('Общее состояние не соответствует пакету. Проверьте порядок применения пакетов и выбранный профиль.');
  if (baseline) {
    const metadata = new Map(baseline.files.map(file => [file.path, file]));
    const targetFiles = new Map(transport.files.map(file => [file.path, file]));
    for (const record of transport.records) { metadata.delete(record.oldPath ?? record.path); if (record.operation !== 'DELETE') metadata.set(record.path, targetFiles.get(record.path)!); }
    if (metadata.size !== transport.files.length || transport.files.some(file => { const old = metadata.get(file.path); return !old || old.mode !== file.mode || old.sha256 !== file.sha256 || old.size !== file.size; })) throw new Error('Права доступа к файлам не соответствуют результату пакета. Получите исходный пакет заново.');
  }
  const inventory = new Map(baseline?.files.map(file => [file.path, file]) ?? []);
  const prepared: PreparedFile[] = [];
  const conflicts: NonNullable<ImportPreview['conflicts']> = []; const divergences: NonNullable<ImportPreview['divergences']> = [];
  for (const record of records) {
    try {
    const name = record.oldPath ?? record.path; const filename = await safePath(root, name);
    const old = await optionalRead(filename); const mode = old === null ? null : (await lstat(filename)).mode & 0o777;
    const prior = inventory.get(name);
    const contentMatches = old !== null && sha256(old) === record.beforeSha256;
    const modeMatches = old !== null && (process.platform === 'win32' || Boolean(mode! & 0o111) === Boolean((transport.protocolVersion >= 4 ? record.beforeMode : prior?.mode ?? 0)! & 0o111));
    let after = canonical.get(record.path) ?? null;
    let afterMode = record.mode;
    const operationName: Record<Operation, string> = { ADD: 'добавление', MODIFY: 'изменение', DELETE: 'удаление', RENAME: 'переименование', REPLACE: 'замена файла' };
    const conflict = (reason: string): never => { throw new Error(`Конфликт: ${operationName[record.operation]} «${name}». ${reason} Эта операция пропущена, файл не изменён.`); };
    if (overwriteReplacement || acceptedPaths.has(record.path)) {
      if (record.operation !== 'DELETE' && after === null) throw new Error(`Входящая версия «${record.path}» недоступна. Получите исходные данные заново.`);
      const start = prepared.length;
      if (record.operation === 'RENAME') {
        const destination = await safePath(root, record.path);
        const existing = await optionalRead(destination);
        const destinationMode = existing === null ? null : (await lstat(destination)).mode & 0o777;
        if (old !== null) prepared.push({ path: name, before: old, after: null, beforeMode: mode, afterMode });
        if (!sameBuffer(existing, after) || (existing !== null && process.platform !== 'win32' && Boolean(destinationMode! & 0o111) !== Boolean(afterMode & 0o111))) prepared.push({ path: record.path, before: existing, after, beforeMode: destinationMode, afterMode });
      } else if (!sameBuffer(old, after) || (old !== null && after !== null && process.platform !== 'win32' && Boolean(mode! & 0o111) !== Boolean(afterMode & 0o111))) {
        prepared.push({ path: record.path, before: old, after, beforeMode: mode, afterMode });
      }
      if (overwriteReplacement && prepared.length > start) {
        const reasons: string[] = [];
        if (record.operation === 'ADD' ? old !== null : old === null) reasons.push(old === null ? 'Исходный файл отсутствует локально.' : 'По этому пути уже есть другой файл.');
        else if (old !== null && !contentMatches) reasons.push('Локальное содержимое отличается от исходной версии входящего изменения.');
        if (old !== null && record.operation !== 'ADD' && !modeMatches) reasons.push('Права на выполнение отличаются от исходной версии.');
        if (record.oldPath && prepared.slice(start).some(file => file.path === record.path && file.before !== null)) reasons.push(`Назначение «${record.path}» занято другой версией.`);
        if (reasons.length) divergences.push({ path: record.path, message: reasons.join(' ') });
      }
      continue;
    }
    // A patch describes a transition, not a requirement to recreate its old state.
    if (record.operation === 'DELETE' && old === null) continue;
    if (record.operation === 'RENAME' && old === null) {
      const destination = await safePath(root, record.path);
      const existing = await optionalRead(destination);
      if (existing !== null && sha256(existing) === record.afterSha256 && (process.platform === 'win32' || Boolean((await lstat(destination)).mode & 0o111) === Boolean(record.mode & 0o111))) continue;
      if (existing !== null) conflict(`Исходного файла нет, а путь назначения «${record.path}» уже занят другим содержимым.`);
      prepared.push({ path: record.path, before: null, after, beforeMode: null, afterMode });
      continue;
    }
    if (record.operation !== 'DELETE' && record.operation !== 'RENAME' && old !== null && sha256(old) === record.afterSha256
      && (process.platform === 'win32' || Boolean(mode! & 0o111) === Boolean(record.mode & 0o111) || (record.operation === 'MODIFY' && prior?.mode === record.mode))) continue;
    let merged: Buffer | undefined;
    if (transport.protocolVersion === 7 && record.operation !== 'ADD' && record.operation !== 'DELETE' && record.operation !== 'RENAME') {
      const base = record.mergeBase ? decode(record.mergeBase) : undefined;
      if (!base || old === null || after === null) conflict('Исходная версия или локальный файл недоступны. Автоматическое слияние невозможно.');
      else {
        if (sha256(base) !== record.beforeSha256 || (process.platform !== 'win32' && Boolean(mode! & 0o111) !== Boolean(record.mergeBase!.mode & 0o111))) conflict('Исходная версия или права файла не совпадают с пакетом.');
        if (sha256(old) !== record.beforeSha256) {
          if (mode !== record.mode && mode !== record.mergeBase!.mode) conflict('Права файла изменены независимо. Разрешите конфликт вручную.');
          const result = await mergeText(root, old, base, after, record.path);
          if (!result) conflict('Изменения пересекаются. Выберите входящую или локальную версию.');
          else { merged = result; after = result; }
        }
      }
    }
    if (transport.protocolVersion === 7 && record.operation === 'DELETE' && old !== null && sha256(old) !== record.beforeSha256) conflict('Файл изменён локально, а входящая версия его удаляет. Разрешите конфликт вручную.');
    if (record.operation === 'ADD') { if (old !== null && (sha256(old) !== record.afterSha256 || (process.platform !== 'win32' && Boolean(mode! & 0o111) !== Boolean(record.mode & 0o111)))) conflict('Файл уже существует и отличается от входящего. Выберите «Принять входящий файл» для замены с резервной копией или «Оставить локальный файл».'); }
    else if (old === null && (record.operation === 'MODIFY' || record.operation === 'REPLACE')) {
      // The verified canonical tree already contains the complete final bytes.
      // If the receiving path is absent, materialize them as a new file.
      prepared.push({ path: record.path, before: null, after, beforeMode: null, afterMode });
      continue;
    }
    else if (old === null) conflict(`Исходного файла «${name}» нет в локальном репозитории, поэтому применить эту операцию невозможно.`);
    else if (merged) { /* retain the reviewed three-way result */ }
    else if (record.operation === 'MODIFY' || ((transport.protocolVersion >= 4 || overwriteReplacement) && record.operation === 'REPLACE')) {
      const target = canonical.get(record.path);
      if (!target) return conflict('Не удалось прочитать входящую версию файла.');
      after = target;
      afterMode = record.mode;
    } else if (!contentMatches) conflict('Локальное содержимое отличается от исходного файла, на котором построен diff.');
    else if (!modeMatches) conflict('Права на выполнение файла отличаются от исходного состояния diff.');
    if (record.operation === 'RENAME') {
      if (await optionalRead(await safePath(root, record.path)) !== null) conflict(`Путь назначения «${record.path}» уже существует.`);
      prepared.push({ path: name, before: old, after: null, beforeMode: mode, afterMode });
    }
    if (record.operation === 'RENAME' || !sameBuffer(old, after) || mode !== afterMode) prepared.push({ path: record.path, before: record.operation === 'RENAME' ? null : old, after, beforeMode: record.operation === 'RENAME' ? null : mode, afterMode });
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith('Конфликт: ')) throw Object.assign(new Error(`Подготовка ${record.operation} «${record.path}» не выполнена: ${error instanceof Error ? error.message : 'ошибка чтения'}. Применение не началось. Устраните причину и повторите проверку.`), { syncPath: record.path });
      conflicts.push({ path: record.path, operation: record.operation, message: error.message });
    }
  }
  if (prepared.reduce((sum, file) => sum + (file.before?.length ?? 0) + (file.after?.length ?? 0), 0) > MAX_BYTES * 2) throw new Error('Подготовленные файлы превышают защитный лимит');
  checkFilePaths(prepared);
  return { files: prepared, conflicts, divergences };
}
async function mergeText(root: string, local: Buffer, base: Buffer, incoming: Buffer | null, name: string): Promise<Buffer | null> {
  if (!incoming || [local, base, incoming].some(bytes => bytes.includes(0) || !Buffer.from(bytes.toString('utf8')).equals(bytes))) return null;
  const directory = await mkdtemp(path.join(tmpdir(), 'reposync-merge-'));
  try {
    const localPath = path.join(directory, 'local'); const basePath = path.join(directory, 'base'); const incomingPath = path.join(directory, 'incoming');
    await Promise.all([writeFile(localPath, local, { flag: 'wx', mode: 0o600 }), writeFile(basePath, base, { flag: 'wx', mode: 0o600 }), writeFile(incomingPath, incoming, { flag: 'wx', mode: 0o600 })]);
    return await git(root, ['merge-file', '--stdout', localPath, basePath, incomingPath], undefined, undefined, 30_000);
  } catch (error) {
    // merge-file returns the number of conflicts, capped at 127.
    if (error instanceof Error && 'gitExitCode' in error && typeof error.gitExitCode === 'number' && error.gitExitCode >= 1 && error.gitExitCode <= 127) return null;
    throw new Error(`Не удалось объединить «${name}»: ${error instanceof Error ? error.message : 'ошибка Git'}`);
  }
  finally { await rm(directory, { recursive: true, force: true }); }
}
function filePreview(file: PreparedFile, beforeLabel: string, afterLabel: string): CodePreview {
  const describe = (bytes: Buffer | null, mode: number | null): string => bytes === null ? 'нет файла' : `${bytes.length} байт${mode ? `, права ${mode.toString(8)}` : ''}${bytes.subarray(0, 3).equals(Buffer.from([239, 187, 191])) ? ', BOM' : ''}${bytes.length <= 128 * 1024 && bytes.includes(13) ? ', содержит CR' : ''}${bytes.length && bytes.at(-1) !== 10 ? ', без завершающего LF' : ''}`;
  const result: CodePreview = { before: '', after: '', beforeLabel, afterLabel, details: `${file.path}: ${beforeLabel} — ${describe(file.before, file.beforeMode)} → ${afterLabel} — ${describe(file.after, file.afterMode)}. ${sameBuffer(file.before, file.after) && (file.beforeMode === null || file.beforeMode === file.afterMode) ? 'Изменение не требуется.' : file.after === null ? 'Результат операции: удалить файл.' : file.before === null ? 'Результат операции: создать файл.' : 'Результат операции: версия справа.'}` };
  const bytes = [file.before, file.after].filter((value): value is Buffer => value !== null);
  if (bytes.some(value => value.length > 128 * 1024)) result.message = 'Файл больше 128 КБ. Построчный просмотр недоступен; применение сохраняет полные байты.';
  else if (bytes.some(value => value.includes(0) || !Buffer.from(value.toString('utf8')).equals(value))) result.message = 'Бинарный файл. Построчный просмотр недоступен; применение сохраняет полные байты.';
  else { result.before = file.before?.toString('utf8') ?? ''; result.after = file.after?.toString('utf8') ?? ''; }
  return result;
}
function checkFilePaths(files: readonly { path: string }[]): void {
  const names = new Set<string>();
  for (const file of files) { const name = file.path.toLowerCase(); if (names.has(name)) throw new Error(`Операции пересекаются на пути «${file.path}». Запись не началась. Уточните выбор.`); names.add(name); }
  for (const name of names) { let parent = path.posix.dirname(name); while (parent !== '.') { if (names.has(parent)) throw new Error(`Конфликт файла и каталога: «${name}». Запись не началась. Уточните выбор.`); parent = path.posix.dirname(parent); } }
}
async function readJournal(directory: string): Promise<Journal> {
  const filename = await safePath(directory, 'journal.json'); const bytes = await optionalRead(filename);
  if (bytes === null) throw Object.assign(new Error('Журнал отсутствует.'), { code: 'ENOENT' });
  const raw = object(JSON.parse(bytes.toString('utf8')) as unknown);
  if ((raw.schemaVersion !== undefined && raw.schemaVersion !== 2 && raw.schemaVersion !== 3) || typeof raw.committed !== 'boolean' || !Array.isArray(raw.entries) || raw.entries.length > 100_000) throw new Error('Неподдерживаемая версия или повреждённый журнал.');
  const paths = (value: unknown): string[] => { if (!Array.isArray(value) || value.length > 100_000) throw new Error('Повреждён список путей.'); return value.map((item: unknown) => { const name = string(item); validatePath(name); return name; }); };
  const hash = (value: unknown): string | null => { if (value === null) return null; const result = string(value, 64); if (!/^[a-f0-9]{64}$/.test(result)) throw new Error('Повреждена контрольная сумма.'); return result; };
  const entries = raw.entries.map((value: unknown): BackupEntry => {
    const item = object(value); const name = string(item.path); validatePath(name); const file = item.file === null ? null : string(item.file);
    if ((file !== null && !/^\d+\.bin$/.test(file)) || typeof item.touched !== 'boolean') throw new Error('Повреждена запись резервной копии.');
    const beforeSha256 = hash(item.beforeSha256); const afterSha256 = hash(item.afterSha256); const mode = item.mode === null ? null : integer(item.mode, 0, 0o777);
    if ((file === null) !== (beforeSha256 === null) || (mode === null) !== (beforeSha256 === null)) throw new Error('Неполная запись резервной копии.');
    return { path: name, file, mode, beforeSha256, afterSha256, touched: item.touched, afterMode: raw.schemaVersion !== undefined ? integer(item.afterMode, 0, 0o777) : undefined };
  });
  checkFilePaths(entries); const target = string(raw.target); if (!path.isAbsolute(target)) throw new Error('Некорректная папка восстановления.');
  const journal: Journal = { target, entries, settingsBefore: parseSettings(object(raw.settingsBefore)), committed: raw.committed, createdDirectories: paths(raw.createdDirectories), temporaryFiles: paths(raw.temporaryFiles) };
  if (raw.schemaVersion === 2 || raw.schemaVersion === 3) { journal.schemaVersion = raw.schemaVersion; journal.action = string(raw.action, 100); journal.profileId = string(raw.profileId, 36); journal.branch = string(raw.branch, 255); journal.at = string(raw.at, 40); if (!Number.isFinite(Date.parse(journal.at))) throw new Error('Повреждена дата копии.'); }
  if (journal.schemaVersion === 3 && !journal.committed) {
    const log = await optionalRead(await safePath(directory, 'progress.log')); if (!log) throw new Error('Журнал событий отсутствует.');
    const end = log.lastIndexOf(10); if (end < 0) throw new Error('Заголовок журнала событий повреждён.');
    const lines = log.subarray(0, end).toString('utf8').split('\n');
    const header = object(JSON.parse(lines.shift()!) as unknown); if (header.schemaVersion !== 1) throw new Error('Неподдерживаемый журнал событий.');
    for (const line of lines) {
      const event: unknown = JSON.parse(line);
      if (!Array.isArray(event) || event.length !== 2) throw new Error('Повреждено событие восстановления.');
      if (event[0] === 't') journal.entries[integer(event[1], 0, journal.entries.length - 1)]!.touched = true;
      else if (event[0] === 'd') { const name = string(event[1]); validatePath(name); if (!journal.entries.some(entry => entry.path.startsWith(name + '/'))) throw new Error('Каталог вне операции восстановления.'); if (!journal.createdDirectories.includes(name)) journal.createdDirectories.push(name); }
      else throw new Error('Неизвестное событие восстановления.');
    }
  }
  return journal;
}
async function restore(directory: string, journal: Journal): Promise<void> {
  const entries = journal.entries.flatMap((entry, index) => {
    if (!entry.touched) return [];
    const id = sha256(`${path.basename(directory)}:${index}`).slice(0, 32);
    const temporary = entry.file === null ? null : path.posix.join(path.posix.dirname(entry.path), `.reposync-rollback-${id}.tmp`);
    return [{ entry, temporary }];
  }).reverse();
  const temporaries = entries.flatMap(({ temporary }) => temporary === null ? [] : [temporary]);
  const reserved = journal.temporaryFiles.length === temporaries.length && journal.temporaryFiles.every((name, i) => name === temporaries[i]);
  for (const name of journal.temporaryFiles) await rm(await safePath(journal.target, name), { force: true });
  if (journal.committed || (!reserved && temporaries.length)) {
    // Persist ownership before any temporary file can survive an interrupted rollback.
    if (!reserved) for (const name of temporaries) {
      try {
        await lstat(await safePath(journal.target, name));
        throw new Error('Путь для временного файла отката уже занят.');
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    journal.temporaryFiles = temporaries;
    journal.committed = false;
    await atomicJSON(await safePath(directory, 'journal.json'), journal);
  }
  for (const { entry, temporary } of entries) {
    const filename = await safePath(journal.target, entry.path);
    const current = await optionalRead(filename);
    const currentHash = current === null ? null : sha256(current);
    if (currentHash !== entry.beforeSha256 && currentHash !== entry.afterSha256) throw new Error('Файл изменён другим процессом. Автоматический откат остановлен, чтобы сохранить эти изменения.');
    if (currentHash === entry.beforeSha256) { if (current !== null && entry.mode !== null) await chmod(filename, entry.mode); continue; }
    if (entry.file === null) await rm(filename, { force: true });
    else {
      const currentMode = current === null ? null : (await lstat(filename)).mode & 0o777;
      const bytes = await readFile(await safePath(directory, entry.file));
      if (sha256(bytes) !== entry.beforeSha256) throw new Error(`Резервная копия «${entry.path}» повреждена.`);
      await mkdir(path.dirname(filename), { recursive: true });
      const staging = await safePath(journal.target, temporary!);
      const handle = await open(staging, 'wx', 0o600);
      try {
        try {
          await handle.writeFile(bytes);
          await handle.chmod(entry.mode ?? 0o644);
          await handle.sync();
        } finally { await handle.close(); }
        await safePath(journal.target, temporary!);
        const verified = await safePath(journal.target, entry.path);
        const observed = await optionalRead(verified);
        const observedMode = observed === null ? null : (await lstat(verified)).mode & 0o777;
        if (!sameBuffer(observed, current) || observedMode !== currentMode) throw new Error('Файл изменён другим процессом во время отката.');
        await rename(staging, verified);
        if (sha256(await readFile(verified)) !== entry.beforeSha256) throw new Error('Восстановленный файл не прошёл проверку целостности.');
      } finally { await rm(await safePath(journal.target, temporary!), { force: true }); }
    }
  }
  for (const name of [...journal.createdDirectories].reverse()) {
    try { await rmdir(await safePath(journal.target, name)); }
    catch (error) { if (!['ENOENT', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error; }
  }
}

async function affectedWorkingPaths(root: string, files: PreparedFile[]): Promise<{ status: string; paths: NonNullable<ImportPreview['overwritePaths']> }> {
  const dirty = await workingPaths(root); const paths: NonNullable<ImportPreview['overwritePaths']> = [];
  const statuses = files.map(file => {
    let match = dirty.get(file.path);
    for (let parent = path.posix.dirname(file.path); !match && parent !== '.'; parent = path.posix.dirname(parent)) { const candidate = dirty.get(parent + '/') ?? dirty.get(parent); if (candidate?.status.startsWith('!!')) match = candidate; }
    if (match?.status) paths.push({ path: file.path, staged: match.staged });
    return [file.path, match?.status ?? '', match?.index ?? ''];
  });
  return { status: JSON.stringify(statuses), paths };
}
