import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type FormEvent, type KeyboardEvent } from 'react';
import { ArrowUp, BookOpen, ChevronLeft, Clipboard, FileText, ImageIcon, ImagePlus, Images, Palette, Plus, Settings2, Square, UsersRound, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { localizeAppError } from '../../i18n';
import { getProjectLanguage } from '../../project/languages';
import { getStoryboard } from '../../project/storyboard';
import { MAX_STUDIO_SOURCE_LENGTH, type StudioAction, type StudioDockProps } from '../../storyboard/contract';
import { buildStudioContext } from '../../storyboard/preview';
import { IllustrationPanel } from './IllustrationPanel';
import { StudioCharactersPanel } from './StudioCharactersPanel';
import { StudioComposerMaterials } from './StudioComposerMaterials';
import { StudioElapsedTime } from './StudioElapsedTime';
import { StudioModelPicker } from './StudioModelPicker';
import { StudioCharacterExtractionStatus, StudioHistory, StudioManuscriptPanel, StudioPaginationPanel, StudioStoryboardPanel, StudioStylePanel } from './StudioPanels';
import { buildManualPagination, buildPaginationIntent, canPaginateStudio, describeStudioPage, type IllustrationRequest } from './studioRequests';
import { useIllustrationQueue } from './useIllustrationQueue';
import { studioChatProgressKey, useStudioChat, type StudioIntent, type StudioTurn } from './useStudioChat';
import { useStudioMaterials } from './useStudioMaterials';
import './studio.css';

type Drawer = 'history' | 'source' | 'style' | 'characters' | 'story' | 'queue' | 'proposal';
type ManuscriptFocus = 'manuscript' | 'pagination';
const COMPOSER_LIMIT = 8000;

export function StudioDock(props: StudioDockProps) {
  return <StudioSession key={props.workspaceId} {...props} />;
}

function StudioSession(props: StudioDockProps) {
  const { t } = useTranslation();
  const { project, workspaceId, language, selectedIndex } = props;
  const { panelActive, focusRequest, openManuscriptRequest, onActivityChange } = props;
  const board = useMemo(() => getStoryboard(project), [project]);
  const context = useMemo(() => buildStudioContext({ workspace_id: workspaceId, state: project }, language,
    selectedIndex === null ? null : board.page_ids[selectedIndex] ?? null),
  [board, language, project, selectedIndex, workspaceId]);
  const currentPage = context.pages.find(page => page.id === context.selectedPageId);
  const missingPages = context.pages.filter(page => !page.hasImage && !page.printOnly);
  const connected = props.enabled && props.available;
  const studioId = useId();
  const root = useRef<HTMLElement>(null);
  const drawerBody = useRef<HTMLDivElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const attachButton = useRef<HTMLButtonElement>(null);
  const drawerNavigation = useRef(0);
  const historyScroll = useRef({ top: 0, follow: true, visible: false });
  const handledRequests = useRef({ focus: 0, manuscript: 0 });
  const live = useRef(props);
  useLayoutEffect(() => { live.current = props; }, [props]);
  const getProps = useCallback(() => live.current, []);

  const [drawer, setDrawer] = useState<Drawer>('history');
  const [manuscriptFocus, setManuscriptFocus] = useState<ManuscriptFocus | null>(null);
  const [paginationInstructions, setPaginationInstructions] = useState('');
  const [revisingPagination, setRevisingPagination] = useState(false);
  const [attachmentMenu, setAttachmentMenu] = useState(false);
  const [referencePreview, setReferencePreview] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const { models } = props;
  const { model, effort } = models.selection;
  const queue = useIllustrationQueue(getProps, models.selection, connected);
  const chat = useStudioChat(getProps, models.selection, connected, queue.enqueue);
  const materials = useStudioMaterials(getProps);
  const source = materials.draft?.text ?? board.source;
  const revision = revisingPagination ? chat.proposal : null;
  const attachedSource = materials.draft?.attached && source.trim() ? source : undefined;
  const { references, characters } = board;
  const canPaginate = canPaginateStudio(props.project, context);
  const { registerImages } = props;
  const { enqueue } = queue;
  const { importPaths, importFiles } = materials;
  const ready = connected && Boolean(model);
  const queueCount = queue.jobs.filter(job => !['applied', 'kept'].includes(job.status)).length;
  const queueActive = queue.jobs.some(job => job.status === 'drawing' || job.status === 'applying');
  const queueNeedsReview = queue.jobs.some(job => job.status === 'review');
  const lastTurn = chat.turns[chat.turns.length - 1];
  const currentTurn = chat.phase ? lastTurn : undefined;
  const activity = queueNeedsReview || chat.proposal ? 'review' : queueActive || chat.phase ? 'working' : 'idle';

  useEffect(() => { onActivityChange(activity); }, [activity, onActivityChange]);

  useLayoutEffect(() => {
    registerImages(actions => enqueue(actions.filter(action => action.type === 'illustrate'), { model, effort }));
    return () => registerImages(null);
  }, [enqueue, registerImages, model, effort]);

  const openDrawer = useCallback((section: Drawer, focus: ManuscriptFocus | null = null) => {
    drawerNavigation.current += 1;
    setDrawer(section);
    setAttachmentMenu(false);
    setError('');
    setManuscriptFocus(focus);
    setRevisingPagination(false);
  }, []);

  useEffect(() => {
    const onDrop = (event: Event) => {
      const paths = (event as CustomEvent<{ paths?: unknown }>).detail?.paths;
      if (!Array.isArray(paths) || paths.some(path => typeof path !== 'string')) return;
      openDrawer(paths.some(path => /\.(txt|md|docx)$/i.test(path)) ? 'source' : 'style');
      void importPaths(paths);
    };
    window.addEventListener('storybook-studio-drop', onDrop);
    return () => window.removeEventListener('storybook-studio-drop', onDrop);
  }, [importPaths, openDrawer]);

  useLayoutEffect(() => {
    if (!panelActive) {
      drawerNavigation.current += 1;
      setAttachmentMenu(false);
      return;
    }
    const previous = handledRequests.current;
    handledRequests.current = { focus: focusRequest, manuscript: openManuscriptRequest };
    if (previous.manuscript !== openManuscriptRequest) openDrawer('source', 'manuscript');
    else if (previous.focus !== focusRequest) {
      if (textarea.current) textarea.current.focus();
      else root.current?.querySelector<HTMLButtonElement>('[data-studio-connect]')?.focus();
    }
  }, [focusRequest, openDrawer, openManuscriptRequest, panelActive]);

  useLayoutEffect(() => {
    if (!panelActive || !manuscriptFocus || drawer !== 'source') return;
    const selector = manuscriptFocus === 'pagination' ? '[data-studio-pagination-instructions]' : '[data-studio-manuscript]';
    root.current?.querySelector<HTMLTextAreaElement>(selector)?.focus();
    setManuscriptFocus(null);
  }, [drawer, manuscriptFocus, panelActive]);

  useLayoutEffect(() => {
    const input = textarea.current;
    if (!input) return;
    const fit = () => {
      input.style.height = '0px';
      input.style.height = `${Math.min(144, input.scrollHeight)}px`;
    };
    let width = input.clientWidth;
    fit();
    const observer = new ResizeObserver(() => {
      if (input.clientWidth === width) return;
      width = input.clientWidth;
      fit();
    });
    observer.observe(input);
    return () => observer.disconnect();
  }, [message, panelActive, props.enabled]);

  useEffect(() => {
    if (!attachmentMenu || !panelActive) return;
    const close = (event: Event) => {
      if (!(event.target instanceof Element) || !event.target.closest('[data-studio-attachments]')) {
        setAttachmentMenu(false);
      }
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('focusin', close);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('focusin', close);
    };
  }, [attachmentMenu, panelActive]);

  const activeDrawer = drawer;
  useLayoutEffect(() => {
    const history = historyScroll.current;
    const scroller = drawerBody.current;
    const visible = panelActive && drawer === 'history';
    if (visible && scroller) {
      if (history.follow) scroller.scrollTop = scroller.scrollHeight;
      else if (!history.visible) scroller.scrollTop = history.top;
    }
    history.visible = visible;
  }, [drawer, chat.turns, panelActive]);
  useLayoutEffect(() => {
    if (drawer === 'style' && referencePreview) drawerBody.current?.querySelector('.studio-reference-preview')?.scrollIntoView({ block: 'nearest' });
  }, [drawer, referencePreview]);
  const chooseSource = () => { openDrawer('source'); void materials.chooseSource(); };
  const chooseReferences = () => { openDrawer('style'); void materials.chooseReferences(); };
  const handlePaste = (event: ClipboardEvent<HTMLElement>) => {
    const files = [...event.clipboardData.files].filter(file => file.type.startsWith('image/'));
    if (files.length) {
      if (event.target instanceof Element && event.target.closest('[data-studio-character-form]')) return;
      event.preventDefault();
      event.stopPropagation();
      openDrawer('style');
      void importFiles(files);
      return;
    }
    const field = event.target;
    if (!(field instanceof HTMLTextAreaElement)) return;
    const text = event.clipboardData.getData('text/plain');
    const lengthAfterPaste = text.length + field.value.length - (field.selectionEnd - field.selectionStart);
    if (field === textarea.current && lengthAfterPaste > COMPOSER_LIMIT) {
      event.preventDefault();
      if (text.length <= COMPOSER_LIMIT) {
        setError(t('studio.promptTooLong', { limit: COMPOSER_LIMIT }));
        return;
      }
      const pendingSource = materials.draft?.text;
      if (pendingSource?.trim() && pendingSource !== project.storyboard?.source && pendingSource !== text) {
        setError(t('studio.manuscriptDraftConflict'));
        return;
      }
      openDrawer('source');
      materials.pasteSource(text);
    } else if (field.hasAttribute('data-studio-manuscript') && lengthAfterPaste > MAX_STUDIO_SOURCE_LENGTH) {
      event.preventDefault();
      setError(t('studio.sourceTooLong', { limit: MAX_STUDIO_SOURCE_LENGTH }));
    }
  };

  const prepareManualPages = (script: string) => {
    openDrawer('source');
    if (!canPaginate) {
      setError(t('studio.paginationBlocked'));
      return;
    }
    const pagination = buildManualPagination(script);
    if (!pagination) {
      setError(t('studio.scriptInvalid'));
      return;
    }
    chat.proposeManualPages(pagination, script);
    openDrawer('proposal');
  };

  const applyLocal = (action: StudioAction, expectedLastModified?: string) => {
    try {
      const live = getProps();
      live.apply([action], expectedLastModified ?? live.context().lastModified);
      setError('');
      return true;
    } catch (error) {
      setError(localizeAppError(error));
      return false;
    }
  };

  const runChat = (intent: StudioIntent, retryOf?: StudioTurn) => {
    historyScroll.current.follow = true;
    openDrawer('history');
    const navigation = drawerNavigation.current;
    void chat.send(intent, retryOf).then(destination => {
      if (!destination) return;
      if (destination === 'characters' && (navigation !== drawerNavigation.current || !getProps().panelActive)) return;
      setDrawer(current => current === 'history' ? destination : current);
    });
  };

  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    if (!ready || chat.phase || !message.trim()) return;
    const proposal = activeDrawer === 'proposal' ? chat.proposal : null;
    runChat(proposal ? buildPaginationIntent(t, proposal.source, message, proposal.action)
      : { message: message.trim(), source: attachedSource });
    setMessage('');
  };

  const onComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
      event.preventDefault();
      submit();
    }
  };

  const paginateWithAi = () => {
    if (!ready || chat.phase || !canPaginate || (!revision && !source.trim())) return;
    runChat(buildPaginationIntent(t, revision ? revision.source : source, paginationInstructions, revision?.action));
  };

  const illustrate = (pages: StudioContextPages) => {
    const requests: IllustrationRequest[] = pages.map(page => ({ type: 'illustrate', pageId: page.id, instructions: '' }));
    enqueue(requests, models.selection);
    openDrawer('queue');
  };

  const toggleDrawer = (section: Drawer) => {
    openDrawer(activeDrawer === section ? 'history' : section);
  };

  const paneHeading = activeDrawer === 'source' ? t(revision ? 'studio.revisePagination' : 'studio.manuscript')
    : activeDrawer === 'proposal' ? t('studio.previewPages') : null;

  return (
    <section ref={root} aria-label={t('studio.name')} data-storybook-studio className="studio-dock"
      onPasteCapture={handlePaste}
      onDragOver={event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }}
      onDrop={event => {
        const files = [...event.dataTransfer.files];
        if (files.length === 0) return;
        event.preventDefault();
        event.stopPropagation();
        openDrawer(files.some(file => /\.(txt|md|docx)$/i.test(file.name)) ? 'source' : 'style');
        void importFiles(files);
      }}>
      <nav className="studio-rail" aria-label={t('studio.name')}>
        <button type="button" className="studio-rail-button" title={t('studio.storyboard')} aria-label={t('studio.storyboard')}
          aria-expanded={activeDrawer === 'story'} aria-controls={`${studioId}-pane`} onClick={() => toggleDrawer('story')}>
          <BookOpen size={14} /><span>{t('studio.storyboard')}</span>
        </button>
        <button type="button" className="studio-rail-button" title={t('studio.style')} aria-label={t('studio.style')}
          aria-expanded={activeDrawer === 'style'} aria-controls={`${studioId}-pane`} onClick={() => toggleDrawer('style')}>
          <Palette size={14} /><span>{t('studio.styleTab')}</span>
        </button>
        <button type="button" className="studio-rail-button" title={t('studio.characters')} aria-label={t('studio.characters')}
          aria-expanded={activeDrawer === 'characters'} aria-controls={`${studioId}-pane`} onClick={() => toggleDrawer('characters')}>
          <UsersRound size={14} /><span>{t('studio.characters')}</span>
        </button>
        <button type="button" className="studio-rail-button studio-rail-queue"
          title={queueNeedsReview ? t('studio.queueNeedsReview') : t('studio.queue')}
          aria-label={queueNeedsReview ? t('studio.queueNeedsReview') : t('studio.queue')}
          aria-expanded={activeDrawer === 'queue'} aria-controls={`${studioId}-pane`} onClick={() => toggleDrawer('queue')}>
          {queueActive ? <span className="studio-spinner" aria-hidden="true" /> : <Images size={14} />}
          <span>{t('studio.queueTab')}</span>
          {queueNeedsReview && <span className="studio-queue-review-label">{t('studio.needsReview')}</span>}
          {!queueNeedsReview && queueCount > 0 && <small>{queueCount}</small>}
        </button>
        {chat.proposal && activeDrawer !== 'proposal' && (
          <button type="button" className="studio-rail-button" title={t('studio.previewPages')} aria-label={t('studio.previewPages')}
            onClick={() => openDrawer('proposal')}><FileText size={14} /><span>{t('studio.previewPages')}</span></button>
        )}
        {activeDrawer !== 'history' && !paneHeading && <button type="button" className="studio-icon-button studio-return-to-chat"
          aria-label={t('studio.backToConversation')} title={t('studio.backToConversation')} onClick={() => openDrawer('history')}><ChevronLeft size={15} /></button>}
      </nav>

      <div className="studio-pane" id={`${studioId}-pane`}>
        {paneHeading && <header className="studio-pane-heading">
          <button type="button" className="studio-icon-button" title={t('studio.backToConversation')}
            aria-label={t('studio.backToConversation')} onClick={() => openDrawer('history')}><ChevronLeft size={16} /></button>
          <h3>{paneHeading}</h3>
        </header>}
        <div className={`studio-drawer-body${activeDrawer === 'proposal' ? ' studio-drawer-body--proposal' : ''}`} ref={drawerBody}
          onScroll={({ currentTarget }) => {
            if (activeDrawer !== 'history' || !panelActive) return;
            const { scrollTop, scrollHeight, clientHeight } = currentTarget;
            historyScroll.current.top = scrollTop;
            historyScroll.current.follow = scrollHeight - clientHeight - scrollTop < 32;
          }}>
          {activeDrawer === 'source' && (
            <>
              <StudioManuscriptPanel source={revision ? revision.source ?? '' : source} filename={revision ? undefined : materials.draft?.filename}
                loading={materials.loading} revising={Boolean(revision)} instructions={paginationInstructions} setInstructions={setPaginationInstructions}
                attached={Boolean(attachedSource)} attachSource={() => materials.attachSource(source)}
                canSend={ready && !chat.phase} canPaginate={canPaginate} setSource={materials.setSource} chooseSource={chooseSource}
                paginate={paginateWithAi} makePages={() => prepareManualPages(source)} />
              {canPaginate && !revision && <div className="studio-actions"><button type="button" className="studio-button"
                onClick={() => prepareManualPages(getProjectLanguage(project, language).script)}>{t('studio.useScript')}</button></div>}
            </>
          )}
          <div hidden={activeDrawer !== 'style'}>
            <StudioStylePanel style={context.style} references={references} materials={materials} preview={referencePreview} setPreview={setReferencePreview}
              save={(style, base) => getProps().context().style === base && applyLocal({ type: 'style', style })} />
          </div>
          <div hidden={activeDrawer !== 'characters'}>
            {lastTurn?.characterExtraction && <div className="mb-3">
              <StudioCharacterExtractionStatus summary={lastTurn.characterExtraction} />
            </div>}
            <StudioCharactersPanel characters={characters} active={panelActive && activeDrawer === 'characters'} materials={materials}
              canExtract={ready && Boolean(currentPage?.hasImage && !currentPage.printOnly)}
              save={next => applyLocal({ type: 'materials', characters: next }, project.last_modified)} />
          </div>
          <div hidden={activeDrawer !== 'story'}>
            <StudioStoryboardPanel context={context} page={currentPage} selectPage={props.selectPage}
              save={(pageId, field, value, base) => getProps().context().pages.find(page => page.id === pageId)?.[field] === base
                && applyLocal({ type: 'edit', pageId, [field]: value })} />
          </div>
          {activeDrawer === 'history' && <StudioHistory turns={chat.turns} phase={chat.phase} canRetry={ready && !chat.phase}
            retry={turn => runChat(turn.intent, turn)} openQueue={() => openDrawer('queue')} openCharacters={() => openDrawer('characters')} />}
          {activeDrawer === 'proposal' && chat.proposal && <StudioPaginationPanel proposal={chat.proposal} error={chat.proposalError} change={chat.changeProposal}
            confirm={() => { void chat.confirmProposal().then(applied => {
              if (applied) {
                if (chat.proposal?.source) materials.detachSource(chat.proposal.source);
                setDrawer('story');
              }
            }); }}
            revise={ready && !chat.phase && canPaginate ? () => {
              openDrawer('source', 'pagination');
              setRevisingPagination(true);
            } : undefined}
            dismiss={() => { chat.dismissProposal(); openDrawer('source'); }} />}
          <div hidden={activeDrawer !== 'queue'}>
            {ready && context.pages.length > 0 && (
              <div className="studio-page-actions">
                {currentPage && !currentPage.printOnly && <button type="button" className="studio-button" onClick={() => illustrate([currentPage])}>
                  <ImageIcon size={14} />{t(currentPage.hasImage ? 'studio.redrawPage' : 'studio.illustratePage')}
                </button>}
                {missingPages.length > 1 && <button type="button" className="studio-button" onClick={() => illustrate(missingPages)}><Images size={14} />{t('studio.illustrateBatch')}</button>}
              </div>
            )}
            <IllustrationPanel queue={queue} connected={connected} language={context.language} select={pageId => {
              const page = getProps().context().pages.find(page => page.id === pageId);
              if (page) props.selectPage(page.index);
            }} />
          </div>
        </div>
      </div>

      <div className="studio-composer-area">
        {(error || materials.error) && <div className="studio-notice" role="alert">
          <span>{error || materials.error}</span>
          <button type="button" className="studio-icon-button" aria-label={t('studio.dismiss')} onClick={() => { setError(''); materials.dismissError(); }}><X size={14} /></button>
        </div>}
        {materials.loading && <p className="studio-live-status" role="status">{t('studio.importing')}</p>}
        {props.enabled ? (
          <>
            {Boolean(models.error) && <div className="studio-notice" role="alert"><span>{t('studio.modelFailed', { error: localizeAppError(models.error) })}</span>
              <button type="button" className="studio-button" onClick={models.retry}>{t('studio.retry')}</button></div>}
            {!models.loading && !models.error && !models.catalog.length && <div className="studio-passive"><p>{t('studio.unavailable')}</p>
              <button data-studio-connect type="button" className="studio-button" onClick={props.onSettings}><Settings2 size={15} />{t('studio.settings')}</button></div>}
            <form className="studio-composer" onSubmit={submit}>
              <StudioComposerMaterials source={attachedSource ? { filename: materials.draft?.filename, length: attachedSource.length } : undefined}
                references={references} materials={materials} viewManuscript={() => openDrawer('source', 'manuscript')}
                detachManuscript={() => materials.detachSource()} viewReference={filename => { openDrawer('style'); setReferencePreview(filename); }} />
              <div className="studio-composer-main">
                <textarea ref={textarea} rows={1} value={message} onChange={event => setMessage(event.target.value)} onKeyDown={onComposerKeyDown}
                  aria-label={t(activeDrawer === 'proposal' ? 'studio.reviseProposal' : currentPage ? 'studio.prompt' : 'studio.emptyPrompt')}
                  aria-keyshortcuts="Meta+K Control+K" maxLength={COMPOSER_LIMIT}
                  placeholder={t(activeDrawer === 'proposal' ? 'studio.reviseProposal' : currentPage ? 'studio.prompt' : 'studio.emptyPrompt')} />
              </div>
              {chat.phase && <div className="studio-composer-status">
                <span className="studio-live-status" role="status"><span className="studio-spinner" aria-hidden="true" />
                  {t(studioChatProgressKey(chat.phase, currentTurn?.previewSkipped))}</span>
                {currentTurn && <StudioElapsedTime key={currentTurn.id} startedAt={currentTurn.startedAt} />}
              </div>}
              <div className="studio-composer-footer">
                <div className="studio-composer-context">
                  <div className="studio-attachments" data-studio-attachments onKeyDown={event => {
                    if (event.key !== 'Escape' || !attachmentMenu) return;
                    event.preventDefault();
                    event.stopPropagation();
                    setAttachmentMenu(false);
                    attachButton.current?.focus();
                  }}>
                    <button ref={attachButton} type="button" className="studio-icon-button studio-attach-button" onClick={() => setAttachmentMenu(current => !current)}
                      aria-expanded={attachmentMenu} aria-controls={attachmentMenu ? `${studioId}-attachments` : undefined}
                      aria-label={t('studio.add')} title={t('studio.add')}><Plus size={20} /></button>
                    {attachmentMenu && <div className="studio-attachment-menu" id={`${studioId}-attachments`}>
                      <button type="button" className="studio-rail-button" onClick={() => openDrawer('source', 'manuscript')}><Clipboard size={15} />{t('studio.pasteManuscript')}</button>
                      <button type="button" className="studio-rail-button" onClick={chooseSource}><FileText size={15} />{t('studio.openManuscript')}</button>
                      <button type="button" className="studio-rail-button" onClick={chooseReferences}><ImagePlus size={15} />{t('studio.openReferences')}</button>
                      <button type="button" className="studio-rail-button" onClick={() => { openDrawer('style'); void materials.pasteReference(); }}><ImageIcon size={15} />{t('studio.pasteReference')}</button>
                    </div>}
                  </div>
                  <span className="studio-context" title={`${describeStudioPage(t, currentPage)} · ${context.language}`}>
                    <span className="sr-only">{describeStudioPage(t, currentPage)} · {context.language}</span>
                    <span aria-hidden="true">{describeStudioPage(t, currentPage)}<span className="studio-context-language"> · {context.language}</span></span>
                  </span>
                </div>
                <StudioModelPicker models={models} panelActive={panelActive} onOpen={() => setAttachmentMenu(false)} />
                {chat.phase ? <button type="button" className="studio-send" onClick={chat.stop} aria-label={t('studio.stop')} title={t('studio.stop')}><Square size={12} fill="currentColor" /></button>
                  : <button type="submit" className="studio-send" disabled={!ready || !message.trim()} aria-label={t('studio.send')} title={t('studio.send')}><ArrowUp size={19} /></button>}
              </div>
            </form>
          </>
        ) : (
          <div className="studio-actions">
            <button data-studio-connect type="button" className="studio-button" onClick={props.onSettings}><Settings2 size={15} />{t('studio.enable')}</button>
            <button type="button" className="studio-button" onClick={() => openDrawer('source', 'manuscript')}><Clipboard size={15} />{t('studio.pasteManuscript')}</button>
          </div>
        )}
      </div>
    </section>
  );
}

type StudioContextPages = ReturnType<StudioDockProps['context']>['pages'];
