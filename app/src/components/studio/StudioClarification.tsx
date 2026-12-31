import { ArrowUp, Pencil, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { StudioTarget } from '../../storyboard/contract';
import { isCompositionShortcutEvent, matchesShortcut, shortcutAria, shortcutTitle } from '../../editor/keyboardShortcuts';
import { useKeyboardShortcuts } from '../shortcuts/KeyboardShortcutProvider';
import { MAX_CLARIFICATION_ANSWER_LENGTH, type StudioClarificationChoice } from './studioRequests';
import { studioTargetKey } from './studioTargetOptions';
import type { StudioTurn } from './useStudioChat';

interface ClarificationOption {
  key: string;
  label: string;
  choice: StudioClarificationChoice;
  details?: string;
  disabled?: boolean;
}

export function StudioClarification({ id, turn, targetLabel, visible, focusRequest, canRespond, recovering,
  answer = '', onAnswerChange, onStop, choose, dismiss }: {
  id: string;
  turn: StudioTurn;
  targetLabel: (target: StudioTarget) => string | undefined;
  visible: boolean;
  focusRequest: number;
  canRespond: boolean;
  recovering?: boolean;
  answer?: string;
  onAnswerChange?: (answer: string) => void;
  onStop?: () => void;
  choose: (choice: StudioClarificationChoice) => void;
  dismiss: () => void;
}) {
  const { t } = useTranslation();
  const { overrides: shortcuts } = useKeyboardShortcuts();
  const root = useRef<HTMLDivElement>(null);
  const answerField = useRef<HTMLTextAreaElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const focusCustom = useRef(false);
  const composing = useRef(false);
  const options: ClarificationOption[] = turn.clarification
    ? turn.clarification.options.map((option, index) => ({ key: `${option.kind}/${index}`, label: option.label,
      details: option.answer, choice: { kind: 'answer', option }, disabled: option.kind === 'target' && !targetLabel(option.target) }))
    : (turn.targetChoices ?? []).flatMap(target => {
      const name = targetLabel(target);
      if (!name) return [];
      return [{ key: studioTargetKey(target), label: name, choice: { kind: 'target', target, label: name } }];
    });
  const [customOpen, setCustomOpen] = useState(!options.length || Boolean(answer));
  const question = turn.clarification?.question ?? turn.reply;

  useLayoutEffect(() => {
    if (!visible) return;
    const popup = root.current;
    const dock = popup?.closest<HTMLElement>('[data-storybook-studio]');
    const composer = dock?.querySelector<HTMLElement>('.studio-composer-area');
    if (!popup || !dock || !composer) return;
    const position = () => {
      const bounds = dock.getBoundingClientRect();
      const anchor = composer.getBoundingClientRect();
      const margin = 8;
      const space = Math.max(0, bounds.height - margin * 2);
      const minimum = Math.min(205, space);
      const bottom = Math.max(margin, Math.min(bounds.bottom - anchor.top + 5, bounds.height - margin - minimum));
      popup.style.insetBlockEnd = `${bottom}px`;
      popup.style.maxBlockSize = `${Math.min(380, Math.max(0, bounds.height - margin - bottom))}px`;
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(dock);
    observer.observe(composer);
    return () => observer.disconnect();
  }, [visible]);

  useLayoutEffect(() => {
    if (!visible) return;
    const popup = root.current;
    const dock = popup?.closest('[data-storybook-studio]');
    const focused = document.activeElement;
    if (!popup || !dock) return;
    if (focused instanceof HTMLElement && dock.contains(focused) && !popup.contains(focused)) {
      previousFocus.current = focused;
    }
    const composingDraft = focused instanceof HTMLTextAreaElement && focused.hasAttribute('data-studio-composer-input')
      && Boolean(focused.value.trim());
    if (focusRequest || (dock.contains(focused) && !composingDraft)) {
      const first = focusRequest ? answerField.current?.value.trim() ? answerField.current
        : popup.querySelector<HTMLButtonElement>('[data-studio-clarification-option]:not(:disabled)') ?? answerField.current : null;
      (first ?? popup).focus({ preventScroll: true });
    }
  }, [focusRequest, visible]);

  useLayoutEffect(() => {
    if (customOpen && focusCustom.current) answerField.current?.focus({ preventScroll: true });
    focusCustom.current = false;
  }, [customOpen]);

  const close = (restoreFocus: boolean) => {
    const popup = root.current;
    if (restoreFocus && popup?.contains(document.activeElement)) {
      const previous = previousFocus.current;
      const fallback = popup.closest('[data-storybook-studio]')?.querySelector<HTMLElement>('[data-studio-clarification-reopen], [data-studio-composer-input]');
      (previous?.isConnected && previous.getClientRects().length && !previous.matches(':disabled') ? previous : fallback)
        ?.focus({ preventScroll: true });
    }
    dismiss();
  };

  useEffect(() => {
    if (!visible) return;
    const pointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Element) || root.current?.contains(event.target)
          || event.target.closest('[data-studio-clarification-reopen]')) return;
      dismiss();
    };
    const keyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      const focused = document.activeElement;
      const inDock = root.current?.closest('[data-storybook-studio]')?.contains(focused);
      if (!inDock && focused !== document.body) return;
      if (inDock) event.preventDefault();
      close(true);
    };
    document.addEventListener('pointerdown', pointerDown);
    document.addEventListener('keydown', keyDown);
    return () => {
      document.removeEventListener('pointerdown', pointerDown);
      document.removeEventListener('keydown', keyDown);
    };
  });

  const submitAnswer = () => {
    if (canRespond && answer.trim()) choose({ kind: 'manual', answer });
  };

  if (!visible || !question) return null;
  return <div ref={root} id={id} className="studio-clarification" data-studio-clarification-dialog role="dialog"
    aria-labelledby={`${id}-question`} aria-modal="false" tabIndex={-1}>
    <header className="studio-clarification-header">
      <h3 id={`${id}-question`}>{question}</h3>
      <button type="button" className="studio-icon-button" aria-label={t('common.close')} title={t('common.close')}
        data-studio-clarification-close onClick={() => close(true)}><X size={15} aria-hidden="true" /></button>
    </header>
    {recovering && <p className="studio-help" role="status">{t('studio.chatRetryUsingLatestPage')}</p>}
    {options.length > 0 && <div className="studio-clarification-options">
      {options.map(option => <button type="button" className="studio-button" key={option.key}
        data-studio-clarification-option={option.key} disabled={!canRespond || option.disabled}
        aria-description={option.details !== option.label ? option.details : undefined}
        title={option.disabled ? t('studio.targetUnavailable') : option.details} onClick={() => choose(option.choice)}>{option.label}</button>)}
    </div>}
    {turn.error && <p className="studio-error-text" role="alert">{turn.error}</p>}
    <div className="studio-clarification-manual">
      <button type="button" className="studio-turn-action" data-studio-clarification-custom aria-expanded={customOpen}
        aria-controls={`${id}-custom`} onClick={() => {
          focusCustom.current = !customOpen;
          setCustomOpen(value => !value);
        }}><Pencil size={13} aria-hidden="true" />{t('studio.clarificationCustom')}</button>
      {customOpen && <form className="studio-clarification-answer" id={`${id}-custom`} onSubmit={event => { event.preventDefault(); submitAnswer(); }}>
        <textarea ref={answerField} rows={2} value={answer} maxLength={MAX_CLARIFICATION_ANSWER_LENGTH}
          aria-label={t('studio.clarificationAnswerLabel')} placeholder={t('studio.clarificationAnswerPrompt')}
          onChange={event => onAnswerChange?.(event.target.value)} onCompositionStart={() => { composing.current = true; }}
          onCompositionEnd={() => { composing.current = false; }} onKeyDown={event => {
            if (!composing.current && !isCompositionShortcutEvent(event.nativeEvent)
              && matchesShortcut(shortcuts, 'sendMessage', event.nativeEvent)) {
              event.preventDefault();
              if (!event.repeat) submitAnswer();
            }
          }} />
        <button type="submit" className="studio-send" disabled={!canRespond || !answer.trim()}
          aria-label={t('studio.clarificationSendAnswer')} aria-keyshortcuts={shortcutAria(shortcuts, 'sendMessage')}
          title={shortcutTitle(t('studio.clarificationSendAnswer'), shortcuts, 'sendMessage')}><ArrowUp size={17} aria-hidden="true" /></button>
      </form>}
      {onStop && <button type="button" className="studio-turn-action" data-studio-clarification-stop onClick={onStop}>
        {t('studio.conversationMode.stopClarification')}
      </button>}
    </div>
  </div>;
}
