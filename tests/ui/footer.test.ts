import { describe, it, expect } from 'vitest';
import { BACK, filteredHints, markedHints } from '@ui/footer';

const keys = (hints: Array<{ key: string }>) => hints.map((h) => h.key);

describe('filteredHints', () => {
  it('puts Esc right after an existing `/`', () => {
    const hints = filteredHints('images');
    const at = keys(hints).indexOf('/');
    expect(at).toBeGreaterThan(-1);
    expect(hints[at + 1]).toEqual({ key: 'Esc', verb: 'unfilter' });
    expect(keys(hints).filter((k) => k === '/')).toHaveLength(1);
  });

  it('adds `/` and Esc before back/fwd when the context has no `/`', () => {
    const hints = filteredHints('detail');
    const at = keys(hints).indexOf('/');
    expect(hints[at + 1]).toEqual({ key: 'Esc', verb: 'unfilter' });
    expect(hints[at + 2]).toBe(BACK);
  });
});

describe('the Cleanup view', () => {
  it('offers the same keys as a list, but no D: it is what D would clean up towards', () => {
    const on = keys(filteredHints('cleanup'));
    for (const key of ['d', 'Space', '/', 'Esc', '[ ]', 'h']) expect(on).toContain(key);
    expect(on).not.toContain('D');
  });

  it('counts itself among the views', () => {
    expect(keys(filteredHints('global'))).toContain('1-6');
  });
});

describe('every list offers the same delete keys', () => {
  const lists = [
    'stacks-tree-stack',
    'stacks-tree-stack-live',
    'stacks-tree-stack-stopped',
    'stacks-tree-running',
    'stacks-tree-stopped',
    'containers-running',
    'containers-stopped',
    'images',
    'volumes',
    'networks',
  ] as const;

  it.each(lists)('%s', (context) => {
    const hints = filteredHints(context).map((h) => `${h.key} ${h.verb}`);
    expect(hints).toEqual(expect.arrayContaining(['d delete', 'D clean up', 'Space mark']));
  });

  it.each(['detail', 'stack-detail', 'image-detail', 'volume-detail', 'network-detail'] as const)(
    '%s offers d, and neither D nor Space',
    (context) => {
      const hints = filteredHints(context).map((h) => h.key);
      expect(hints).toContain('d');
      expect(hints).not.toContain('D');
      expect(hints).not.toContain('Space');
    },
  );
});

describe('markedHints', () => {
  const pairs = (hints: Array<{ key: string; verb: string }>) => hints.map((h) => `${h.key} ${h.verb}`);

  it('says how many d takes, and adds a and Esc right after Space', () => {
    expect(pairs(markedHints('images', 3, false)).slice(2, 8)).toEqual([
      'd delete 3',
      'D clean up',
      'Space mark',
      'a all',
      'Esc unmark',
      '/ filter',
    ]);
  });

  it('offers d first on a list with no row shown: its marks are still there', () => {
    expect(pairs(markedHints('containers-empty', 2, true))[0]).toBe('d delete 2');
  });

  it('leaves Esc to the filter while one is on', () => {
    const hints = pairs(markedHints(filteredHints('images'), 3, true));
    expect(hints).toContain('Esc unfilter');
    expect(hints).not.toContain('Esc unmark');
  });
});
