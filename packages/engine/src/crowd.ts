/**
 * Personal space for pedestrians (D-080): the neighbour lookup.
 *
 * People are bodies of radius 0.25 m, so two centres should stay at least 0.5 m apart. run.ts keeps
 * them apart in two steps every tick:
 *
 *   1. Steering. A walking person's flow-field direction is bent by the people just ahead of them
 *      (within 1 m and closing in): sideways around them, keeping to the right when someone is dead
 *      ahead (two people meeting head-on both step to their right and pass), and slower when the
 *      way is blocked. People standing still (in a line, in service) do not steer.
 *   2. Correction. After everyone has moved, a few Gauss-Seidel passes in id order push every pair
 *      that is still closer than 0.5 m apart along the line between them, never onto a cell that is
 *      not walkable. Who gives way is fixed by rank: the person in service and people standing at
 *      their place in a queue line never move for others; someone walking up the line to their
 *      place gives way only to them; committed people (walking to the line, spilled back behind it)
 *      give way to the line; everyone else gives way to all of these, so walkers flow around queues.
 *      Equal ranks share the push.
 *
 * Waiting crowds and lines (run.ts):
 *   - People waiting for a lane make way for whoever has fewer people ahead of them in their FIFO,
 *     so a waiting crowd sorts itself into the order in which it will be served.
 *   - A spilled-back person stops 0.6 m behind someone in front instead of pushing into them, and
 *     steps diagonally forward into a free gap, so the crowd fills out sideways.
 *   - A walker who reaches the back of a standing crowd has reached the queue: it decides there.
 *   - A person who reaches its place in the queue line is served after the people already standing
 *     in the line and before anyone who committed earlier but is still walking to it
 *     (LaneBank.markReadyInLine), so nobody has to walk through the line to get to the front.
 *   - Arrivals appear on a free spot (a square spiral around the source), so a full tram arriving
 *     at once spreads out instead of starting as one pile.
 *
 * A person held up for 3 s while trying to walk squeezes through for 2 s (no steering, no
 * correction), so no arrangement of bodies can block anyone for good; the deadlock watchdog keeps
 * its meaning.
 *
 * Neighbours come from this uniform spatial hash: 1 m cells over the local frame (anchored to the
 * walkable areas' bounding box like the walking grid, so a translated venue gives the same cells,
 * D-016; points outside the frame are clamped into its border cells). It is rebuilt from scratch
 * every time by a counting sort over the occupied cells only, so the people of a cell are always
 * listed in the order they were given (id order), and nothing depends on hash or insertion order.
 * No allocation per tick.
 */

export const HASH_CELL = 1;

export class SpatialHash {
  readonly cols: number;
  readonly rows: number;
  /** People of cell c: items[start[c] .. start[c] + count[c] − 1], ascending ids (count 0: none). */
  readonly start: Int32Array;
  readonly count: Int32Array;
  readonly items: Int32Array;
  /** Number of people hashed. */
  size = 0;
  /** Cells holding someone, in the order they were first met (only these are cleared next time). */
  private readonly used: Int32Array;
  private usedCount = 0;
  private readonly cursor: Int32Array;
  /** Cell of each hashed person, in the order hashed. */
  private readonly cellOf: Int32Array;

  constructor(width: number, height: number, capacity: number) {
    this.cols = Math.max(1, Math.ceil(width / HASH_CELL));
    this.rows = Math.max(1, Math.ceil(height / HASH_CELL));
    const cells = this.cols * this.rows;
    this.start = new Int32Array(cells);
    this.count = new Int32Array(cells);
    this.cursor = new Int32Array(cells);
    this.items = new Int32Array(Math.max(1, capacity));
    this.used = new Int32Array(Math.max(1, capacity));
    this.cellOf = new Int32Array(Math.max(1, capacity));
  }

  col(x: number): number {
    return Math.min(this.cols - 1, Math.max(0, Math.floor(x / HASH_CELL)));
  }

  row(y: number): number {
    return Math.min(this.rows - 1, Math.max(0, Math.floor(y / HASH_CELL)));
  }

  /**
   * Hashes list[0 .. n − 1] (agent ids, ascending) where include[id] is 1, at (x[id], y[id]).
   * O(n): only the cells used last time are cleared, and cells are laid out in the order they are
   * first met (which is id order, so deterministic); within a cell, people stay in id order.
   */
  build(list: Int32Array, n: number, x: Float64Array, y: Float64Array, include: Uint8Array): void {
    const count = this.count;
    const start = this.start;
    const cursor = this.cursor;
    const used = this.used;
    const cellOf = this.cellOf;
    for (let k = 0; k < this.usedCount; k++) count[used[k] as number] = 0;
    let usedCount = 0;
    let m = 0;
    for (let k = 0; k < n; k++) {
      const i = list[k] as number;
      if (include[i] !== 1) continue;
      const c = this.row(y[i] as number) * this.cols + this.col(x[i] as number);
      cellOf[m++] = c;
      const before = count[c] as number;
      if (before === 0) used[usedCount++] = c;
      count[c] = before + 1;
    }
    let sum = 0;
    for (let k = 0; k < usedCount; k++) {
      const c = used[k] as number;
      start[c] = sum;
      cursor[c] = sum;
      sum += count[c] as number;
    }
    const items = this.items;
    m = 0;
    for (let k = 0; k < n; k++) {
      const i = list[k] as number;
      if (include[i] !== 1) continue;
      const c = cellOf[m++] as number;
      const p = cursor[c] as number;
      items[p] = i;
      cursor[c] = p + 1;
    }
    this.usedCount = usedCount;
    this.size = sum;
  }
}
