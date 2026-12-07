// One-to-one assignment for the checks (spec §6 C8, C9): rows printed by the reports against what
// the replay gives, so that the order the reports print them in never fails a valid drop. Within
// each bucket of equal keys, as many passing pairs as there can be (a maximum matching), then the
// bucket's leftovers paired in order (failing), then what's left of either side.
//
// Bounded for the parser's limits (about 20,000 rows), in time for valid drops and in memory always:
// - The predicate reads only each item's view, and items with equal views are one class (their
//   counts are the classes' capacities), so the class key covers every field the predicate reads by
//   construction; 19,000 identical rows are one class.
// - Candidates come from an exact index key and a window of one sorted value; nothing lists all
//   pairs of a bucket. A greedy pass takes, for each class, the first compatible classes with room
//   (skipping full ones); augmenting paths, searched breadth-first with the predicate evaluated as
//   they go, complete it to a maximum matching. Memory is linear in the items.
// - A work budget (Work) bounds the rest: each item read, each window looked up (its binary
//   searches), each candidate examined and each holder of a full class visited in an augmenting
//   search costs one unit, charged before it's spent, nested matchings included (round 8). When it runs out, every matching sharing
//   it stops at once, and the check reports that instead of a result (spec §6).

import { Decimal } from "../wealthspectrum/decimal.ts";
import { Fraction } from "./fraction.ts";

/** A matching's work budget: each item read and each candidate examined costs one unit. */
export class Work {
  used = 0;
  /** Set once a charge was refused: whatever was being matched wasn't finished. */
  out = false;
  readonly limit: number;
  constructor(limit: number) {
    this.limit = limit;
  }
  /** Charges n units; false (and `out`) when that would go over the limit. */
  charge(n = 1): boolean {
    if (this.out || this.used + n > this.limit) {
      this.out = true;
      return false;
    }
    this.used += n;
    return true;
  }
}

export interface Assignment<L, R> {
  /** Pairs with equal keys: `ok` when they pass, false for the ones left over and paired in order. */
  pairs: { left: L; right: R; ok: boolean }[];
  /** Left and right items no item with their key was left for. */
  left: L[];
  right: R[];
}

/** How a bucket's items are matched; the predicate and the candidate search see only views. */
export interface Matching<L, R, VL, VR> {
  /** The bucket: items are only ever paired with items of the same key. */
  keyL: (l: L) => string;
  keyR: (r: R) => string;
  /** Everything the predicate may read about an item. Items with equal views are interchangeable. */
  viewL: (l: L) => VL;
  viewR: (r: R) => VR;
  ok: (l: VL, r: VR) => boolean;
  /** An exact necessary condition for `ok`: equal index keys. */
  index?: { l: (v: VL) => string; r: (v: VR) => string };
  /**
   * Others: for each, the right view's value lies in the left view's [lo, hi]. Each left item scans
   * only the narrowest of its windows; the first orders the greedy pass (by the window's upper end).
   */
  near?: Near<VL, VR>[];
  /** The budget the matching charges (none: unbounded). */
  work?: Work;
}

export interface Near<VL, VR> {
  range: (v: VL) => [Fraction, Fraction] | undefined;
  value: (v: VR) => Fraction;
}

interface Bucket<L, R> { l: { item: L; at: number }[]; r: { item: R; at: number }[] }

function buckets<L, R>(lefts: readonly L[], rights: readonly R[], keyL: (l: L) => string, keyR: (r: R) => string): Bucket<L, R>[] {
  const out = new Map<string, Bucket<L, R>>();
  const bucket = (k: string) => {
    let b = out.get(k);
    if (!b) out.set(k, (b = { l: [], r: [] }));
    return b;
  };
  for (const [at, item] of lefts.entries()) bucket(keyL(item)).l.push({ item, at });
  for (const [at, item] of rights.entries()) bucket(keyR(item)).r.push({ item, at });
  return [...out.values()];
}

/** Each bucket's passing pairs, then its leftovers paired in order, then the rest. */
function finish<L, R>(out: Assignment<L, R>, restL: { item: L; at: number }[], restR: { item: R; at: number }[]) {
  restL.sort((x, y) => x.at - y.at);
  restR.sort((x, y) => x.at - y.at);
  const n = Math.min(restL.length, restR.length);
  for (let k = 0; k < n; k++) out.pairs.push({ left: restL[k].item, right: restR[k].item, ok: false });
  out.left.push(...restL.slice(n).map((x) => x.item));
  out.right.push(...restR.slice(n).map((x) => x.item));
}

interface Class<T, V> { view: V; items: { item: T; at: number }[] }

/** A bucket's items by view, in order of first appearance. */
function classesOf<T, V>(items: { item: T; at: number }[], view: (t: T) => V): Class<T, V>[] {
  const by = new Map<string, Class<T, V>>();
  for (const x of items) {
    const v = view(x.item);
    const k = JSON.stringify(v);
    const c = by.get(k);
    if (c) c.items.push(x);
    else by.set(k, { view: v, items: [x] });
  }
  return [...by.values()];
}

/** The first index in `sorted` whose value is above `hi`. */
function upperBound(sorted: readonly Fraction[], hi: Fraction): number {
  let a = 0;
  let b = sorted.length;
  while (a < b) {
    const m = (a + b) >>> 1;
    if (sorted[m].cmp(hi) <= 0) a = m + 1;
    else b = m;
  }
  return a;
}

/** The first index in `sorted` whose value isn't below `lo`. */
function lowerBound(sorted: readonly Fraction[], lo: Fraction): number {
  let a = 0;
  let b = sorted.length;
  while (a < b) {
    const m = (a + b) >>> 1;
    if (sorted[m].cmp(lo) < 0) a = m + 1;
    else b = m;
  }
  return a;
}

/** One ordering of a group's right classes: by a near value, with a path-compressed "next with room". */
interface Order { ids: number[]; values: Fraction[]; pos: Map<number, number>; next: number[] }

/**
 * Within each bucket of equal keys, as many passing pairs as there can be, then the bucket's
 * leftovers paired in order (failing), then what's left of either side (see the file's comment).
 */
export function assign<L, R, VL, VR>(lefts: readonly L[], rights: readonly R[], m: Matching<L, R, VL, VR>): Assignment<L, R> {
  const out: Assignment<L, R> = { pairs: [], left: [], right: [] };
  const near = m.near ?? [];
  // Reading the items; then each candidate examined, below. Out of budget: stop with what there is.
  const charge = (n = 1) => !m.work || m.work.charge(n);
  if (!charge(lefts.length + rights.length)) return out;
  for (const b of buckets(lefts, rights, m.keyL, m.keyR)) {
    const cl = classesOf(b.l, m.viewL);
    const cr = classesOf(b.r, m.viewR);
    // Right classes by index key; for each, one ordering per near dimension (or one in plain order).
    const groups = new Map<string, Order[]>();
    const members = new Map<string, number[]>();
    for (const [j, c] of cr.entries()) {
      const k = m.index ? m.index.r(c.view) : "";
      const list = members.get(k);
      if (list) list.push(j);
      else members.set(k, [j]);
    }
    const ordered = (ids: number[], values: Fraction[]): Order => ({
      ids, values, pos: new Map(ids.map((j, k) => [j, k])), next: Array.from({ length: ids.length + 1 }, (_, k) => k),
    });
    for (const [k, ids] of members) {
      if (near.length === 0) groups.set(k, [ordered(ids, [])]);
      else {
        groups.set(k, near.map((n) => {
          const v = new Map(ids.map((j) => [j, n.value(cr[j].view)]));
          const sorted = [...ids].sort((x, y) => v.get(x)!.cmp(v.get(y)!) || x - y);
          return ordered(sorted, sorted.map((j) => v.get(j)!));
        }));
      }
    }
    const indexOf = (i: number) => (m.index ? m.index.l(cl[i].view) : "");
    // The narrowest window of a left class: an ordering and [from, to) in it, both ends by binary search.
    const windowOf = (i: number): { o: Order; from: number; to: number } | undefined => {
      const orders = groups.get(indexOf(i));
      if (!orders) return undefined;
      if (near.length === 0) return { o: orders[0], from: 0, to: orders[0].ids.length };
      let best: { o: Order; from: number; to: number } | undefined;
      for (const [d, n] of near.entries()) {
        const range = n.range(cl[i].view);
        if (!range) return undefined;
        const o = orders[d];
        const w = { o, from: lowerBound(o.values, range[0]), to: upperBound(o.values, range[1]) };
        if (!best || w.to - w.from < best.to - best.from) best = w;
      }
      return best;
    };
    const room = cr.map((c) => c.items.length);
    const left = cl.map((c) => c.items.length);
    // flow[j]: the left classes holding right class j, and how many of its items each holds.
    const flow = cr.map(() => new Map<number, number>());
    const free = (o: Order, k: number) => {
      let root = k;
      while (o.next[root] !== root) root = o.next[root];
      while (o.next[k] !== root) [o.next[k], k] = [root, o.next[k]];
      return root;
    };
    // A full right class is skipped from then on, in every ordering of its group.
    const full = (j: number) => {
      for (const o of groups.get(m.index ? m.index.r(cr[j].view) : "")!) {
        const k = o.pos.get(j)!;
        o.next[k] = k + 1;
      }
    };
    const give = (i: number, j: number, n: number) => {
      flow[j].set(i, (flow[j].get(i) ?? 0) + n);
      room[j] -= n;
      left[i] -= n;
      if (room[j] === 0) full(j);
    };
    // Greedy: left classes by the upper end of their first window (optimal when compatibility is
    // that interval alone), each taking compatible right classes with room in its narrowest window.
    // (The order and the "full" marks below only save work: the augmenting paths make the matching
    // maximum whatever the greedy pass did, so plain order, or marks in one ordering only, give the
    // same matching when the search finishes (round 4). They can change whether it finishes within
    // the work budget, though: with less pruning, more candidates are charged (PR #7, round 28).)
    const firstHi = cl.map((c) => (near.length ? near[0].range(c.view)?.[1] : undefined));
    const byHi = [...cl.keys()].sort((x, y) => {
      const a = firstHi[x];
      const c = firstHi[y];
      // Classes with a window first, by its upper end; any without one after, in order.
      return a && c ? a.cmp(c) || x - y : a ? -1 : c ? 1 : x - y;
    });
    for (const i of byHi) {
      if (!charge()) return out;
      const w = windowOf(i);
      if (!w) continue;
      for (let k = free(w.o, w.from); k < w.to && left[i] > 0; k = free(w.o, k + 1)) {
        if (!charge()) return out;
        const j = w.o.ids[k];
        if (m.ok(cl[i].view, cr[j].view)) give(i, j, Math.min(left[i], room[j]));
      }
    }
    // Augmenting paths: from a left class with items left, breadth-first through compatible right
    // classes (evaluated as reached) and the left classes holding them; each path moves as many
    // items as all its steps allow.
    for (const i0 of cl.keys()) {
      while (left[i0] > 0) {
        const viaR = new Map<number, number>(); // right class → the left class it was reached from
        const viaL = new Map<number, number>([[i0, -1]]); // left class → the right class it was reached through
        const queue = [i0];
        let end = -1;
        for (let q = 0; q < queue.length && end < 0; q++) {
          const i = queue[q];
          if (!charge()) return out;
          const w = windowOf(i);
          if (!w) continue;
          for (let k = w.from; k < w.to && end < 0; k++) {
            if (!charge()) return out;
            const j = w.o.ids[k];
            if (viaR.has(j) || !m.ok(cl[i].view, cr[j].view)) continue;
            viaR.set(j, i);
            if (room[j] > 0) end = j;
            else {
              // A full class: each left class holding it is visited (round 8: these reverse edges
              // were uncharged, and a saturated class's many holders dominated the search).
              if (!charge(flow[j].size)) return out;
              for (const [h, n] of flow[j]) if (n > 0 && !viaL.has(h)) viaL.set(h, j), queue.push(h);
            }
          }
        }
        if (end < 0) break;
        // The bottleneck: the room at the end, the items left at the start, and each step's release.
        let f = Math.min(room[end], left[i0]);
        for (let j = end, i = viaR.get(j)!; viaL.get(i)! >= 0; j = viaL.get(i)!, i = viaR.get(j)!) f = Math.min(f, flow[viaL.get(i)!].get(i)!);
        // Shift f items along the path: the last left class takes `end`, each earlier one takes the
        // right class it reached the next through, releasing as many of it.
        room[end] -= f;
        if (room[end] === 0) full(end);
        let j = end;
        for (let i = viaR.get(j)!; ; ) {
          flow[j].set(i, (flow[j].get(i) ?? 0) + f);
          const back = viaL.get(i)!;
          if (back < 0) {
            left[i] -= f;
            break;
          }
          const n = flow[back].get(i)! - f;
          if (n === 0) flow[back].delete(i);
          else flow[back].set(i, n);
          j = back;
          i = viaR.get(j)!;
        }
      }
    }
    // Expand: each class's items in order.
    const usedL = cl.map(() => 0);
    const usedR = cr.map(() => 0);
    for (const [j, holders] of flow.entries()) {
      for (const [i, n] of holders) {
        for (let k = 0; k < n; k++) out.pairs.push({ left: cl[i].items[usedL[i]++].item, right: cr[j].items[usedR[j]++].item, ok: true });
      }
    }
    finish(out, cl.flatMap((c, i) => c.items.slice(usedL[i])), cr.flatMap((c, j) => c.items.slice(usedR[j])));
  }
  return out;
}

/**
 * C8's assignment of printed lots to replayed lots of one key: a lot fits a row when its cost lies
 * in the row's interval (`range`, exact), so the matching is points to intervals. Rows by the upper
 * end of their interval, each taking the cheapest free lot at or above its lower end, is a maximum
 * one (the greedy exchange argument for interval scheduling); O(n log n).
 */
export function assignToIntervals<L, R>(
  lefts: readonly L[], rights: readonly R[], keyL: (l: L) => string, keyR: (r: R) => string,
  range: (l: L) => [Fraction, Fraction] | undefined, value: (r: R) => Fraction, work?: Work,
): Assignment<L, R> {
  const out: Assignment<L, R> = { pairs: [], left: [], right: [] };
  // Each item read once, each row's search once (a binary search and a path-compressed step).
  if (work && !work.charge(2 * lefts.length + rights.length)) return out;
  for (const b of buckets(lefts, rights, keyL, keyR)) {
    const rs = b.r.map((x) => ({ ...x, v: value(x.item) })).sort((x, y) => x.v.cmp(y.v) || x.at - y.at);
    const sorted = rs.map((x) => x.v);
    // The next free right at or after an index (path-compressed).
    const nextFree = Array.from({ length: rs.length + 1 }, (_, k) => k);
    const find = (k: number) => {
      let root = k;
      while (nextFree[root] !== root) root = nextFree[root];
      while (nextFree[k] !== root) [nextFree[k], k] = [root, nextFree[k]];
      return root;
    };
    const ls = b.l.map((x) => ({ ...x, r: range(x.item) }));
    const order = ls.filter((x) => x.r).sort((x, y) => x.r![1].cmp(y.r![1]) || x.r![0].cmp(y.r![0]) || x.at - y.at);
    const taken = new Set<number>();
    const usedL = new Set<number>();
    for (const x of order) {
      const k = find(lowerBound(sorted, x.r![0]));
      if (k < rs.length && rs[k].v.cmp(x.r![1]) <= 0) {
        out.pairs.push({ left: x.item, right: rs[k].item, ok: true });
        taken.add(k);
        usedL.add(x.at);
        nextFree[k] = k + 1;
      }
    }
    finish(out, b.l.filter((x) => !usedL.has(x.at)), rs.filter((_, k) => !taken.has(k)).map((x) => ({ item: x.item, at: x.at })));
  }
  return out;
}

/** [d − t, d + t] as fractions. */
export const around = (d: Decimal, t: Decimal): [Fraction, Fraction] => [Fraction.from(d.sub(t)), Fraction.from(d.add(t))];
