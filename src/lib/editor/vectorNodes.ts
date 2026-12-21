import type { Point, VectorPath } from "./types";
import { validPath } from "./vectorPath";

export type NodeRef = { row: number; col: number };
export type PathNode = NodeRef & Point & { control: boolean; base?: NodeRef };
export const sameNode = (a: NodeRef, b: NodeRef) => a.row === b.row && a.col === b.col;
const anchor = (path: VectorPath, row: number) => ({ row, col: path.commands[row].length - 2 });
const point = ({ commands }: VectorPath, { row, col }: NodeRef) => ({
  x: commands[row][col], y: commands[row][col + 1],
});
const clamp = (n: number) => Math.min(1, Math.max(0, n));

// Resolve the current point again after a close: a following cubic can start
// at the move-to of this subpath, not at the preceding curve's last point.
export function pathNodes(path: VectorPath) {
  const nodes: PathNode[] = [];
  let first = anchor(path, 0), last = first;
  const linked = new Map<number, number>();
  for (const [row, cmd] of path.commands.entries()) {
    if (cmd[0] === 3) {
      const a = point(path, first), b = point(path, last);
      if (first.row !== last.row && Math.hypot(a.x - b.x, a.y - b.y) < 1e-8) {
        linked.set(first.row, last.row);
        linked.set(last.row, first.row);
      }
      last = first;
      continue;
    }
    const end = anchor(path, row);
    if (cmd[0] === 0) first = end;
    if (cmd[0] === 2) {
      nodes.push({ row, col: 1, x: cmd[1], y: cmd[2], control: true, base: last },
        { row, col: 3, x: cmd[3], y: cmd[4], control: true, base: end });
    }
    nodes.push({ ...end, ...point(path, end), control: false });
    last = end;
  }
  return { nodes, linked };
}

export function moveNode(path: VectorPath, ref: NodeRef, to: Point, detach = false): VectorPath {
  const { nodes, linked } = pathNodes(path);
  const chosen = nodes.find((n) => sameNode(n, ref));
  if (!chosen || !Number.isFinite(to.x) || !Number.isFinite(to.y)) return path;
  const dx = clamp(to.x) - chosen.x, dy = clamp(to.y) - chosen.y;
  if (!dx && !dy) return path;
  const commands = path.commands.slice();
  const isAnchor = (row: number) => row === ref.row || row === linked.get(ref.row);
  for (const node of nodes) {
    if (chosen.control ? !sameNode(node, ref) :
        node.base ? detach || !isAnchor(node.base.row) : !isAnchor(node.row)) continue;
    const { row, col } = node;
    if (commands[row] === path.commands[row]) commands[row] = commands[row].slice();
    commands[row][col] = clamp(node.x + dx);
    commands[row][col + 1] = clamp(node.y + dy);
  }
  return { ...path, commands };
}

export type NodeEdit = "split" | "remove" | "curve" | "line";
const mix = (p: Point, q: Point, t = .5) => ({ x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t });

/** Split the incoming segment at t=1/2 without changing its outline. */
export function changeSegment(path: VectorPath, row: number, action: NodeEdit) {
  const commands = path.commands.slice();
  const current = commands[row];
  if (!current || row <= 0 || ![1, 2].includes(current[0])) return null;
  const a = point(path, commands[row - 1][0] === 3
    ? anchor(path, commands.slice(0, row).map((c) => c[0]).lastIndexOf(0)) : anchor(path, row - 1));
  const d = point(path, anchor(path, row));
  if (action === "remove") commands.splice(row, 1);
  else if (action === "curve") {
    if (current[0] !== 1) return null;
    const b = mix(a, d, 1 / 3), c = mix(a, d, 2 / 3);
    commands[row] = [2, b.x, b.y, c.x, c.y, d.x, d.y];
  } else if (action === "line") {
    if (current[0] !== 2) return null;
    commands[row] = [1, d.x, d.y];
  } else if (current[0] === 1) {
    const center = mix(a, d);
    commands.splice(row, 0, [1, center.x, center.y]);
  } else {
    const b = { x: current[1], y: current[2] }, c = { x: current[3], y: current[4] };
    const ab = mix(a,b), bc = mix(b,c), cd = mix(c,d);
    const left = mix(ab,bc), right = mix(bc,cd), center = mix(left,right);
    commands.splice(row, 1, [2, ab.x, ab.y, left.x, left.y, center.x, center.y],
      [2, right.x, right.y, cd.x, cd.y, d.x, d.y]);
  }
  const result = { ...path, commands };
  return validPath(result) ? result : null;
}
