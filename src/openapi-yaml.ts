// The parser is opaque, so everything here that a small file could multiply is refused or counted before the parser does it.
import {
  type Alias, type CollectionTag, type Document, type DocumentOptions, Lexer, type ParseOptions, type SchemaOptions, YAMLMap,
  isAlias, isCollection, isMap, isPair, isScalar, parseDocument,
} from 'yaml';

export const maxNesting = 200;
// The parser compares each alias with every anchor and alias before it, and one comparison is quick.
const comparisonsPerItem = 16;
// It also goes through whole parts of the file, or all of it, to weigh what an alias repeats.
const nodesPerItem = 4;
// A merged field is written again, which takes longer than reading it.
const itemsPerMergedNode = 2;
// A scalar follows this mark, so its text is never read as an indicator.
const scalarMark = '\x1f';

function invalidText(): never {
  throw new Error('The specification is not valid JSON or YAML.');
}

function read<Result>(parse: () => Result): Result {
  try {
    return parse();
  } catch {
    // Parser errors quote the file.
    invalidText();
  }
}

// The parser's own ordered map compares each name with all the others and is not JSON data. Without this tag,
// the parser would read a plain list.
const orderedMap: CollectionTag = {
  tag: 'tag:yaml.org,2002:omap', collection: 'seq',
  resolve({ items }, onError) {
    const map = new YAMLMap();
    for (const item of items) {
      if (isMap(item) && item.items.length === 1) map.items.push(item.items[0]);
      else onError('An ordered map is a list of single fields.');
    }
    return map;
  },
};

const options: ParseOptions & DocumentOptions & SchemaOptions = {
  // Warnings and detailed errors would copy parts of the file.
  logLevel: 'error', prettyErrors: false,
  // The parser compares each name with all the others, so checkNodes looks for a repeated one instead.
  uniqueKeys: false,
  resolveKnownTags: false,
  customTags: tags => [...tags.filter(tag => typeof tag === 'string' || tag.tag !== orderedMap.tag), orderedMap],
};

/** Refuse brackets and indicators that nest deeply on a few lines, because the parser needs far more memory than the file. */
function checkIndicators(text: string) {
  let brackets = 0;
  let indicators = 0;
  let isText = false;
  for (const token of new Lexer().lex(text)) {
    if (isText) {
      [isText, indicators] = [false, 0];
      continue;
    }
    switch (token) {
      case scalarMark: isText = true; break;
      case '[': case '{': brackets++; break;
      case ']': case '}': brackets--; break;
      case '-': case '?': case ':': indicators++; break;
      default:
        // Spaces, anchors and tags can stand between two levels. Anything else ends them.
        if (/^(?:[^\s&!]|\r?\n)/.test(token)) indicators = 0;
    }
    // The parser keeps an error for each bracket that closes nothing.
    if (brackets < 0) invalidText();
    if (brackets > maxNesting || indicators > maxNesting) throw new Error('The specification is nested too deeply.');
  }
}

const isMergeKey = (key: unknown) => isScalar(key) && (key.value === '<<' || typeof key.value === 'symbol');

// What the parser goes through in a part of the file. An alias of a part with values counts as a value too.
type Extent = { nodes: number; aliases: number; values: number };

/** Check the names, and count what the parser does for each alias and merged map when it builds the values. */
function checkNodes(document: Document, spend: (count: number) => void) {
  const anchors = new Map<string, unknown>();
  // The parser looks for each alias among the anchors and aliases before it.
  const uses = new Map<Alias, { source: unknown; before: number }>();
  const extents = new Map<unknown, Extent>();
  // The names so far in the map of each field.
  const namesOf = new Map<unknown, Set<string>>();
  const seen: Extent = { nodes: 0, aliases: 0, values: 0 };
  let marked = 0;
  const merged: unknown[] = [];
  const left: unknown[] = [document.contents];
  // A loop instead of recursion, because imported data can nest deeply. The last item is next, which keeps the file order.
  while (left.length) {
    const node = left.pop();
    // This follows everything inside an anchored collection.
    if (typeof node === 'function') {
      node();
      continue;
    }
    seen.nodes++;
    if (isAlias(node)) {
      seen.aliases++;
      const source = anchors.get(node.source);
      uses.set(node, { source, before: marked++ });
      if (isScalar(source) || extents.get(source)?.values) seen.values++;
      continue;
    }
    if (isPair(node)) {
      const key = isAlias(node.key) ? anchors.get(node.key.source) : node.key;
      // The parser would write the whole collection as text to use it as a name.
      if (isCollection(key)) invalidText();
      // It would use the text of the alias as the name when the value is a date or bytes.
      if (isAlias(node.key) && isScalar(key) && typeof (key.value ?? '') === 'object') invalidText();
      const names = namesOf.get(node);
      if (names && isScalar(key)) {
        // The parser writes each name as text, and null as an empty one.
        const name = String(key.value ?? '');
        if (names.has(name)) invalidText();
        names.add(name);
      }
      if (isMergeKey(key)) merged.push(node.value);
      left.push(node.value, node.key);
      continue;
    }
    if ((isScalar(node) || isCollection(node)) && node.anchor) {
      // Many anchors can have one name.
      marked++;
      anchors.set(node.anchor, node);
    }
    if (!isCollection(node)) {
      seen.values++;
      continue;
    }
    if (node.anchor) {
      const { nodes, aliases, values } = seen;
      left.push(() => extents.set(node, { nodes: seen.nodes - nodes, aliases: seen.aliases - aliases, values: seen.values - values }));
    }
    const names = new Set<string>();
    for (let index = node.items.length - 1; index >= 0; index--) {
      left.push(node.items[index]);
      if (isMap(node)) namesOf.set(node.items[index], names);
    }
  }

  const weighed = new Set<unknown>();
  // To weigh an anchored part, the parser reads that part, and the whole file for each alias in it.
  const spendWeight = (part: unknown) => {
    const { nodes, aliases } = extents.get(part);
    spend((nodes + aliases * seen.nodes) / nodesPerItem);
  };
  const spendAlias = (alias: Alias) => {
    const { source, before } = uses.get(alias);
    spend(before / comparisonsPerItem);
    if (!extents.has(source) || weighed.has(source)) return;
    spendWeight(source);
    // A part without values weighs nothing, and the parser then weighs it again each time.
    if (extents.get(source).values) weighed.add(source);
  };
  for (const alias of uses.keys()) spendAlias(alias);

  const copied = merged.map(node => ({ node, isMerged: true }));
  while (copied.length) {
    const { node, isMerged } = copied.pop();
    spend(itemsPerMergedNode);
    // Each copy is a new part to the parser.
    if (weighed.has(node)) spendWeight(node);
    if (isAlias(node)) {
      spendAlias(node);
      // Any other alias shares its value instead of copying it.
      if (isMerged) copied.push({ node: uses.get(node).source, isMerged });
    } else if (isPair(node)) copied.push({ node: node.value, isMerged: isMergeKey(node.key) });
    else if (isCollection(node)) for (const item of node.items) copied.push({ node: item, isMerged });
  }
}

/** Read YAML without quoting it in an error. */
export function parseYamlText(text: string, spend: (count: number) => void): unknown {
  checkIndicators(text);
  const document = read(() => parseDocument(text, options));
  if (document.errors.length) invalidText();
  checkNodes(document, spend);
  // Aliases also stay within the parser's own expansion limit.
  return read(() => document.toJS());
}
