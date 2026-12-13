/**
 * Groups of members (e.g. a client's transactions, a user's sessions) with O(1) add,
 * remove, touch and "largest group" lookup. Members of a group keep insertion order, so
 * `oldest(group)` is the first member added (or least recently touched).
 *
 * Group sizes only ever change by one, so the largest size is tracked with a
 * size → groups index and moves down at most one step per removal.
 */
export class GroupIndex {
  private readonly groups = new Map<string, Set<string>>();
  private readonly bySize = new Map<number, Set<string>>();
  private maxSize = 0;

  add(group: string, member: string): void {
    let members = this.groups.get(group);
    if (!members) {
      members = new Set();
      this.groups.set(group, members);
    }
    if (members.has(member)) return;
    members.add(member);
    this.resize(group, members.size - 1, members.size);
  }

  remove(group: string, member: string): void {
    const members = this.groups.get(group);
    if (!members?.delete(member)) return;
    if (members.size === 0) this.groups.delete(group);
    this.resize(group, members.size + 1, members.size);
  }

  /** Move `member` to the most-recent end of its group. */
  touch(group: string, member: string): void {
    const members = this.groups.get(group);
    if (!members?.delete(member)) return;
    members.add(member);
  }

  members(group: string): ReadonlySet<string> | undefined {
    return this.groups.get(group);
  }

  size(group: string): number {
    return this.groups.get(group)?.size ?? 0;
  }

  /** One of the groups with the most members (the one that reached that size first). */
  largest(): { group: string; size: number; oldest: string } | undefined {
    if (this.maxSize === 0) return undefined;
    const group = this.bySize.get(this.maxSize)?.values().next().value;
    if (group === undefined) return undefined;
    const oldest = this.groups.get(group)?.values().next().value;
    if (oldest === undefined) return undefined;
    return { group, size: this.maxSize, oldest };
  }

  private resize(group: string, from: number, to: number): void {
    if (from > 0) {
      const set = this.bySize.get(from);
      set?.delete(group);
      if (set?.size === 0) this.bySize.delete(from);
    }
    if (to > 0) {
      let set = this.bySize.get(to);
      if (!set) {
        set = new Set();
        this.bySize.set(to, set);
      }
      set.add(group);
    }
    if (to > this.maxSize) this.maxSize = to;
    while (this.maxSize > 0 && !this.bySize.has(this.maxSize)) this.maxSize -= 1;
  }
}
