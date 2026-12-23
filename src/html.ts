/**
 * The one place where fetched HTML is parsed. The tools read pages other people wrote, on a single thread
 * shared by every client, so a page must not be able to keep that thread busy:
 *  - loadHtml() refuses pages nested absurdly deep, where searching and text extraction in domutils (under
 *    cheerio) take quadratic time and then overflow the stack;
 *  - findIn() replaces `$root.find()`, which compares every child of the root with every other child;
 *  - removeAll() replaces `.remove()`, which searches the list of siblings again for each element it takes out.
 * For the same reason use `.toArray().map(fn)`, not cheerio's `.map(fn).get()`: that one copies the whole
 * list for each element. domutils fixed its side in 4.1, which cheerio 1.2 cannot load.
 */
import * as cheerio from "cheerio";

interface TreeNode { type: string; name?: string; data?: string; parent: TreeNode | null; prev: TreeNode | null; next: TreeNode | null; firstChild?: TreeNode | null; children?: TreeNode[] }

/** Real pages stay under 100; Chrome itself stops nesting at 512. Above that it is a broken or hostile page. */
export const MAX_HTML_DEPTH = 1000;

/** Whether any node sits more than `limit` levels below `root`. Walks by pointers: no recursion, no copies. */
function deeperThan(root: TreeNode, limit: number): boolean {
  let node = root;
  let depth = 0;
  for (;;) {
    if (node.firstChild) {
      node = node.firstChild;
      if (++depth > limit) return true;
      continue;
    }
    while (!node.next) {
      if (node === root || !node.parent) return false;
      node = node.parent;
      depth--;
      if (node === root) return false;
    }
    node = node.next;
  }
}

/** Parse a fetched page. Throws, in milliseconds, on one nested deeper than MAX_HTML_DEPTH. */
export function loadHtml(html: string): cheerio.CheerioAPI {
  const $ = cheerio.load(html);
  if (deeperThan($.root()[0] as unknown as TreeNode, MAX_HTML_DEPTH)) {
    throw new Error(`This page nests elements more than ${MAX_HTML_DEPTH} levels deep, so it was not analysed. Real pages stay under 100: look for a tag that is opened in a loop and never closed.`);
  }
  return $;
}

/** Same elements in the same order as `$(root).find(selector)`, in linear time. `root` is the first element of the selection. */
export function findIn($: cheerio.CheerioAPI, $root: { [index: number]: unknown }, selector: string) {
  const root = $root[0] as TreeNode | undefined;
  // Ancestors already looked at, so shared ones are walked once.
  const inside = new Map<TreeNode, boolean>();
  if (root) inside.set(root, true);
  return $(selector).filter((_, el) => {
    const path: TreeNode[] = [];
    let node = (el as unknown as TreeNode).parent;
    while (node && !inside.has(node)) { path.push(node); node = node.parent; }
    const found = node ? inside.get(node)! : false;
    for (const p of path) inside.set(p, found);
    return found;
  });
}

/** `selection.remove()` in linear time: each parent's list of children is rebuilt once. */
export function removeAll(selection: { toArray(): unknown[] }): void {
  const gone = new Set(selection.toArray() as TreeNode[]);
  const parents = new Set<TreeNode>();
  for (const node of gone) if (node.parent) parents.add(node.parent);
  for (const parent of parents) {
    const kept = parent.children!.filter((child) => !gone.has(child));
    kept.forEach((child, i) => { child.prev = kept[i - 1] ?? null; child.next = kept[i + 1] ?? null; });
    parent.children = kept;
  }
  for (const node of gone) { node.parent = null; node.prev = null; node.next = null; }
}

/** The text under an element without what its scripts and styles contain, read in place instead of from a copy. */
export function textWithoutCode(root: unknown): string {
  const out: string[] = [];
  const queue: TreeNode[] = [root as TreeNode];
  while (queue.length) {
    const node = queue.pop()!;
    if (node.type === "text") out.push(node.data ?? "");
    else if (node !== root && (node.name === "script" || node.name === "style")) continue;
    else if (node.type !== "comment" && node.children) for (let i = node.children.length - 1; i >= 0; i--) queue.push(node.children[i]);
  }
  return out.join("");
}
