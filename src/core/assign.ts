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

import { Decimal } from "../wealthspectrum/decimal.ts";
import { Fraction } from "./fraction.ts";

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
  /** Another: the right view's value lies in the left view's [lo, hi]. */
  near?: { range: (v: VL) => [Fraction, Fraction] | undefined; value: (v: VR) => Fraction };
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

/**
 * Within each bucket of equal keys, as many passing pairs as there can be, then the bucket's
 * leftovers paired in order (failing), then what's left of either side (see the file's comment).
 */
export function assign<L, R, VL, VR>(lefts: readonly L[], rights: readonly R[], m: Matching<L, R, VL, VR>): Assignment<L, R> {
  const out: Assignment<L, R> = { pairs: [], left: [], right: [] };
  for (const b of buckets(lefts, rights, m.keyL, m.keyR)) {
    const cl = classesOf(b.l, m.viewL);
    const cr = classesOf(b.r, m.viewR);
    // Right classes by index key, each list in order of its value.
    const groups = new Map<string, { ids: number[]; values: Fraction[]; next: number[] }>();
    for (const [j, c] of cr.entries()) {
      const k = m.index ? m.index.r(c.view) : "";
      let g = groups.get(k);
      if (!g) groups.set(k, (g = { ids: [], values: [], next: [] }));
      g.ids.push(j);
    }
    for (const g of groups.values()) {
      if (m.near) {
        const v = new Map(g.ids.map((j) => [j, m.near!.value(cr[j].view)]));
        g.ids.sort((x, y) => v.get(x)!.cmp(v.get(y)!) || x - y);
        g.values = g.ids.map((j) => v.get(j)!);
      }
      g.next = Array.from({ length: g.ids.length + 1 }, (_, k) => k);
    }
    const room = cr.map((c) => c.items.length);
    const left = cl.map((c) => c.items.length);
    // flow[j]: the left classes holding right class j, and how many of its items each holds.
    const flow = cr.map(() => new Map<number, number>());
    const windowOf = (i: number) => {
      const g = groups.get(m.index ? m.index.l(cl[i].view) : "");
      if (!g) return undefined;
      if (!m.near) return { g, from: 0, to: g.ids.length };
      const range = m.near.range(cl[i].view);
      if (!range) return undefined;
      const from = lowerBound(g.values, range[0]);
      let to = from;
      while (to < g.ids.length && g.values[to].cmp(range[1]) <= 0) to++;
      return { g, from, to };
    };
    // Full right classes are skipped by a path-compressed pointer to the next one with room.
    const free = (g: { next: number[] }, k: number) => {
      let root = k;
      while (g.next[root] !== root) root = g.next[root];
      while (g.next[k] !== root) [g.next[k], k] = [root, g.next[k]];
      return root;
    };
    const give = (i: number, j: number, n: number) => {
      flow[j].set(i, (flow[j].get(i) ?? 0) + n);
      room[j] -= n;
      left[i] -= n;
    };
    // Greedy: each left class takes compatible right classes with room, in order of value.
    for (const i of cl.keys()) {
      const w = windowOf(i);
      if (!w) continue;
      for (let k = free(w.g, w.from); k < w.to && left[i] > 0; k = free(w.g, k + 1)) {
        const j = w.g.ids[k];
        if (!m.ok(cl[i].view, cr[j].view)) continue;
        give(i, j, Math.min(left[i], room[j]));
        if (room[j] === 0) w.g.next[k] = k + 1;
      }
    }
    // Augmenting paths, one item at a time: from a left class with items left, breadth-first through
    // compatible right classes (evaluated as reached) and the left classes holding them.
    for (const i0 of cl.keys()) {
      while (left[i0] > 0) {
        const viaR = new Map<number, number>(); // right class → the left class it was reached from
        const viaL = new Map<number, number>([[i0, -1]]); // left class → the right class it was reached through
        const queue = [i0];
        let end = -1;
        for (let q = 0; q < queue.length && end < 0; q++) {
          const i = queue[q];
          const w = windowOf(i);
          if (!w) continue;
          for (let k = w.from; k < w.to && end < 0; k++) {
            const j = w.g.ids[k];
            if (viaR.has(j) || !m.ok(cl[i].view, cr[j].view)) continue;
            viaR.set(j, i);
            if (room[j] > 0) end = j;
            else for (const [h, n] of flow[j]) if (n > 0 && !viaL.has(h)) viaL.set(h, j), queue.push(h);
          }
        }
        if (end < 0) break;
        // Shift one item along the path: the last left class takes `end`, each earlier one takes
        // the right class it reached the next through, releasing one of it.
        room[end] -= 1;
        let j = end;
        for (let i = viaR.get(j)!; ; ) {
          flow[j].set(i, (flow[j].get(i) ?? 0) + 1);
          const back = viaL.get(i)!;
          if (back < 0) {
            left[i] -= 1;
            break;
          }
          const n = flow[back].get(i)! - 1;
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
  range: (l: L) => [Fraction, Fraction] | undefined, value: (r: R) => Fraction,
): Assignment<L, R> {
  const out: Assignment<L, R> = { pairs: [], left: [], right: [] };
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
