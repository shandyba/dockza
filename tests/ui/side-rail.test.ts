import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type blessed from 'neo-blessed';
import { SideRail } from '@ui/side-rail';
import { StacksTab } from '@ui/stacks/stacks-tab';
import { groupIntoStacks, type Stack } from '@utils/stacks';
import { makeContainer } from '../fixtures';
import { KEY, makeScreen, press } from './headless';

const stacks = (n: number): Stack[] =>
  Array.from({ length: n }, (_, i) => ({
    id: `stack-${i + 1}`,
    isCompose: true,
    services: [],
    counts: { running: 0, errored: 0, stopped: 0 },
    isLive: false,
  }));

describe('SideRail', () => {
  let screen: blessed.Widgets.Screen;

  const railWith = (n: number, rows?: number): SideRail => {
    screen = makeScreen(120, rows);
    const rail = new SideRail(screen);
    rail.setStacks(stacks(n));
    return rail;
  };
  const rows = (rail: SideRail): string[] =>
    String(rail.box.getText())
      .split('\n')
      .map((r) => r.trim());
  const rowOf = (rail: SideRail, text: string): number => rows(rail).findIndex((r) => r.includes(text));
  const click = (rail: SideRail, row: number): void => {
    rail.box.emit('click', { y: Number(rail.box.atop) + row });
  };

  afterEach(() => {
    screen.destroy();
  });

  it('keeps Cleanup out of the views, in its own section under the stacks', () => {
    const rail = railWith(2);
    // Without the icons and the padding: what's left is each row's name and figure.
    const named = rows(rail).map((r) => r.replace(/^\W+/, '').replace(/\s+/g, ' '));
    expect(named).toEqual([
      'VIEW',
      'Stacks 0',
      'Containers 0',
      'Images 0',
      'Volumes 0',
      'Networks 0',
      '',
      'STACKS',
      'stack-1 0',
      'stack-2 0',
      '',
      'MISC',
      'Cleanup —',
    ]);
  });

  it('jumps to Cleanup with 0, and to the other views with 1 to 5', () => {
    const rail = railWith(0);
    expect(rail.getViews().map((v) => [v.key, v.id])).toEqual([
      ['1', 'stacks'],
      ['2', 'containers'],
      ['3', 'images'],
      ['4', 'volumes'],
      ['5', 'networks'],
      ['0', 'cleanup'],
    ]);
  });

  it('opens what is clicked, wherever the stack list left it', () => {
    const rail = railWith(3);
    const onView = vi.fn();
    const onStack = vi.fn();
    rail.on('view-change', onView);
    rail.on('stack-jump', onStack);

    click(rail, rowOf(rail, 'Cleanup'));
    expect(onView).toHaveBeenLastCalledWith('cleanup');

    click(rail, rowOf(rail, 'Networks'));
    expect(onView).toHaveBeenLastCalledWith('networks');

    click(rail, rowOf(rail, 'stack-3'));
    expect(onStack).toHaveBeenLastCalledWith('stack-3');

    onView.mockClear();
    click(rail, rowOf(rail, 'MISC'));
    expect(onView).not.toHaveBeenCalled();
  });

  it('lists ten stacks and a tail when there is room for them', () => {
    const text = rows(railWith(12, 40));
    expect(text.filter((r) => r.includes('stack-'))).toHaveLength(10);
    expect(text).toContain('+2 more…');
  });

  it('shows every stack when all of them fit, with no tail', () => {
    const text = rows(railWith(10, 40));
    expect(text.filter((r) => r.includes('stack-'))).toHaveLength(10);
    expect(text.join()).not.toContain('more…');
  });

  it('shortens the stack list on a short rail, so Cleanup stays on screen', () => {
    const rail = railWith(20, 20);
    const text = rows(rail);
    expect(text).toHaveLength(Number(rail.box.height));
    expect(text.at(-1)).toContain('Cleanup');
    expect(text).toContain('+14 more…');
  });

  it('recounts the room it has when asked to render again after a resize', () => {
    const rail = railWith(20, 20);
    (rail.box as any).height = 30;
    rail.render();
    expect(rows(rail).filter((r) => r.includes('stack-'))).toHaveLength(10);
    expect(rows(rail)).toContain('+10 more…');
  });

  describe('Tab', () => {
    /** One press of Tab (or with -1, Shift+Tab): the rail's half of what App does with a stop. */
    const tab = (rail: SideRail, dir: 1 | -1 = 1): string => {
      const stop = rail.nextStop(dir);
      if (stop.kind === 'view') {
        rail.setActiveView(stop.view);
        rail.setActiveStack(null);
        return stop.view;
      }
      rail.setActiveView('stacks');
      rail.setActiveStack(stop.stackId);
      return stop.stackId;
    };
    const presses = (rail: SideRail, n: number, dir: 1 | -1 = 1): string[] =>
      Array.from({ length: n }, () => tab(rail, dir));
    /** The rows with the marker: there's always exactly one. */
    const marked = (rail: SideRail): string[] =>
      rows(rail)
        .filter((r) => r.startsWith('▌'))
        .map((r) => r.replace(/^\W+/, '').split(/\s+/)[0]);

    it('walks down the rail, stopping on each stack, and wraps round to the top', () => {
      expect(presses(railWith(2), 8)).toEqual([
        'containers',
        'images',
        'volumes',
        'networks',
        'stack-1',
        'stack-2',
        'cleanup',
        'stacks',
      ]);
    });

    it('walks back up with Shift+Tab', () => {
      expect(presses(railWith(2), 8, -1)).toEqual([
        'cleanup',
        'stack-2',
        'stack-1',
        'networks',
        'volumes',
        'images',
        'containers',
        'stacks',
      ]);
    });

    it('goes from Networks straight to Cleanup with no stacks to stop on', () => {
      const rail = railWith(0);
      rail.setActiveView('networks');
      expect(tab(rail)).toBe('cleanup');
    });

    it('stops only on the stacks that have a row, not on the tail', () => {
      const rail = railWith(12, 40);
      rail.setActiveView('networks');
      const walked = presses(rail, 11);
      expect(walked.slice(0, 10)).toEqual(stacks(10).map((s) => s.id));
      expect(walked[10]).toBe('cleanup');
    });

    it('moves the marker off the Stacks view and onto the stack it stops on', () => {
      const rail = railWith(2);
      expect(marked(rail)).toEqual(['Stacks']);
      rail.setActiveView('networks');
      tab(rail);
      expect(marked(rail)).toEqual(['stack-1']);
      tab(rail);
      expect(marked(rail)).toEqual(['stack-2']);
    });

    it('keeps the stop through a panel opening and closing over the Stacks view', () => {
      const rail = railWith(3);
      rail.setActiveStack('stack-2');
      rail.setActiveView('stacks');
      expect(marked(rail)).toEqual(['stack-2']);
      expect(tab(rail)).toBe('stack-3');
    });

    it('gives the stop up on leaving the Stacks view, and does not bring it back', () => {
      const rail = railWith(2);
      rail.setActiveStack('stack-1');
      rail.setActiveView('images');
      expect(marked(rail)).toEqual(['Images']);
      rail.setActiveView('stacks');
      expect(marked(rail)).toEqual(['Stacks']);
      expect(tab(rail)).toBe('containers');
    });

    it('moves the stop with the cursor in the tree, but makes none of its own', () => {
      const rail = railWith(3);
      rail.followStack('stack-2');
      expect(marked(rail)).toEqual(['Stacks']);

      rail.setActiveStack('stack-1');
      rail.followStack('stack-2');
      expect(marked(rail)).toEqual(['stack-2']);
      expect(tab(rail)).toBe('stack-3');
    });

    it('falls back to the Stacks view when its stack leaves the rail', () => {
      const rail = railWith(2);
      rail.setActiveStack('stack-2');
      rail.setStacks(stacks(1));
      expect(marked(rail)).toEqual(['Stacks']);
      expect(tab(rail)).toBe('containers');
    });
  });
});

describe('a stack stop in the Stacks view', () => {
  let screen: blessed.Widgets.Screen;
  let tab: StacksTab;

  const stopped = (project: string, service: string) =>
    makeContainer({
      id: `${project}-${service}`,
      name: `${project}-${service}-1`,
      status: 'exited',
      labels: { 'com.docker.compose.project': project },
      compose: { project, service, configFiles: [], dependsOn: [], oneoff: false },
    });
  const containers = [stopped('shop', 'web'), stopped('blog', 'app')];
  const treeRows = (): string[] =>
    (tab as any).tree.list.items.map(
      (i: any) =>
        String(i.getText())
          .replace(/^[▾▸├└─▣●○◐\s]+/, '')
          .split(/\s+/)[0],
    );

  beforeEach(() => {
    screen = makeScreen();
    tab = new StacksTab(screen, { top: 0, left: 0, width: '100%', height: '100%' }, async (a) => a(), {
      open: () => {},
      follow: () => {},
    });
    tab.show();
    tab.setData(containers, groupIntoStacks(containers));
  });

  afterEach(() => {
    screen.destroy();
  });

  it('puts the cursor on the stack and leaves it closed, where a click opens it', () => {
    tab.jumpToStack('blog', false);
    expect(tab.location().selection).toBe('s:blog');
    expect(treeRows()).toEqual(['shop', 'blog']);

    tab.jumpToStack('blog');
    expect(tab.location().selection).toBe('s:blog');
    expect(treeRows()).toEqual(['shop', 'blog', 'blog-app-1']);
  });

  it('knows which stack the cursor is in, from its header or one of its services', () => {
    tab.jumpToStack('shop');
    expect(tab.selectedStackId()).toBe('shop');
    press(screen, KEY.down);
    expect(tab.location().selection).toBe('c:shop-web');
    expect(tab.selectedStackId()).toBe('shop');
    press(screen, KEY.down);
    expect(tab.selectedStackId()).toBe('blog');
  });
});
