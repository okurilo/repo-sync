import { useEffect, useRef, type HTMLAttributes, type ReactNode } from 'react';
import styled, { createGlobalStyle, css } from 'styled-components';
import { tokens } from '../theme/tokens';
export const GlobalStyle = createGlobalStyle({
  '*': { boxSizing: 'border-box' }, body: { margin: 0, fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif', fontSize: tokens.typography.body, background: 'var(--bg)', color: 'var(--text)' },
  'button, input, textarea, select': { font: 'inherit' }, button: { cursor: 'pointer' }, 'button:disabled': { cursor: 'not-allowed', opacity: 0.45 },
  'input, textarea, select': { width: '100%', minWidth: 0, color: 'var(--text)', background: 'var(--input)', border: '1px solid var(--line)', borderRadius: 5, padding: '8px 10px' },
  'input[type=checkbox]': { width: 'auto', flexShrink: 0 }, 'input::placeholder, textarea::placeholder': { color: 'var(--muted)' }, 'input, textarea': { caretColor: 'var(--accent)' }, label: { display: 'grid', gap: 8 }, fieldset: { border: 0, minWidth: 0, margin: 0, padding: 0 },
  h1: { fontSize: 27, letterSpacing: '-0.8px', margin: '0 0 10px' }, h2: { fontSize: 18, margin: '0 0 16px' }, h3: { margin: '0 0 12px' }, p: { lineHeight: 1.6 }, small: { color: 'var(--muted)' },
  'pre, code': { fontFamily: tokens.typography.mono, fontSize: 12, overflowWrap: 'anywhere' }, 'a, summary': { cursor: 'pointer', color: 'var(--accent)' },
  table: { width: '100%', borderCollapse: 'collapse' }, th: { textAlign: 'left', padding: 8, color: 'var(--muted)' },
});
const enter = css`animation: reposync-reveal ${tokens.motion.duration} ${tokens.motion.easing};`;
export const Button = styled('button')<{ $primary?: boolean; $danger?: boolean }>(({ $primary, $danger }) => ({ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 8, padding: '8px 12px', borderRadius: tokens.radius.control, border: '1px solid transparent', background: $primary ? 'var(--accent)' : 'var(--raised)', color: $primary ? 'var(--bg)' : $danger ? 'var(--danger)' : 'var(--text)', fontWeight: 600, lineHeight: 1.35, minHeight: 34 }));
export const IconButton = styled(Button)({ padding: 9, background: 'transparent' });
export const Row = styled('div')({ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' });
export const WorkflowActions = styled(Row)({ justifyContent: 'space-between', padding: '18px 0', marginTop: 24, borderTop: '1px solid var(--line)', background: 'var(--bg)', gap: 16, '& > div': { minWidth: 0 }, '@media(max-width: 700px)': { alignItems: 'stretch', '& > button': { flex: '1 1 auto' } } });
export const SourceForm = styled('section')({ maxWidth: 760, margin: '28px 0', '& fieldset': { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 20 }, '& label': { fontSize: 13, fontWeight: 600 }, '& small': { fontWeight: 400, lineHeight: 1.6 }, '@media(max-width: 700px)': { '& fieldset': { gridTemplateColumns: 'minmax(0, 1fr)' } } });
export const Surface = styled('section')({ background: 'var(--surface)', borderRadius: 0, padding: 24 });
export const Badge = styled('span')({ display: 'inline-flex', gap: 6, alignItems: 'center', padding: '2px 0', borderRadius: 0, background: 'transparent', color: 'var(--muted)', fontSize: 11, fontWeight: 650, letterSpacing: '0.2px', lineHeight: 1.4, maxWidth: '100%', overflowWrap: 'anywhere' });
export const Status = styled('div')<{ $error?: boolean }>(({ $error }) => ({ margin: '16px 0', padding: '12px 16px', background: $error ? 'var(--removed)' : 'var(--tint)', color: $error ? 'var(--danger)' : 'var(--text)', borderRadius: 8, lineHeight: 1.5, overflowWrap: 'anywhere' }));
export const Muted = styled('p')({ color: 'var(--muted)' });
export const Overlay = styled('div')({ position: 'fixed', inset: 0, background: '#00000070', zIndex: 20, display: 'grid', placeItems: 'center', padding: 24 });
function dialogControls(dialog: HTMLElement | null): HTMLElement[] {
  return [...(dialog?.querySelectorAll<HTMLElement>('button, input, textarea, select, summary, [tabindex="0"]') ?? [])]
    .filter(element => element.tabIndex >= 0 && !element.matches(':disabled') && element.checkVisibility({ visibilityProperty: true }));
}
function DialogFrame({ children, onClose, locked, ...props }: HTMLAttributes<HTMLElement> & { onClose?: () => void; locked?: boolean }): React.JSX.Element {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const controls = dialogControls(ref.current);
    (controls.find(element => element.matches('input')) ?? controls[0] ?? ref.current)?.focus();
    return () => previous?.focus();
  }, []);
  return <section {...props} ref={ref} tabIndex={-1} onKeyDown={event => {
    if (event.key === 'Escape' && !locked && onClose) { event.preventDefault(); onClose(); }
    if (event.key !== 'Tab') return;
    const controls = dialogControls(ref.current);
    const first = controls[0]; const last = controls.at(-1);
    const active = document.activeElement;
    if (!controls.length || active === ref.current || active === (event.shiftKey ? first : last)) {
      event.preventDefault();
      (event.shiftKey ? last : first)?.focus();
    }
  }}>{children}</section>;
}
export const Dialog = styled(DialogFrame)({ display: 'flex', flexDirection: 'column', maxHeight: '90vh', width: 600, maxWidth: '100%', borderRadius: 16, background: 'var(--surface)', boxShadow: tokens.shadows.dialog }, enter);
export const Sheet = styled(Dialog)({ width: 560, marginLeft: 'auto', height: 'calc(100dvh - 48px)', maxHeight: 'calc(100dvh - 48px)' });
export const DialogHeader = styled(Row)({ flexShrink: 0, padding: '24px 28px', justifyContent: 'space-between', '& h2': { margin: 0 } });
export const DialogBody = styled('div')({ padding: '0 28px 24px', overflowY: 'auto', display: 'grid', gap: 18, minHeight: 0 });
export const DialogFooter = styled(Row)({ flexShrink: 0, padding: '20px 28px', background: 'var(--raised)', borderRadius: '0 0 16px 16px' });
export function SegmentedControl<T extends string>({ value, options, onChange }: { value: T; options: { value: T; label: string }[]; onChange: (value: T) => void }): React.JSX.Element {
  return <Row role="group" style={{ padding: 4, background: 'var(--raised)', borderRadius: 10, gap: 4 }}>{options.map(option => <Button type="button" key={option.value} aria-label={option.label} aria-pressed={value === option.value} style={{ flex: 1, background: value === option.value ? 'var(--surface)' : 'transparent', color: value === option.value ? 'var(--accent)' : 'var(--muted)' }} onClick={() => onChange(option.value)}>{option.label}</Button>)}</Row>;
}
export function EmptyState({ title, children }: { title: string; children: ReactNode }): React.JSX.Element {
  return <Surface style={{ textAlign: 'center', padding: '72px 24px' }}><h2>{title}</h2>{children}</Surface>;
}
export function StepIndicator({ steps, current }: { steps: string[]; current: number }): React.JSX.Element {
  return <Row aria-label="Этапы синхронизации" style={{ margin: '24px 0', paddingBottom: 18, borderBottom: '1px solid var(--line)', gap: 24, fontSize: 13, fontVariantNumeric: 'tabular-nums' }}>{steps.map((step, index) => <span key={step} aria-current={index === current ? 'step' : undefined} style={{ color: index === current ? 'var(--accent)' : 'var(--muted)', fontWeight: index === current ? 650 : 400 }}><span style={{ marginRight: 8, opacity: index === current ? 1 : 0.7 }}>{index + 1}</span>{step}</span>)}</Row>;
}
