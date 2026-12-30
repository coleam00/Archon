/**
 * The nodes upstream of `nodeId`: the one definition of "has settled before it starts".
 * They are every node it transitively depends on through `depends_on` among `nodes`'
 * declarations, plus `enclosing`. For a loop_group body, `enclosing` is what is upstream of
 * the group in the scope that holds it, because the whole body runs after that.
 */
export function transitiveDepsLookup(
  nodes: readonly { id: string; depends_on?: readonly string[] }[],
  enclosing: ReadonlySet<string> = new Set()
): (nodeId: string) => Set<string> {
  const directDeps = new Map(nodes.map(n => [n.id, n.depends_on ?? []]));
  return (nodeId: string): Set<string> => {
    const seen = new Set(enclosing);
    const stack = [...(directDeps.get(nodeId) ?? [])];
    while (stack.length > 0) {
      const dep = stack.pop();
      if (dep === undefined || seen.has(dep)) continue;
      seen.add(dep);
      stack.push(...(directDeps.get(dep) ?? []));
    }
    return seen;
  };
}
