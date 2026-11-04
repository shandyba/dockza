/**
 * The rows marked on a list, by key: they survive polls, filters and view switches, whichever rows
 * those show. A row that disappears takes its mark with it (`retain`).
 */
export class Marks {
  private readonly keys = new Set<string>();

  get size(): number {
    return this.keys.size;
  }

  has(key: string): boolean {
    return this.keys.has(key);
  }

  toggle(key: string): void {
    if (!this.keys.delete(key)) this.keys.add(key);
  }

  /** Marks all of `keys`; when they all are already, unmarks them. Other marks stay as they are. */
  toggleAll(keys: string[]): void {
    if (keys.length === 0) return;
    const unmark = keys.every((k) => this.keys.has(k));
    for (const k of keys) {
      if (unmark) this.keys.delete(k);
      else this.keys.add(k);
    }
  }

  /** Unmarks these, marked or not. */
  unmark(keys: string[]): void {
    for (const k of keys) this.keys.delete(k);
  }

  /** Drops every mark whose key isn't among `present`. */
  retain(present: Iterable<string>): void {
    const keep = new Set(present);
    for (const k of this.keys) if (!keep.has(k)) this.keys.delete(k);
  }

  clear(): void {
    this.keys.clear();
  }

  list(): string[] {
    return [...this.keys];
  }
}
