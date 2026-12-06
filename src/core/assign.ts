// One-to-one assignment for the checks (spec §6 C8, C9): rows printed by the reports against what
// the replay gives, so that the order the reports print them in never fails a valid drop. Within
// each bucket of equal keys, as many passing pairs as there can be (a maximum matching), then the
// bucket's leftovers paired in order (failing), then what's left of either side.
//
// Bounded for the parser's limits (about 20,000 rows): items that can't be told apart are one class
// (a class's items are interchangeable, so a matching between classes, with their counts as
// capacities, is one between items), candidates come from a binary search on one sorted value, and
// the matching is a maximum flow found without recursion. Nothing builds all pairs of a bucket.

import { Decimal } from "../wealthspectrum/decimal.ts";
import { Fraction } from "./fraction.ts";

export interface Assignment<L, R> {
  /** Pairs with equal keys: `ok` when they pass, false for the ones left over and paired in order. */
  pairs: { left: L; right: R; ok: boolean }[];
  /** Left and right items no item with their key was left for. */
  left: L[];
  right: R[];
}

export interface AssignOptions<L, R> {
  /** Items with one class are interchangeable: `ok` gives the same for each (default: none are). */
  classL?: (l: L) => string;
  classR?: (r: R) => string;
  /**
   * A necessary condition for `ok`, as an interval: a left item can only pass with right items whose
   * value lies in [lo, hi]. Undefined: with none.
   */
  near?: { range: (l: L) => [Fraction, Fraction] | undefined; value: (r: R) => Fraction };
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

/** Groups a bucket's items by class, keeping their order. */
function classes<T>(items: { item: T; at: number }[], key?: (t: T) => string): { item: T; at: number }[][] {
  if (!key) return items.map((x) => [x]);
  const by = new Map<string, { item: T; at: number }[]>();
  for (const x of items) {
    const k = key(x.item);
    const c = by.get(k);
    if (c) c.push(x);
    else by.set(k, [x]);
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
 * A maximum flow from left classes (capacity: their sizes) to right classes (likewise) over `edges`
 * (Dinic's algorithm, its search iterative): the flow on each edge.
 */
export function classFlow(capL: readonly number[], capR: readonly number[], edges: readonly [number, number][]): number[] {
  const a = capL.length;
  const nodes = a + capR.length + 2;
  const S = nodes - 2;
  const T = nodes - 1;
  const to: number[] = [];
  const cap: number[] = [];
  const next: number[] = [];
  const head = new Array<number>(nodes).fill(-1);
  // Edge k and its reverse k ^ 1, each in its node's list.
  const half = (u: number, v: number, c: number) => {
    to.push(v);
    cap.push(c);
    next.push(head[u]);
    head[u] = to.length - 1;
  };
  const link = (u: number, v: number, c: number) => {
    half(u, v, c);
    half(v, u, 0);
  };
  for (const [i, c] of capL.entries()) link(S, i, c);
  for (const [j, c] of capR.entries()) link(a + j, T, c);
  const first = to.length;
  for (const [i, j] of edges) link(i, a + j, capL[i]);
  const level = new Array<number>(nodes);
  const it = new Array<number>(nodes);
  for (;;) {
    level.fill(-1);
    level[S] = 0;
    const queue = [S];
    for (let q = 0; q < queue.length; q++) {
      for (let e = head[queue[q]]; e !== -1; e = next[e]) {
        if (cap[e] > 0 && level[to[e]] < 0) {
          level[to[e]] = level[queue[q]] + 1;
          queue.push(to[e]);
        }
      }
    }
    if (level[T] < 0) break;
    for (let v = 0; v < nodes; v++) it[v] = head[v];
    // Augmenting paths in the level graph, one at a time, without recursion.
    for (;;) {
      const path: number[] = [];
      let v = S;
      while (v !== T) {
        let e = it[v];
        while (e !== -1 && !(cap[e] > 0 && level[to[e]] === level[v] + 1)) e = next[e];
        it[v] = e;
        if (e !== -1) {
          path.push(e);
          v = to[e];
          continue;
        }
        if (v === S) break;
        // A dead end: never enter it again this phase, and move past the edge that led here. (The
        // current-arc pointers alone already keep the result; the mark only saves work: leaving it
        // out is an equivalent mutant, round 2.)
        level[v] = -1;
        const back = path.pop()!;
        v = to[back ^ 1];
        it[v] = next[it[v]];
      }
      if (v !== T) break;
      let f = cap[path[0]];
      for (const e of path) if (cap[e] < f) f = cap[e];
      for (const e of path) {
        cap[e] -= f;
        cap[e ^ 1] += f;
      }
    }
  }
  return edges.map((_, k) => cap[first + 2 * k + 1]);
}

/**
 * Within each bucket of equal keys, as many passing pairs as there can be, then the bucket's
 * leftovers paired in order (failing), then what's left of either side (see the file's comment).
 */
export function assign<L, R>(
  lefts: readonly L[], rights: readonly R[], keyL: (l: L) => string, keyR: (r: R) => string, ok: (l: L, r: R) => boolean, opts: AssignOptions<L, R> = {},
): Assignment<L, R> {
  const out: Assignment<L, R> = { pairs: [], left: [], right: [] };
  for (const b of buckets(lefts, rights, keyL, keyR)) {
    const cl = classes(b.l, opts.classL);
    const cr = classes(b.r, opts.classR);
    // Right classes in order of their value, for the binary search.
    const near = opts.near;
    const order = cr.map((_, j) => j);
    const values = near ? cr.map((c) => near.value(c[0].item)) : [];
    if (near) order.sort((x, y) => values[x].cmp(values[y]));
    const sortedValues = order.map((j) => values[j]);
    const edges: [number, number][] = [];
    for (const [i, c] of cl.entries()) {
      let from = 0;
      let to = order.length;
      if (near) {
        const range = near.range(c[0].item);
        if (!range) continue;
        from = lowerBound(sortedValues, range[0]);
        to = from;
        while (to < order.length && sortedValues[to].cmp(range[1]) <= 0) to++;
      }
      for (let k = from; k < to; k++) if (ok(c[0].item, cr[order[k]][0].item)) edges.push([i, order[k]]);
    }
    const flow = classFlow(cl.map((c) => c.length), cr.map((c) => c.length), edges);
    const usedL = cl.map(() => 0);
    const usedR = cr.map(() => 0);
    for (const [k, [i, j]] of edges.entries()) {
      for (let n = 0; n < flow[k]; n++) out.pairs.push({ left: cl[i][usedL[i]++].item, right: cr[j][usedR[j]++].item, ok: true });
    }
    finish(out, cl.flatMap((c, i) => c.slice(usedL[i])), cr.flatMap((c, j) => c.slice(usedR[j])));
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
