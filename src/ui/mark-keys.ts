import blessed from 'neo-blessed';
import { t } from '@theme';

/** Columns before a row's first cell: its mark, then a space. */
export const MARK_GUTTER = 2;

const MARKED = `${t.yellow('✓')} `;
const UNMARKED = ' '.repeat(MARK_GUTTER);

/** A row's gutter. */
export const markCell = (marked: boolean): string => (marked ? MARKED : UNMARKED);

interface MarkHandlers {
  /** The row under the cursor. */
  toggle: () => void;
  /** Every row shown. */
  toggleAll: () => void;
  /** Whether Esc is the filter's to clear first. */
  filterActive: () => boolean;
  clear: () => void;
}

/**
 * Space, `a` and Esc on a list. On the list, like the filter's own keys: it has the focus only with
 * no panel or dialog up, so those mute them. Bind before creating the list's `FilterBar`: this Esc
 * has to see a filter the bar's Esc is about to clear, so one Esc clears the filter, the next the marks.
 */
export function bindMarkKeys(list: blessed.Widgets.ListElement, handlers: MarkHandlers): void {
  list.key(['space'], handlers.toggle);
  list.key(['a'], handlers.toggleAll);
  list.key(['escape'], () => {
    if (!handlers.filterActive()) handlers.clear();
  });
}

/** `N marked`, drawn into the list frame's top border. Create it after the list. */
export function createMarksBox(parent: blessed.Widgets.Node): blessed.Widgets.BoxElement {
  return blessed.box({
    parent,
    top: 1,
    right: 1,
    width: 1,
    height: 1,
    tags: true,
    hidden: true,
  });
}

export function drawMarksBox(box: blessed.Widgets.BoxElement, size: number): void {
  if (size === 0) {
    box.hide();
    return;
  }
  const text = ` ${size} marked `;
  box.setContent(t.yellow(text));
  box.width = text.length;
  box.show();
}
