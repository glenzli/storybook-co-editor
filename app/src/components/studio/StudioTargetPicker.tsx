import { BookOpen, FileText, LayoutGrid, Palette, UserRound } from 'lucide-react';
import { useLayoutEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { studioTargetKey, type StudioTargetOption } from './studioTargetOptions';

const targetIcons = { page: BookOpen, region: LayoutGrid, script: FileText, character: UserRound, style: Palette };

export function StudioTargetPicker({ id, options, highlighted, highlight, select }: {
  id: string;
  options: StudioTargetOption[];
  highlighted: number;
  highlight: (index: number) => void;
  select: (option: StudioTargetOption) => void;
}) {
  const { t } = useTranslation();
  const list = useRef<HTMLUListElement>(null);

  useLayoutEffect(() => {
    const container = list.current;
    const item = container?.children[highlighted];
    if (container && item instanceof HTMLElement) {
      const start = item.offsetTop;
      const end = start + item.offsetHeight;
      if (start < container.scrollTop) container.scrollTop = start;
      else if (end > container.scrollTop + container.clientHeight) container.scrollTop = end - container.clientHeight;
    }
  }, [highlighted, options]);

  return <div className="studio-target-picker" data-studio-target-picker>
    <ul ref={list} id={id} role="listbox" aria-label={t('studio.chooseTarget')}>
      {options.map((option, index) => {
        const Icon = targetIcons[option.target.kind];
        return <li key={studioTargetKey(option.target)} id={`${id}-${index}`} role="option" aria-selected={index === highlighted}
          data-studio-target-option={studioTargetKey(option.target)}
          onMouseDown={event => event.preventDefault()} onPointerMove={() => highlight(index)} onClick={() => select(option)}>
          <Icon size={15} aria-hidden="true" />
          <span className="studio-target-option-label">{option.label}</span>
          <span className="studio-target-option-kind">{option.kind}</span>
        </li>;
      })}
    </ul>
    {!options.length && <p className="studio-target-empty" role="status">{t('studio.noMatchingTargets')}</p>}
  </div>;
}
