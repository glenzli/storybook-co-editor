import { closestCenter, DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { GripVertical, Plus, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getPageInsertionRange } from '../../editor/pageCollection';
import type { ScriptPageOperation } from '../../editor/scriptStructure';
import type { ProjectState } from '../../project/model';
import { getStoryboard } from '../../project/storyboard';
import { parseStoryScript } from '../../story/script';

interface ScriptPageListProps {
  project: ProjectState;
  script: string;
  selectedPageId: string | null;
  fieldValues?: Record<string, string>;
  structureDisabled: boolean;
  textDisabled: boolean;
  onSelect: (pageId: string) => void;
  onText: (pageId: string, index: number, slot: number, text: string) => void;
  onClear: (pageId: string, index: number) => void;
  onStructure: (operation: ScriptPageOperation) => void;
}

function ScriptPageRow({ id, label, active, movable, children }: {
  id: string; label: string; active: boolean; movable: boolean; children: ReactNode;
}) {
  const { t } = useTranslation();
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id, disabled: !movable });
  return <li ref={setNodeRef} data-script-page-id={id} data-script-page-selected={active || undefined}
    style={{ transform: CSS.Transform.toString(transform), transition, zIndex: isDragging ? 1 : undefined }}
    className={`relative min-w-0 rounded-md border bg-background ${active ? 'border-primary/50' : 'border-border'}`}>
    <div className="flex min-w-0 items-start">
      {movable && <button type="button" ref={setActivatorNodeRef} {...attributes} {...listeners}
        data-script-page-grip aria-label={t('rightSidebar.scriptMovePage', { page: label })} title={t('rightSidebar.scriptMovePage', { page: label })}
        className="ms-1 mt-1 flex h-8 w-7 shrink-0 touch-none cursor-grab items-center justify-center rounded text-muted-foreground hover:bg-muted active:cursor-grabbing">
        <GripVertical size={15} aria-hidden="true" />
      </button>}
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  </li>;
}

function CaptionField({ label, text, disabled, onChange }: { label: string; text: string; disabled: boolean; onChange: (text: string) => void }) {
  return <label className="grid gap-1 text-xs text-muted-foreground">
    {label}
    <span className="studio-field-autosize text-sm leading-relaxed">
      <span className="studio-field-measure" aria-hidden="true">{text}{' '}</span>
      <textarea rows={1} data-script-caption aria-label={label} value={text} disabled={disabled}
        onChange={event => onChange(event.target.value)}
        className="min-h-9 w-full rounded-md border border-border bg-background px-2 py-1.5 text-foreground outline-none focus:ring-1 focus:ring-primary disabled:opacity-60" />
    </span>
  </label>;
}

export function ScriptPageList({ project, script, selectedPageId, fieldValues, structureDisabled, textDisabled, onSelect, onText, onClear, onStructure }: ScriptPageListProps) {
  const { t } = useTranslation();
  const ids = useMemo(() => getStoryboard(project).page_ids, [project]);
  const parsed = useMemo(() => parseStoryScript(script), [script]);
  const { first, last } = getPageInsertionRange(project);
  const bodyIds = ids.slice(first, last);
  const list = useRef<HTMLUListElement>(null);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
  useEffect(() => {
    list.current?.querySelector('[data-script-page-selected]')?.scrollIntoView?.({ block: 'nearest' });
  }, [selectedPageId]);

  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (structureDisabled || !over || active.id === over.id) return;
    const from = bodyIds.indexOf(String(active.id));
    const to = bodyIds.indexOf(String(over.id));
    if (from < 0 || to < 0) return;
    onStructure({ action: 'move', pageId: bodyIds[from], at: { pageId: bodyIds[to], side: from < to ? 'after' : 'before' } });
  };
  const insert = (pageId?: string, side: 'before' | 'after' = 'after') => onStructure({
    action: 'insert', ...(pageId && { at: { pageId, side } }),
  });
  return <div className="min-h-0 flex-1 overflow-auto pr-1">
    <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
      <SortableContext items={bodyIds} strategy={verticalListSortingStrategy}>
        <ul ref={list} data-script-page-list className="m-0 grid list-none gap-1.5 p-0.5">
          {ids.map((id, index) => {
            const active = selectedPageId === id;
            const body = index >= first && index < last;
            const label = index === 0 ? t('studio.cover') : index >= last ? t('studio.backCover')
              : index < first ? t('studio.titlePage') : t('studio.page', { number: index - first + 1 });
            const captions = parsed.pageRegions.get(index);
            const slots = [...new Set([...(captions?.keys() ?? []), ...(project.page_compositions?.[id]?.text_regions ?? [])
              .map(region => region.slot).filter(slot => slot > 0)])].sort((a, b) => a - b);
            if (!slots.length) slots.push(1);
            const caption = (slot: number) => fieldValues?.[`${id}/${slot}`] ?? (slot === 0 ? parsed.author : captions?.get(slot) ?? '');
            const excerpt = slots.map(slot => caption(slot).trim()).find(Boolean);
            return <ScriptPageRow key={id} id={id} label={label} active={active} movable={body && bodyIds.length > 1 && !structureDisabled}>
              <div className="flex min-w-0 items-center gap-1">
                <button type="button" data-script-select-page aria-current={active ? 'page' : undefined} onClick={() => onSelect(id)}
                  className="flex min-h-10 min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left hover:bg-muted/60">
                  <span className="shrink-0 text-xs font-semibold">{label}</span>
                  {!active && <span className="min-w-0 truncate text-xs text-muted-foreground">{excerpt || t('rightSidebar.scriptEmptyCaption')}</span>}
                </button>
                {index + 1 >= first && index < last && <button type="button" data-script-insert-after disabled={structureDisabled}
                  className="me-1 grid size-7 shrink-0 place-items-center rounded text-muted-foreground hover:bg-muted disabled:opacity-30"
                  aria-label={t('rightSidebar.scriptInsertAfter', { page: label })} title={t('rightSidebar.scriptInsertAfter', { page: label })}
                  onClick={() => insert(id)}><Plus size={15} aria-hidden="true" /></button>}
                {active && body && <button type="button" data-script-delete-page disabled={structureDisabled}
                  className="me-1 grid size-7 shrink-0 place-items-center rounded text-muted-foreground hover:bg-muted hover:text-destructive disabled:opacity-30"
                  aria-label={t('rightSidebar.scriptDeletePage', { page: label })} title={t('rightSidebar.scriptDeletePage', { page: label })}
                  onClick={() => onStructure({ action: 'delete', pageId: id })}><Trash2 size={14} aria-hidden="true" /></button>}
              </div>
              {active && <div className="grid gap-2 px-2 pb-2.5">
                {slots.map((slot, slotIndex) => <CaptionField key={slot} text={caption(slot)} disabled={textDisabled}
                  label={slots.length > 1 ? t('rightSidebar.scriptCaptionNumber', { number: slotIndex + 1 }) : t('rightSidebar.scriptCaption')}
                  onChange={text => onText(id, index, slot, text)} />)}
                {index === 0 && <CaptionField text={caption(0)} disabled={textDisabled} label={t('rightSidebar.scriptByline')}
                  onChange={text => onText(id, index, 0, text)} />}
                {excerpt && <button type="button" disabled={textDisabled} onClick={() => onClear(id, index)}
                  className="justify-self-start rounded px-1 text-xs text-muted-foreground hover:text-foreground disabled:opacity-50">
                  {t('rightSidebar.scriptClearCaption')}
                </button>}
              </div>}
            </ScriptPageRow>;
          })}
          {!ids.length && <li><button type="button" disabled={structureDisabled} onClick={() => insert()}
            className="inline-flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1.5 text-sm hover:bg-muted disabled:opacity-50">
            <Plus size={15} aria-hidden="true" />{t('studio.insertPage')}
          </button></li>}
        </ul>
      </SortableContext>
    </DndContext>
  </div>;
}
