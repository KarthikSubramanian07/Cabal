/**
 * The route of a move by convoy, for drawing: which of the orders on the board are the
 * fleets carrying it, and in what order the army passes them.
 *
 * Pure, so the board stays a renderer and the route is unit tested.
 */
import { parseOrder, provinceOf } from "../game/notation.js";
import type { Point } from "./boardData.js";

/**
 * The fleets ordered to carry `move` (`A WAL - LON VIA`), as their regions, in the order the
 * army meets them: from the army outwards, each time the nearest fleet not yet passed. Empty
 * when `move` is not a move by convoy or nobody has been ordered to carry it.
 */
export function convoyChain(move: string, orders: readonly string[], point: (region: string) => Point): string[] {
  const parsed = parseOrder(move);
  if (parsed?.type !== "move" || !parsed.via) return [];
  const dest = provinceOf(parsed.dest);
  const fleets: string[] = [];
  for (const text of orders) {
    const o = parseOrder(text);
    if (o?.type === "convoy" && o.army.unit === parsed.unit.unit && provinceOf(o.dest) === dest) {
      if (!fleets.includes(o.unit.region)) fleets.push(o.unit.region);
    }
  }
  const chain: string[] = [];
  let at = point(parsed.unit.region);
  const left = [...fleets];
  while (left.length > 0) {
    let best = 0;
    let bestDist = Number.POSITIVE_INFINITY;
    left.forEach((region, i) => {
      const p = point(region);
      const d = Math.hypot(p[0] - at[0], p[1] - at[1]);
      if (d < bestDist) {
        bestDist = d;
        best = i;
      }
    });
    const [next] = left.splice(best, 1);
    chain.push(next!);
    at = point(next!);
  }
  return chain;
}

/** Convoy orders whose army's move by convoy is drawn through them, so they need no line of their own. */
export function carryingOrders(orders: readonly string[]): Set<string> {
  const moves = new Set<string>();
  for (const text of orders) {
    const o = parseOrder(text);
    if (o?.type === "move" && o.via) moves.add(`${o.unit.unit} - ${provinceOf(o.dest)}`);
  }
  const carrying = new Set<string>();
  for (const text of orders) {
    const o = parseOrder(text);
    if (o?.type === "convoy" && moves.has(`${o.army.unit} - ${provinceOf(o.dest)}`)) carrying.add(text);
  }
  return carrying;
}
