// Exercise the per-file security review with real component output and controlled state.
const fs = require('node:fs'); const vm = require('node:vm'); const assert = require('node:assert/strict'); const ts = require('typescript'); const React = require('react');
const securityReviewSource = fs.readFileSync('src/renderer/features/SecurityReview.tsx', 'utf8'); const workflowSource = fs.readFileSync('src/renderer/features/SyncWorkflow.tsx', 'utf8');
const mainSource = fs.readFileSync('src/main/main.ts', 'utf8');
assert(!/position:\s*['"]sticky['"]/.test(securityReviewSource), 'review summary must not create a second sticky footer inside its bounded workspace');
assert(/ReviewActionBar = styled\(ActionBar\)\(\{ position: 'fixed'/.test(workflowSource) && workflowSource.includes('ReviewActionBarSpace'), 'review footer is viewport-fixed and has a content spacer');
assert(mainSource.includes('const MAX_FINDING_ID_LENGTH = 25;') && /engine\.exportPackage\(string\(args\[0\], 36\), args\[1\]\.map\(findingId\), args\[2\]\)/.test(mainSource), 'export accepts complete IDs for findings from the source version');
assert(/engine\.finding\(string\(args\[0\], 36\), findingId\(args\[1\]\)\)/.test(mainSource), 'open-finding accepts complete IDs for findings from the source version');
const states = []; let stateIndex = 0;
const react = { ...React, useState(initial) { const index = stateIndex++; if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial; return [states[index], next => states[index] = typeof next === 'function' ? next(states[index]) : next]; }, useMemo: fn => fn() };
const components = new Map(); const component = name => { if (!components.has(name)) components.set(name, Object.assign(() => null, { displayName: name })); return components.get(name); };
const styledFactory = () => new Proxy(() => undefined, { apply: () => component('Styled') });
const styled = new Proxy(styledFactory, { get: () => styledFactory });
const moduleReview = { exports: {} }; const code = ts.transpileModule(fs.readFileSync('src/renderer/features/SecurityReview.tsx', 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const jsxRuntime = { jsx(type, props, key) { return { type, props: props ?? {}, key }; }, jsxs(type, props, key) { return { type, props: props ?? {}, key }; }, Fragment: Symbol('Fragment') };
vm.runInNewContext(code, { exports: moduleReview.exports, require(name) { if (name === 'react') return react; if (name === 'styled-components') return { __esModule: true, default: styled }; if (name === 'react/jsx-runtime') return jsxRuntime; if (name === '../ui/components') return { Button: component('Button'), Muted: component('Muted'), Row: component('Row') }; return {}; } });
const analysis = { entries: [{ path: 'src/a.txt', operation: 'REPLACE' }, { path: 'src/clean.ts', operation: 'ADD' }, { path: 'blocked/key.json', operation: 'ADD', excludedBy: '*.json' }], findings: [
  { id: 'replaceable', path: 'src/a.txt', line: 1, severity: 'warn', reason: 'Email', preview: 'a@example.test', canReplace: true, context: { before: '', match: 'a@example.test', after: '' } },
  { id: 'not-replaceable', path: 'src/a.txt', line: 2, severity: 'block', reason: 'Token', preview: 'token', canReplace: false },
  { id: 'already-kept', path: 'src/a.txt', line: 3, severity: 'warn', reason: 'Name', preview: 'Alice', canReplace: true }
] };
let lastProps; const actions = [];
function render(props = lastProps) { stateIndex = 0; lastProps = props; return moduleReview.exports.SecurityReview(props); }
const props = { analysis, kept: ['already-kept'], selectedPaths: ['src/a.txt', 'src/clean.ts'], redactedIds: [], decide: (...args) => actions.push(args), togglePath: (...args) => actions.push(args), open: (...args) => actions.push(['open', ...args]), busy: false };
function walk(node, visit) { if (Array.isArray(node)) { for (const child of node) walk(child, visit); return; } if (!node || typeof node !== 'object') return; visit(node); const children = Array.isArray(node.props?.children) ? node.props.children : [node.props?.children]; for (const child of children) walk(child, visit); }
function textOf(node) { if (node === null || node === undefined || typeof node === 'boolean') return ''; if (typeof node === 'string' || typeof node === 'number') return String(node); if (Array.isArray(node)) return node.map(textOf).join(''); return textOf(node.props?.children); }
function allText(node) { return textOf(node); }
function button(node, exact) { let found; walk(node, item => { if (item.type?.displayName === 'Button' && textOf(item).trim() === exact) found = item; }); return found; }
(async () => {
  let view = render(props); let text = allText(view);
  assert(text.includes('a.txt') && text.includes('clean.ts') && text.includes('key.json'), 'tree contains included, clean and rule-excluded files');
  assert(text.includes('Нужно решение · 2') && text.includes('Без совпадений') && text.includes('Исключено правилом'), `tree status distinguishes review states: ${text}`);
  button(view, 'Принять файл · 2').props.onClick(); assert.equal(JSON.stringify(actions.pop()), JSON.stringify([['replaceable', 'not-replaceable'], 'keep']));
  view = render({ ...props, kept: ['already-kept', 'not-replaceable'] });
  button(view, 'Заменить нерешённые на * · 1').props.onClick(); assert.equal(JSON.stringify(actions.pop()), JSON.stringify([['replaceable'], 'mask']));
  view = render({ ...props, redactedIds: ['replaceable'], kept: ['already-kept'] });
  assert.equal(states[2], 'src/a.txt', 'rerender preserves the selected file');
  view = render({ ...props, redactedIds: ['replaceable'], automaticMaskIds: ['replaceable'] });
  let covered;
  walk(view, node => { if (node.type === 'select' && node.props?.['aria-label']?.endsWith('Email')) covered = node; });
  assert(covered?.props.disabled && allText(covered).includes('Перекрыто другой заменой'));
  const renamed = { ...analysis, entries: analysis.entries.map(entry => entry.path === 'src/a.txt' ? { ...entry, operation: 'RENAME' } : entry) };
  view = render({ ...props, analysis: { ...renamed, findings: renamed.findings.map(finding => ({ ...finding, canReplace: false })) } });
  assert(allText(view).includes('Переименование переносится целиком.'));
  assert(button(view, 'Заменить нерешённые на * · 0').props.disabled);
  states[2] = 'src/clean.ts';
  const cleanView = render({ ...props, redactedIds: ['replaceable'], kept: ['already-kept'] });
  assert(allText(cleanView).includes('Автоматическая проверка может пропустить'), 'clean file has explicit review guidance');
  assert(button(cleanView, 'Следующий нерешённый').props.disabled === false, 'navigation remains available while unresolved findings exist');
  assert(cleanView.props?.children, 'workspace remains mounted after selection changes');
  states.length = 0;
  const paths = ['first.txt', 'resolved.txt', 'masked.txt', 'omitted.txt', 'blocked.txt', 'last.txt'];
  const navigation = { ...props, analysis: {
    entries: paths.map(path => ({ path, operation: 'ADD', ...(path === 'blocked.txt' ? { excludedBy: '*.txt' } : {}) })),
    findings: paths.map(path => ({ id: path, path, line: 1, reason: 'Email', preview: 'email', canReplace: true }))
  }, selectedPaths: paths.filter(path => path !== 'omitted.txt'), kept: ['resolved.txt'], redactedIds: ['masked.txt'] };
  view = render(navigation);
  states[0] = 'first.txt';
  view = render(navigation);
  button(view, 'Принять файл · 1').props.onClick();
  assert.equal(states[2], 'last.txt', 'accept advances past resolved, masked and excluded files');
  view = render(navigation);
  let activePath;
  walk(view, node => { if (node.props?.['aria-current'] === 'page') activePath = textOf(node); });
  assert.equal(activePath, 'last.txt', 'next file remains visible in the tree despite the search filter');
  button(view, 'Принять файл · 1').props.onClick();
  assert.equal(states[2], 'first.txt', 'accept wraps to an earlier unresolved file');
  view = render({ ...navigation, kept: ['resolved.txt', 'last.txt'] });
  button(view, 'Принять файл · 1').props.onClick();
  assert.equal(states[2], 'first.txt', 'accepting the last unresolved file preserves selection');
  view = render(navigation);
  button(view, 'Заменить нерешённые на * · 1').props.onClick();
  assert.equal(states[2], 'first.txt', 'mask does not automatically navigate');
  states[0] = '';
  states[1] = true;
  text = allText(render(navigation));
  assert(text.includes('first.txt') && text.includes('last.txt'), 'unresolved filter keeps the included files that need a decision');
  assert(!text.includes('omitted.txt') && !text.includes('blocked.txt'), 'unresolved filter hides files omitted from the package');
  states.length = 0;
  const many = Array.from({ length: 1005 }, (_, index) => ({ path: `file-${index}.txt`, operation: 'ADD' }));
  const large = render({ ...props, analysis: { entries: many, findings: [] }, selectedPaths: [], kept: [] });
  assert(!allText(large).includes('file-1004.txt'), 'files beyond the first batch remain hidden');
  button(large, 'Показать ещё · осталось 5').props.onClick();
  assert(allText(render()).includes('file-1004.txt'), 'show more reveals the remaining files');
  console.log('PASS: complete file tree, statuses, bulk keep/mask scope, clean files, rule exclusions and persistent review workspace');
})().catch(error => { console.error(error); process.exitCode = 1; });
