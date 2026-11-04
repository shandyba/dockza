import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type blessed from 'neo-blessed';
import * as containersApi from '@docker/containers';
import * as diskApi from '@docker/disk';
import * as imagesApi from '@docker/images';
import * as networksApi from '@docker/networks';
import * as volumesApi from '@docker/volumes';
import type { DeleteWorld, DiskUsage } from '@models/docker';
import { CleanupTab } from '@ui/cleanup/cleanup-tab';
import type { Hint } from '@ui/footer';
import type { TabNav } from '@ui/view-tab';
import { classifyCleanup } from '@utils/cleanup';
import { diskModel } from '@utils/disk-usage';
import { makeContainer, makeImage, makeNetwork, makeVolume } from '../fixtures';
import { KEY, makeScreen, press } from './headless';

// Nothing reaches a daemon: every docker call is a recorded no-op.
vi.mock('@docker/containers');
vi.mock('@docker/disk');
vi.mock('@docker/images');
vi.mock('@docker/networks');
vi.mock('@docker/volumes');

/**
 * Widget tests, against the bar in CONTRIBUTING.md: Space on the list and `d` on the screen under a
 * dialog that owns the keyboard, one Esc shared with the filter, and a followed link coming back with
 * the marks intact live in blessed's key routing and the tab's own state, which no pure unit has.
 */

const DIMS = { top: 0, left: 0, width: '100%', height: '100%' };
const ANON = 'a'.repeat(64);
const mib = 1024 * 1024;

const running = makeContainer({ id: 'c-run', name: 'web', imageId: 'sha256:held' });
const oldC = makeContainer({ id: 'c-old', name: 'old', status: 'exited', imageId: 'sha256:used' });
const asUser = (c: typeof running) => ({
  id: c.id,
  name: c.name,
  status: c.status,
  exitCode: c.exitCode,
});

const world: DeleteWorld = {
  containers: [running, oldC],
  images: [
    makeImage('sha256:dang', []),
    makeImage('sha256:tagged', ['app:1']),
    makeImage('sha256:used', ['used:1'], { users: [asUser(oldC)] }),
    makeImage('sha256:held', ['held:1'], { users: [asUser(running)] }),
  ],
  volumes: [makeVolume(ANON, { anonymous: true }), makeVolume('db')],
  networks: [makeNetwork('old-net', { orphaned: true })],
};

const image = (id: string, sizeBytes: number, containers = 0) => ({
  id: `sha256:${id}`,
  parentId: '',
  sizeBytes,
  sharedBytes: 0,
  containers,
});

const usage: DiskUsage = {
  layersBytes: 400 * mib,
  images: [
    image('dang', 20 * mib),
    image('tagged', 200 * mib),
    image('used', 90 * mib, 1),
    image('held', 50 * mib, 1),
  ],
  containers: [],
  volumes: [
    { name: ANON, sizeBytes: 30 * mib, refCount: 0 },
    { name: 'db', sizeBytes: 300 * mib, refCount: 0 },
  ],
  cache: [{ id: 'f', sizeBytes: 10 * mib, shared: false, inUse: false }],
};

const pull = { layers: [], sizes: [], recover: 'pull' as const };
const report = (u: DiskUsage = usage, w: DeleteWorld = world) =>
  classifyCleanup(w, diskModel(u, new Map(u.images.map((i) => [i.id, pull]))));

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise<void>((r) => setImmediate(r));
}

describe('CleanupTab', () => {
  let screen: blessed.Widgets.Screen;
  let tab: CleanupTab;
  let nav: { open: ReturnType<typeof vi.fn>; follow: ReturnType<typeof vi.fn> };
  let info: string[];
  let errors: string[];
  let runs: number;

  const rows = (): string[] => (tab.list as any).items.map((i: any) => String(i.getText()).trimEnd());
  const rowWith = (text: string): number => rows().findIndex((r) => r.includes(text));
  const goTo = (text: string): void => {
    const at = rowWith(text);
    if (at < 0) throw new Error(`no row with ${text} in:\n${rows().join('\n')}`);
    (tab.list as any).select(at);
  };
  const marked = (text: string): boolean => rows()[rowWith(text)].startsWith('✓');
  const dialog = (): string => {
    const d = (tab as any).confirmDialog;
    return d.isVisible() ? String(d.box.getText()) : '';
  };
  const header = (): string => String((tab as any).headerBox.getText());
  const hints = (): string => {
    const context = tab.footerContext();
    return typeof context === 'string' ? context : context.map((h: Hint) => `${h.key} ${h.verb}`).join(' · ');
  };

  beforeEach(() => {
    vi.resetAllMocks();
    screen = makeScreen();
    nav = { open: vi.fn(), follow: vi.fn() };
    runs = 0;
    tab = new CleanupTab(
      screen,
      DIMS,
      async (action) => {
        runs++;
        await action();
      },
      nav as unknown as TabNav,
    );
    info = [];
    errors = [];
    tab.on('info', (m) => info.push(m));
    tab.on('error', (m) => errors.push(m));
    tab.setWorld(world);
    tab.setReport(report(), null);
    tab.show();
    screen.render();
  });

  afterEach(() => {
    tab.hide();
    screen.destroy();
  });

  it('waits for every listing, then opens on the groups with kinds closed', () => {
    tab.setReport(null, null);
    expect(rows()).toEqual([]);
    tab.setReport(report(), null);
    expect(rows()[0]).toContain('FREE TO DELETE');
    expect(rowWith('COULD BE DELETED')).toBeGreaterThan(0);
    expect(rowWith('IN USE')).toBeGreaterThan(0);
    expect(rowWith('app:1')).toBe(-1);
  });

  it('says what is on disk and what could be reclaimed', () => {
    expect(header()).toContain('on disk');
    expect(header()).toContain('reclaimable 650 MiB');
  });

  it('says when the disk could not be read, keeping the figures', () => {
    tab.setReport(report(), 'Failed to read disk usage: (HTTP code 500) server error - no');
    expect(header()).toContain("couldn't read disk usage");
    expect(header()).toContain('reclaimable 650 MiB');
  });

  it('says a first read failed, with the reason, and lets go of it once one lands', () => {
    const message = (): string => String((tab as any).messageBox.getText());
    tab.setReport(null, null);
    expect(message()).toContain('Reading disk usage');

    tab.setReport(null, 'Failed to read disk usage: (HTTP code 500) server error - no {bold}df{/bold}');
    expect(message()).toContain("Couldn't read disk usage. Trying again");
    expect(message()).toContain('no {bold}df{/bold}');
    expect(message()).not.toContain('HTTP code');
    expect((tab as any).messageBox.height).toBeGreaterThan(1);
    expect(message()).not.toContain('Reading disk usage');
    expect(rows()).toEqual([]);

    tab.setReport(null, null);
    expect(message()).toContain('Reading disk usage');
    expect((tab as any).messageBox.height).toBe(1);

    tab.setReport(report(), null);
    expect((tab as any).messageBox.hidden).toBe(true);
    expect(rows()[0]).toContain('FREE TO DELETE');
    expect(header()).not.toContain("couldn't read disk usage");
  });

  it('→ and ← open and close a kind, and ↵ does on any header', () => {
    goTo('Images, dangling');
    press(screen, KEY.right);
    expect(rowWith('dangling')).toBeGreaterThan(-1);
    expect(rows().some((r) => r.includes('sha256') || r.includes('dang'))).toBe(true);
    const open = rows().length;
    press(screen, KEY.left);
    expect(rows().length).toBeLessThan(open);
    press(screen, KEY.enter);
    expect(rows().length).toBe(open);
  });

  it('← on an object goes to the header above it', () => {
    goTo('Images, dangling');
    press(screen, KEY.right);
    press(screen, KEY.down);
    press(screen, KEY.left);
    expect(tab.location().selection).toBe('k:free:Images, dangling');
  });

  it('Space on an object marks it and moves down; on a kind, everything under it', () => {
    goTo('Images');
    tab.setReport(report(), null);
    const kindRow = rows().findIndex((r) => r.includes('▸ Images ') || r.includes('Images  '));
    (tab.list as any).select(kindRow);
    press(screen, ' ');
    expect(rows()[kindRow].startsWith('✓')).toBe(true);
    expect(hints()).toContain('d delete 2');
    press(screen, ' ');
    expect(rows()[kindRow].startsWith('✓')).toBe(false);
    press(screen, KEY.right);
    press(screen, KEY.down);
    const at = rowWith('app:1');
    (tab.list as any).select(at);
    press(screen, ' ');
    expect(marked('app:1')).toBe(true);
    expect(rows()[kindRow].startsWith('–')).toBe(true);
    expect(tab.location().selection).not.toBe('i:sha256:tagged');
  });

  it('says why an In use row cannot be marked, and marks nothing', () => {
    goTo('IN USE');
    press(screen, ' ');
    expect(errors[0]).toContain('Nothing under IN USE can be marked');
    press(screen, KEY.down);
    press(screen, KEY.right);
    goTo('Images');
    const inUseRow = rows().findLastIndex((r) => r.includes('Images'));
    (tab.list as any).select(inUseRow);
    press(screen, KEY.right);
    goTo('held:1');
    press(screen, ' ');
    expect(errors.at(-1)).toBe('Cannot delete held:1: in use by running web');
    expect(marked('held:1')).toBe(false);
  });

  it('a marks everything that can go, never In use, and again unmarks', () => {
    press(screen, 'a');
    expect(header()).toContain('marked');
    expect(hints()).toContain('d delete');
    expect(rows()[rowWith('COULD BE DELETED')].startsWith('✓')).toBe(true);
    expect(rows()[rowWith('IN USE')].startsWith('✓')).toBe(false);
    press(screen, 'a');
    expect(hints()).not.toContain('d delete');
  });

  it('Esc clears the filter first, then the marks', () => {
    press(screen, 'a');
    press(screen, '/');
    press(screen, 'app');
    press(screen, KEY.enter);
    expect(rows().filter((r) => r.includes('app:1'))).toHaveLength(1);
    press(screen, KEY.escape);
    expect(rowWith('FREE TO DELETE')).toBe(0);
    expect(hints()).toContain('d delete');
    press(screen, KEY.escape);
    expect(hints()).not.toContain('d delete');
  });

  it('a with a filter marks only what it shows', () => {
    press(screen, '/');
    press(screen, 'app');
    press(screen, KEY.enter);
    press(screen, 'a');
    expect(hints()).toContain('d delete 1');
    press(screen, KEY.escape);
    expect(hints()).toContain('d delete 1');
  });

  it('d on a header with nothing marked says so; nothing opens', () => {
    press(screen, 'd');
    expect(info).toEqual(['Nothing marked']);
    expect(dialog()).toBe('');
  });

  it('d on an In use row says why not; nothing opens', () => {
    goTo('Build cache');
    tab.setReport(report({ ...usage, cache: [{ id: 'b', sizeBytes: 1, shared: false, inUse: true }] }), null);
    goTo('in a build');
    press(screen, 'd');
    expect(errors).toEqual(['Cannot delete Build cache, in a build · 1 record: a build is running']);
    expect(dialog()).toBe('');
  });

  it('D says this view is the clean-up; nothing opens', () => {
    press(screen, 'D');
    expect(info).toEqual(['Space marks, d deletes: this view is the clean-up']);
    expect(dialog()).toBe('');
  });

  it('holds the view keys down under a dialog: d is the dialog’s', () => {
    goTo('Build cache');
    press(screen, 'd');
    expect(dialog()).toContain('Clean up 1 object?');
    press(screen, 'd');
    press(screen, 'D');
    press(screen, 'a');
    expect(info).toEqual([]);
    press(screen, 'n');
    expect(dialog()).toBe('');
    expect(diskApi.pruneBuildCache).not.toHaveBeenCalled();
  });

  it('deletes the cache row on y, by the one prune it knows', async () => {
    goTo('Build cache');
    press(screen, 'd');
    press(screen, 'y');
    await settle();
    expect(diskApi.pruneBuildCache).toHaveBeenCalledTimes(1);
    expect(runs).toBe(1);
  });

  it('y leaves what needs more marked; c takes the stopped user along, unforced', async () => {
    goTo('Images');
    const kind = rows().findIndex((r) => r.includes('▸ Images '));
    (tab.list as any).select(kind);
    press(screen, ' ');
    press(screen, 'd');
    expect(dialog()).toContain('[y]');
    expect(dialog()).toContain('[c]');
    press(screen, 'y');
    await settle();
    expect(imagesApi.removeImageRefs).toHaveBeenCalledTimes(1);
    expect(imagesApi.removeImageRefs).toHaveBeenCalledWith(['sha256:tagged']);
    expect(containersApi.removeContainer).not.toHaveBeenCalled();

    tab.setReport(
      report(usage, { ...world, images: world.images.filter((i) => i.id !== 'sha256:tagged') }),
      null,
    );
    expect(hints()).toContain('d delete 1');
    press(screen, 'd');
    press(screen, 'c');
    await settle();
    expect(containersApi.removeContainer).toHaveBeenCalledWith('c-old', { force: false });
    expect(imagesApi.removeImageRefs).toHaveBeenLastCalledWith(['sha256:used']);
  });

  it('a named volume goes only on a, with the pick naming it', async () => {
    press(screen, 'a');
    press(screen, 'd');
    expect(dialog()).toContain('[a]');
    expect(dialog()).toContain('named volume');
    press(screen, 'y');
    await settle();
    expect(volumesApi.removeVolume).toHaveBeenCalledWith(ANON);
    expect(volumesApi.removeVolume).not.toHaveBeenCalledWith('db');
    expect(networksApi.removeNetwork).toHaveBeenCalled();
    expect(diskApi.pruneBuildCache).toHaveBeenCalled();
  });

  it('what fails stays marked with why on the row, until its mark changes', async () => {
    vi.mocked(imagesApi.removeImageRefs).mockRejectedValue(new Error('conflict: child images'));
    goTo('Images');
    const kind = rows().findIndex((r) => r.includes('▸ Images '));
    (tab.list as any).select(kind);
    press(screen, KEY.right);
    goTo('app:1');
    press(screen, ' ');
    press(screen, 'd');
    press(screen, 'y');
    await settle();
    expect(errors.at(-1)).toContain("couldn't remove app:1 — conflict");
    expect(marked('app:1')).toBe(true);
    expect(rows()[rowWith('app:1')]).toContain('✗ conflict');
    goTo('app:1');
    press(screen, ' ');
    expect(rows()[rowWith('app:1')]).not.toContain('✗');
  });

  it('a row that went loses its mark', async () => {
    goTo('Build cache');
    press(screen, ' ');
    press(screen, 'd');
    press(screen, 'y');
    await settle();
    expect(hints()).not.toContain('d delete');
  });

  it('reports the figure once the listings say what is left', async () => {
    goTo('Build cache');
    press(screen, 'd');
    vi.mocked(diskApi.pruneBuildCache).mockImplementation(async () => {
      // As App's forced gates do, before the run's promise settles.
      tab.setReport(report({ ...usage, cache: [] }), null);
    });
    press(screen, 'y');
    await settle();
    expect(info.at(-1)).toBe('Removed 1 object · freed ~10 MiB');
  });

  it('↵ follows an object to its own view; marks and selection wait for the way back', () => {
    press(screen, 'a');
    goTo('Images');
    const kind = rows().findIndex((r) => r.includes('▸ Images '));
    (tab.list as any).select(kind);
    press(screen, KEY.right);
    goTo('app:1');
    press(screen, KEY.enter);
    expect(nav.follow).toHaveBeenCalledWith({ kind: 'image', id: 'sha256:tagged', label: 'app:1' });

    const where = tab.location();
    tab.hide();
    tab.setReport(report(), null);
    tab.show();
    tab.restore(where);
    expect(tab.location().selection).toBe('i:sha256:tagged');
    expect(marked('app:1')).toBe(true);
  });

  it('↵ on the cache says why there is no detail', () => {
    goTo('Build cache');
    press(screen, KEY.enter);
    expect(nav.follow).not.toHaveBeenCalled();
    expect(info).toEqual(['The build cache has no detail: it goes whole']);
  });

  it('a poll keeps the cursor on its row and drops marks on what went', () => {
    goTo('Build cache');
    press(screen, ' ');
    goTo('Networks, orphaned');
    tab.setReport(report({ ...usage, cache: [] }), null);
    expect(tab.location().selection).toBe('k:free:Networks, orphaned');
    expect(hints()).not.toContain('d delete');
  });

  it('hiding gives back its keys, so a view switch leaves no d behind', () => {
    tab.hide();
    press(screen, 'd');
    press(screen, 'D');
    expect(info).toEqual([]);
    expect(dialog()).toBe('');
  });

  it('no row wraps out of sight: a long note keeps its end on screen', () => {
    press(screen, 'a');
    screen.render();
    const shown = screen.lines.map((line: Array<[unknown, string]>) => line.map((c) => c[1]).join(''));
    const row = shown.find((l: string) => /▸ Images {2,}/.test(l));
    // Cut by us, ending in `…`, rather than by blessed at the last space.
    expect(row).toMatch(/▸ Images.*marked · .*…/);
  });
});
