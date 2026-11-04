import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type blessed from 'neo-blessed';
import * as containersApi from '@docker/containers';
import * as stacksApi from '@docker/stacks';
import type { ContainerInfo } from '@models/docker';
import type { PanelLoc } from '@models/nav';
import { ContainersTab } from '@ui/containers/containers-tab';
import type { Hint } from '@ui/footer';
import { ResourceListTab, type ResourceListConfig } from '@ui/resource-list-tab';
import { StacksTab } from '@ui/stacks/stacks-tab';
import type { TabNav } from '@ui/view-tab';
import { groupIntoStacks, NO_STACK } from '@utils/stacks';
import { makeContainer } from '../fixtures';
import { KEY, makeScreen, press } from './headless';

// Nothing reaches a daemon: every docker call is a recorded no-op.
vi.mock('@docker/containers');
vi.mock('@docker/stacks');

/**
 * Widget tests, against the bar in CONTRIBUTING.md: marks live in blessed's key routing — Space and
 * `a` on the list, one Esc shared with the filter, `d` and `D` on the screen under a dialog that owns
 * the keyboard, and a stack header against its services under the filter — which no pure unit has.
 */

const DIMS = { top: 0, left: 0, width: '100%', height: '100%' };

interface Item {
  id: string;
  name: string;
  inUse?: boolean;
  dangling?: boolean;
}

const ITEMS: Item[] = [
  { id: 'a', name: 'alpha', dangling: true },
  { id: 'b', name: 'beta', inUse: true },
  { id: 'c', name: 'gamma', dangling: true },
  { id: 'd', name: 'delta' },
];

/** Drains the promise chains behind the confirm dialog's fire-and-forget `void` call. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise<void>((r) => setImmediate(r));
}

const rowsOf = (tab: ResourceListTab<Item>): string[] =>
  (tab.list as any).items.map((i: any) => String(i.getText()).trimEnd());

const marksOf = (tab: ResourceListTab<Item>): string => {
  const box = (tab as any).marksBox as blessed.Widgets.BoxElement;
  return box.hidden ? '' : box.getText().trim();
};

const dialogOf = (tab: ResourceListTab<Item>): string => {
  const dialog = (tab as any).confirmDialog;
  return dialog.isVisible() ? String(dialog.box.getText()) : '';
};

const hintsOf = (tab: ResourceListTab<Item>): string =>
  (tab.footerContext() as Hint[]).map((h) => `${h.key} ${h.verb}`).join(' · ');

describe('marking rows on a resource list', () => {
  let screen: blessed.Widgets.Screen;
  let tab: ResourceListTab<Item>;
  let removed: string[];
  let failOn: string[];
  let info: string[];
  let errors: string[];

  function makeTab(): ResourceListTab<Item> {
    const config: ResourceListConfig<Item> = {
      view: 'volumes',
      footer: 'volumes',
      delete: {
        noun: 'item',
        nameOf: (item) => item.name,
        remove: async (item) => {
          if (failOn.includes(item.id)) throw new Error(`no ${item.name}`);
          removed.push(item.id);
        },
        usersOf: (item) =>
          item.inUse ? [{ id: 'c-run', name: 'runner', status: 'running', exitCode: 0 }] : [],
        cleanups: [
          { key: 'd', label: 'Dangling', detail: 'nothing mounts them', matches: (i) => i.dangling === true },
          { key: 'u', label: 'All unused', detail: 'everything unused', matches: () => true },
        ],
      },
      getKey: (item) => item.id,
      emptyMessage: 'No items',
      columns: [{ header: 'NAME', weight: 0, render: (item) => item.name }],
      filterFields: (item) => [item.name],
    };
    // Mirrors App's runner: the listing is fetched again once the mutation is done.
    const t = new ResourceListTab<Item>(
      screen,
      DIMS,
      config,
      async (action) => {
        try {
          await action();
        } finally {
          t.setData(ITEMS.filter((i) => !removed.includes(i.id)));
        }
      },
      { open: () => {}, follow: () => {} },
    );
    t.on('info', (m) => info.push(m));
    t.on('error', (m) => errors.push(m));
    t.show();
    t.setData(ITEMS);
    return t;
  }

  beforeEach(() => {
    screen = makeScreen();
    removed = [];
    failOn = [];
    info = [];
    errors = [];
    tab = makeTab();
  });

  afterEach(() => {
    screen.destroy();
  });

  it('Space marks the row and moves down; again unmarks it', () => {
    press(screen, ' ');
    press(screen, ' ');
    expect(rowsOf(tab)).toEqual(['✓ alpha', '✓ beta', '  gamma', '  delta']);
    expect(marksOf(tab)).toBe('2 marked');

    press(screen, KEY.up);
    press(screen, ' ');
    expect(rowsOf(tab)).toEqual(['✓ alpha', '  beta', '  gamma', '  delta']);
    expect(marksOf(tab)).toBe('1 marked');
  });

  it('a marks every row the filter shows, and again unmarks them; hidden rows keep theirs', () => {
    press(screen, KEY.end);
    press(screen, ' '); // delta
    press(screen, '/');
    press(screen, 'mm'); // gamma
    press(screen, KEY.enter);
    press(screen, 'a');
    expect(rowsOf(tab)).toEqual(['✓ gamma']);
    expect(marksOf(tab)).toBe('2 marked');

    press(screen, 'a');
    expect(marksOf(tab)).toBe('1 marked');
  });

  it('Esc clears the filter first, then the marks', () => {
    press(screen, 'a');
    press(screen, '/');
    press(screen, 'al');
    press(screen, KEY.enter);
    press(screen, KEY.escape);
    expect(rowsOf(tab)).toHaveLength(4);
    expect(marksOf(tab)).toBe('4 marked');

    press(screen, KEY.escape);
    expect(marksOf(tab)).toBe('');
    expect(rowsOf(tab)[0]).toBe('  alpha');
  });

  it('the footer says how many d takes, and offers a and Esc', () => {
    expect(tab.footerContext()).toBe('volumes');
    press(screen, ' ');
    press(screen, ' ');
    expect(hintsOf(tab)).toContain('d delete 2 · D clean up · Space mark · a all · Esc unmark · / filter');
  });

  it('d deletes every marked row, hidden by the filter or not, and skips what a guard keeps', async () => {
    press(screen, 'a');
    press(screen, '/');
    press(screen, 'gamma');
    press(screen, KEY.enter);
    press(screen, 'd');
    expect(dialogOf(tab)).toContain('Remove 3 items?');
    expect(dialogOf(tab)).toContain(
      "alpha, gamma and delta will be permanently deleted. 2 of them are hidden by the filter. 1 more marked can't be deleted and stays marked: in use by running runner.",
    );

    press(screen, 'y');
    await settle();
    expect(removed).toEqual(['a', 'c', 'd']);
    expect(info).toEqual(['Removing 3 items…', 'Removed 3 items']);
    // The one kept is still marked, so it's plain what didn't go.
    expect(marksOf(tab)).toBe('1 marked');
  });

  it('d keeps marked a row that failed to go, and says which', async () => {
    failOn = ['c'];
    press(screen, ' '); // alpha
    press(screen, KEY.down);
    press(screen, ' '); // gamma
    press(screen, 'd');
    press(screen, 'y');
    await settle();
    expect(removed).toEqual(['a']);
    expect(errors).toEqual(["Removed 1 of 2 items; couldn't remove gamma — no gamma"]);
    expect(rowsOf(tab)).toEqual(['  beta', '✓ gamma', '  delta']);
  });

  it('d with only guarded rows marked says why, and asks nothing', () => {
    press(screen, KEY.down);
    press(screen, ' '); // beta
    press(screen, 'd');
    expect(dialogOf(tab)).toBe('');
    expect(errors).toEqual(['Cannot delete beta: in use by running runner']);
  });

  it('n cancels and keeps the marks', () => {
    press(screen, 'a');
    press(screen, 'd');
    press(screen, 'n');
    expect(removed).toEqual([]);
    expect(marksOf(tab)).toBe('4 marked');
  });

  describe('D', () => {
    it('offers each kind with its count, and deletes the one picked', async () => {
      press(screen, 'D');
      expect(dialogOf(tab)).toContain('Clean up items?');
      expect(dialogOf(tab)).toMatch(/\[d\] Dangling\s+2 items {3}nothing mounts them/);
      expect(dialogOf(tab)).toMatch(/\[u\] All unused\s+3 items {3}everything unused/);

      press(screen, 'd');
      await settle();
      expect(removed).toEqual(['a', 'c']);
      expect(info).toEqual(['Removing 2 items…', 'Removed 2 items']);
    });

    it('looks only at the rows the filter shows, and never at what is in use', async () => {
      press(screen, '/');
      press(screen, 'ta'); // beta, delta
      press(screen, KEY.enter);
      press(screen, 'D');
      expect(dialogOf(tab)).toContain('Only among the 2 the filter shows.');
      expect(dialogOf(tab)).toMatch(/\[d\] Dangling\s+none/);

      press(screen, 'd'); // disabled: does nothing
      expect(dialogOf(tab)).toContain('Clean up items?');
      press(screen, 'u');
      await settle();
      expect(removed).toEqual(['d']);
    });
  });
});

/** The same keys, on the tabs that aren't a `ResourceListTab`. */
describe('marking rows on Containers', () => {
  const stoppedC = (id: string, name: string, extra: Partial<ContainerInfo> = {}) =>
    makeContainer({ id, name, status: 'exited', ...extra });
  const alpha = stoppedC('a', 'alpha');
  const beta = makeContainer({ id: 'b', name: 'beta' });
  const gamma = stoppedC('c', 'gamma');
  const all = [alpha, beta, gamma];

  let screen: blessed.Widgets.Screen;
  let tab: ContainersTab;
  let errors: string[];
  let runs: number;
  let opened: Array<PanelLoc | null>;

  const rows = (): string[] =>
    (tab as any).containerList.list.items.map((i: any) => String(i.getText()).slice(0, 12).trimEnd());
  const marked = (): string => {
    const box = (tab as any).marksBox as blessed.Widgets.BoxElement;
    return box.hidden ? '' : box.getText().trim();
  };
  const dialog = (): string => {
    const d = (tab as any).confirmDialog;
    return d.isVisible() ? String(d.box.getText()) : '';
  };

  beforeEach(() => {
    vi.resetAllMocks();
    screen = makeScreen();
    errors = [];
    runs = 0;
    opened = [];
    const nav: TabNav = {
      open: (panel) => {
        opened.push(panel);
        tab.restore({ ...tab.location(), panel: panel ?? undefined });
      },
      follow: () => {},
    };
    tab = new ContainersTab(
      screen,
      DIMS,
      async (action) => {
        runs++;
        await action();
      },
      nav,
    );
    tab.on('error', (m) => errors.push(m));
    tab.show();
    tab.setData(all);
    tab.setWorld({ containers: all, images: [], volumes: [], networks: [] });
  });

  afterEach(() => {
    screen.destroy();
  });

  it('Space marks and moves down; a takes every row; a again unmarks', () => {
    press(screen, ' ');
    expect(marked()).toBe('1 marked');
    expect(rows()[0]).toContain('✓');
    expect(tab.getSelected()?.name).toBe('beta');
    press(screen, 'a');
    expect(marked()).toBe('3 marked');
    press(screen, 'a');
    expect(marked()).toBe('');
  });

  it('Esc clears the filter first, then the marks', () => {
    press(screen, 'a');
    press(screen, '/');
    press(screen, 'al');
    press(screen, KEY.enter);
    press(screen, KEY.escape);
    expect(marked()).toBe('3 marked');
    expect(rows()).toHaveLength(3);
    press(screen, KEY.escape);
    expect(marked()).toBe('');
  });

  it('a mark survives a poll; a row that went takes its mark', () => {
    press(screen, 'a');
    tab.setData([alpha, beta]);
    expect(marked()).toBe('2 marked');
  });

  it('d on a running container opens the dialog; the old silence is gone', async () => {
    press(screen, KEY.down); // beta
    press(screen, 'd');
    expect(dialog()).toContain('Remove container?');
    expect(dialog()).toContain('it stops first');
    press(screen, 'y');
    await vi.waitFor(() => expect(containersApi.removeContainer).toHaveBeenCalledTimes(1));
    expect(containersApi.stopContainer).toHaveBeenCalledWith('b');
    expect(runs).toBe(1);
  });

  it('d takes every marked row, hidden by the filter or not', async () => {
    press(screen, 'a');
    press(screen, '/');
    press(screen, 'gamma');
    press(screen, KEY.enter);
    press(screen, 'd');
    expect(dialog()).toContain('Remove 3 containers?');
    expect(dialog()).toContain('2 of them are hidden by the filter.');
    expect(dialog()).toContain('1 running will be stopped first.');
    press(screen, 'y');
    await vi.waitFor(() => expect(containersApi.removeContainer).toHaveBeenCalledTimes(3));
  });

  it("a panel's d ignores the marks, and D over it does nothing", () => {
    press(screen, 'a');
    press(screen, KEY.enter);
    expect(tab.isOverlayOpen()).toBe(true);
    press(screen, 'D');
    expect(tab.isInert()).toBe(false);
    expect(tab.isOverlayOpen()).toBe(true);
    press(screen, 'd');
    expect(dialog()).toContain('Remove container?');
    expect(opened.at(-1)).toBeNull();
    press(screen, KEY.escape);
    expect(marked()).toBe('3 marked');
  });

  it('the dialog holds the keyboard: its a does not mark', () => {
    press(screen, 'd');
    press(screen, 'a'); // greyed out here: nothing only it uses
    expect(marked()).toBe('');
    expect(dialog()).toContain('Remove container?');
  });

  it('D offers the stopped ones, among those shown', async () => {
    press(screen, '/');
    press(screen, 'alpha');
    press(screen, KEY.enter);
    press(screen, 'D');
    expect(dialog()).toContain('Clean up containers?');
    expect(dialog()).toContain('Only among the 1 the filter shows.');
    press(screen, 'u');
    await vi.waitFor(() => expect(containersApi.removeContainer).toHaveBeenCalledWith('a', { force: false }));
    expect(containersApi.removeContainer).toHaveBeenCalledTimes(1);
  });

  it('the footer says how many d takes', () => {
    press(screen, 'a');
    const hints = (tab.footerContext() as Hint[]).map((h) => `${h.key} ${h.verb}`);
    expect(hints).toEqual(expect.arrayContaining(['d delete 3', 'a all', 'Esc unmark']));
  });
});

describe('marking rows on Stacks', () => {
  const labels = { 'com.docker.compose.project': 'shop' };
  const compose = (service: string) => ({
    project: 'shop',
    service,
    configFiles: [],
    dependsOn: [],
    oneoff: false,
  });
  const db = makeContainer({ id: 'c-db', name: 'shop-db-1', labels, compose: compose('db') });
  const api = makeContainer({ id: 'c-api', name: 'shop-api-1', labels, compose: compose('api') });
  const loner = makeContainer({ id: 'c-x', name: 'loner', status: 'exited' });
  const all = [db, api, loner];

  let screen: blessed.Widgets.Screen;
  let tab: StacksTab;
  let errors: string[];

  const rows = (): string[] => (tab as any).tree.list.items.map((i: any) => String(i.getText()));
  const marked = (): string => {
    const box = (tab as any).marksBox as blessed.Widgets.BoxElement;
    return box.hidden ? '' : box.getText().trim();
  };
  const dialog = (): string => {
    const d = (tab as any).confirmDialog;
    return d.isVisible() ? String(d.box.getText()) : '';
  };
  const rowOf = (name: string): string => rows().find((r) => r.includes(name)) ?? '';

  beforeEach(() => {
    vi.resetAllMocks();
    screen = makeScreen();
    errors = [];
    tab = new StacksTab(screen, DIMS, async (action) => action(), {
      open: (panel) => {
        tab.restore({ ...tab.location(), panel: panel ?? undefined });
      },
      follow: () => {},
    });
    tab.on('error', (m) => errors.push(m));
    tab.show();
    tab.setData(all, groupIntoStacks(all));
    tab.setWorld({ containers: all, images: [], volumes: [], networks: [] });
  });

  afterEach(() => {
    screen.destroy();
  });

  it('a header mark is the whole stack; its services show it faintly', () => {
    expect(tab.location().selection).toBe('s:shop');
    press(screen, ' ');
    expect(marked()).toBe('1 marked');
    expect(rowOf('shop-db-1').startsWith('✓')).toBe(true); // covered
    press(screen, 'd');
    expect(dialog()).toContain('Take stack shop down?');
  });

  it('a service mark is that container alone', async () => {
    press(screen, KEY.down); // first service
    const key = tab.location().selection;
    press(screen, ' ');
    press(screen, 'd');
    expect(dialog()).toContain('Remove container?');
    press(screen, 'y');
    await vi.waitFor(() => expect(containersApi.removeContainer).toHaveBeenCalledTimes(1));
    expect(containersApi.removeContainer).toHaveBeenCalledWith(key?.slice(2), {
      volumes: false,
      force: true,
    });
    expect(stacksApi.downStack).not.toHaveBeenCalled();
  });

  it('a marked stack subsumes its marked service', async () => {
    press(screen, ' '); // the header
    press(screen, ' '); // now on its first service
    expect(marked()).toBe('2 marked');
    press(screen, 'd');
    expect(dialog()).toContain('Take stack shop down?');
    press(screen, 'y');
    await vi.waitFor(() => expect(stacksApi.downStack).toHaveBeenCalledTimes(1));
    expect(containersApi.removeContainer).not.toHaveBeenCalled();
  });

  it('a marks a stack shown whole by its header, and leaves (no stack) collapsed alone', () => {
    press(screen, 'a');
    expect(marked()).toBe('1 marked');
    expect(rows()[0].startsWith('✓')).toBe(true); // shop's header
    expect(rowOf(NO_STACK).startsWith('✓')).toBe(false);
  });

  it('a stack the filter narrowed marks only the services shown, never its header', () => {
    press(screen, '/');
    press(screen, 'db');
    press(screen, KEY.enter);
    press(screen, 'a');
    expect(marked()).toBe('1 marked');
    press(screen, 'd');
    expect(dialog()).toContain('Remove container?');
    expect(dialog()).not.toContain('Take stack');
  });

  it('a stack the filter names is shown whole: a takes it', () => {
    press(screen, '/');
    press(screen, 'shop');
    press(screen, KEY.enter);
    press(screen, 'a');
    press(screen, 'd');
    expect(dialog()).toContain('Take stack shop down?');
  });

  it('Space on (no stack) says why, and marks nothing', () => {
    press(screen, KEY.left);
    press(screen, KEY.down);
    expect(tab.location().selection).toBe(`s:${NO_STACK}`);
    press(screen, ' ');
    expect(marked()).toBe('');
    expect(errors).toEqual([`Cannot mark ${NO_STACK}: not a compose project`]);
  });

  it('d on (no stack) says why; with marks it acts on them', () => {
    press(screen, KEY.left);
    press(screen, KEY.down);
    press(screen, 'd');
    expect(errors).toEqual([`Cannot delete ${NO_STACK}: not a compose project`]);
    expect(dialog()).toBe('');

    press(screen, KEY.up);
    press(screen, ' '); // shop's header; the cursor moves back onto (no stack)
    expect(tab.location().selection).toBe(`s:${NO_STACK}`);
    press(screen, 'd');
    expect(dialog()).toContain('Take stack shop down?');
  });

  it('a poll keeps the marks, and Esc clears them', () => {
    press(screen, 'a');
    tab.setData(all, groupIntoStacks(all));
    expect(marked()).toBe('1 marked');
    press(screen, KEY.escape);
    expect(marked()).toBe('');
  });

  it("a stack detail's d ignores the marks", () => {
    press(screen, 'a');
    press(screen, KEY.down);
    press(screen, KEY.down);
    press(screen, KEY.down); // (no stack)
    press(screen, KEY.enter);
    expect(tab.isOverlayOpen()).toBe(true);
    press(screen, 'd');
    expect(errors).toEqual([`Cannot delete ${NO_STACK}: not a compose project`]);
    expect(tab.isOverlayOpen()).toBe(true);
    expect(marked()).toBe('1 marked');
  });

  it('D offers the stopped stacks shown whole', () => {
    press(screen, 'D');
    expect(dialog()).toContain('Clean up stacks?');
    expect(dialog()).toMatch(/\[u\] Stopped stacks\s+none/);
  });
});
