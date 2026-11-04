import { describe, it, expect } from 'vitest';
import { Marks } from '@utils/marks';

describe('Marks', () => {
  it('toggles one key', () => {
    const m = new Marks();
    m.toggle('a');
    expect(m.has('a')).toBe(true);
    expect(m.size).toBe(1);
    m.toggle('a');
    expect(m.has('a')).toBe(false);
    expect(m.size).toBe(0);
  });

  it('toggleAll marks them all; when all are, unmarks only them', () => {
    const m = new Marks();
    m.toggle('hidden');
    m.toggle('a');
    m.toggleAll(['a', 'b']);
    expect(m.list().sort()).toEqual(['a', 'b', 'hidden']);
    m.toggleAll(['a', 'b']);
    expect(m.list()).toEqual(['hidden']);
  });

  it('toggleAll over nothing changes nothing', () => {
    const m = new Marks();
    m.toggle('a');
    m.toggleAll([]);
    expect(m.list()).toEqual(['a']);
  });

  it('retain drops the marks of rows that have gone', () => {
    const m = new Marks();
    m.toggleAll(['a', 'b', 'c']);
    m.retain(['b', 'x']);
    expect(m.list()).toEqual(['b']);
  });

  it('clear drops them all', () => {
    const m = new Marks();
    m.toggleAll(['a', 'b']);
    m.clear();
    expect(m.size).toBe(0);
  });

  it('unmark drops the keys given, marked or not, and leaves the rest', () => {
    const marks = new Marks();
    marks.toggleAll(['a', 'b']);
    marks.unmark(['a', 'x']);
    expect(marks.list()).toEqual(['b']);
  });
});
