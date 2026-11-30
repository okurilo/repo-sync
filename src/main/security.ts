import { sha256 } from './infra/git';
import type { Finding, RecordData } from '../shared/types';
import { decode } from './transport';

export interface PrivateFinding { public: Finding; value: string; offset: number; payloadLine?: number }
export const MAX_FINDINGS = 10_000;
export function checkFindingLimit(count: number): void {
  if (count > MAX_FINDINGS) throw new Error('Найдено больше 10 000 совпадений. Исключите часть файлов и повторите проверку.');
}
interface Rule { pattern: RegExp; reason: string; severity: 'warning' | 'block'; replacement: string; group?: number }
const rules: Rule[] = [
  { pattern: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g, reason: 'Возможный закрытый ключ', severity: 'block', replacement: 'REPOSYNC_REDACTED' },
  { pattern: /(?:password|secret|token|api[_-]?key|accessToken|refreshToken|clientSecret|authorization)\s*["']?\s*[:=]\s*["']?([^\s"'`,;}{]{4,})/gi, group: 1, reason: 'Возможный пароль или токен', severity: 'block', replacement: 'REPOSYNC_REDACTED' },
  { pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[A-Z0-9]{16}|sk-[A-Za-z0-9_-]{20,})\b/g, reason: 'Возможный ключ доступа к API', severity: 'block', replacement: 'REPOSYNC_REDACTED' },
  { pattern: /\b[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, reason: 'Возможный адрес электронной почты', severity: 'warning', replacement: 'test@example.invalid' },
  { pattern: /(?<!\w)(?:\+\d[\d ()-]{8,}\d|[78]\s*\(?\d{3}\)?[ -]?\d{3}[ -]?\d{2}[ -]?\d{2})(?!\w)/g, reason: 'Возможный номер телефона', severity: 'warning', replacement: '+70000000000' },
  { pattern: /[А-ЯЁ][а-яё]{2,}\s+[А-ЯЁ][а-яё]{2,}\s+[А-ЯЁ][а-яё]{2,}/g, reason: 'Возможное ФИО на русском языке', severity: 'warning', replacement: 'Тестовый Пользователь' },
  { pattern: /\b[A-Z][a-z]{2,}\s+[A-Z][a-z]{2,}\b/g, reason: 'Возможное имя на английском языке', severity: 'warning', replacement: 'Test User' },
  { pattern: /(?:firstName|lastName|middleName|fullName|fio|employeeName|customerName|personName)\s*["']?\s*[:=]\s*["']([^"'\r\n]{2,80})["']/gi, group: 1, reason: 'Возможное имя в поле данных', severity: 'warning', replacement: 'Test User' },
];
export function findingLocation(record: RecordData, payloadLine: number, payload?: string): { line: number; before: boolean } {
  if (record.operation !== 'MODIFY') return { line: payloadLine, before: false };
  let old = 0; let next = 0;
  const lines = (payload ?? decode(record).toString('utf8')).split('\n');
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i] ?? ''; const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (hunk) { old = Number(hunk[1]); next = Number(hunk[2]); continue; }
    if (!old && !next) continue;
    if (i + 1 === payloadLine) return { line: text.startsWith('-') ? old : next, before: text.startsWith('-') };
    if (text.startsWith('-')) old++; else if (text.startsWith('+')) next++; else if (text.startsWith(' ')) { old++; next++; }
  }
  return { line: payloadLine, before: false };
}
export function scan(records: RecordData[], local: boolean): PrivateFinding[] {
  const findings: PrivateFinding[] = [];
  for (const record of records) {
    if (record.operation === 'DELETE') continue;
    const bytes = decode(record);
    const text = bytes.toString('utf8');
    const canReplace = local && record.encoding === 'RAW' && record.operation !== 'RENAME';
    const sensitiveFile = /(?:^|\/)\.env(?:\.|$)|\.(?:pem|key)$/i.test(record.path);
    if (sensitiveFile) {
      checkFindingLimit(findings.length + 1);
      findings.push({ public: { id: sha256(`${record.path}:sensitive-file`).slice(0, 20), path: record.path, line: 1, preview: 'Имя файла с возможными данными доступа', context: { before: '', match: record.path, after: '', location: 'Проверка по имени или расширению файла: .env, .pem, .key' }, reason: 'Файл может содержать данные доступа', severity: 'block', replacement: '', canReplace: false }, value: '', offset: 0 });
    }
    const firstFinding = findings.length;
    for (const rule of rules) {
      rule.pattern.lastIndex = 0;
      let line = 1;
      let nextBreak = text.indexOf('\n');
      for (const match of text.matchAll(rule.pattern)) {
        const value = match[rule.group ?? 0];
        if (!value || value === 'REPOSYNC_REDACTED' || value === 'test@example.invalid' || /^\*+$/.test(value)) continue;
        const offset = match.index + (rule.group ? match[0].lastIndexOf(value) : 0);
        while (nextBreak >= 0 && nextBreak < offset) {
          line++;
          nextBreak = text.indexOf('\n', nextBreak + 1);
        }
        checkFindingLimit(findings.length + 1);
        const context = /(?:mock|mocks|fixtures|test-data|seed|demo)(?:\/|$)/i.test(record.path) ? ' · контекст тестовых данных' : '';
        findings.push({ public: { id: sha256(`${record.path}:${offset}:${rule.reason}:${value}`).slice(0, 20), path: record.path, line,
          preview: value.slice(0, 160), reason: rule.reason + context,
          severity: rule.severity, replacement: rule.replacement, canReplace }, value, offset });
      }
    }
    const matches = findings.slice(firstFinding);
    for (const item of matches) {
      const payloadLine = item.public.line;
      const location = findingLocation(record, payloadLine, text);
      item.payloadLine = payloadLine; item.public.line = location.line;
      const before = text.slice(Math.max(0, item.offset - 160), item.offset);
      const valueEnd = item.offset + item.value.length;
      const after = text.slice(valueEnd, valueEnd + 160).split('\n', 1)[0]!;
      item.public.context = { before: before.slice(before.lastIndexOf('\n') + 1), match: text.slice(item.offset, item.offset + Math.min(item.value.length, 160)) + (item.value.length > 160 ? '…' : ''), after, location: `${record.operation === 'MODIFY' ? 'Изменения · ' : ''}${location.before ? 'строка до изменений:' : 'строка после изменений:'} ${location.line}` };
    }
  }
  return findings;
}
