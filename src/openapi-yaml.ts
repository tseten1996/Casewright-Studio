// The parser is opaque, so everything here that a small file could multiply is refused or counted before the parser does it.
import {
  type Alias, type Document, type DocumentOptions, Lexer, type ParseOptions, type SchemaOptions,
  isAlias, isCollection, isMap, isPair, isScalar, parseDocument,
} from 'yaml';

export const maxNesting = 200;
// The parser compares each alias with every anchor and alias before it, and one comparison is quick.
const comparisonsPerItem = 16;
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

const options: ParseOptions & DocumentOptions & SchemaOptions = {
  // Warnings and detailed errors would copy parts of the file.
  logLevel: 'error', prettyErrors: false,
  // The parser compares each name with all the others, so checkNodes looks for a repeated one instead.
  uniqueKeys: false,
  // An ordered map does the same, and it is not JSON data.
  resolveKnownTags: false,
  customTags: tags => tags.filter(tag => typeof tag === 'string' || tag.tag !== 'tag:yaml.org,2002:omap'),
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

/** Check the names, and count what the parser does for each alias and merged map when it builds the values. */
function checkNodes(document: Document, spend: (count: number) => void) {
  const anchors = new Map<string, unknown>();
  const sources = new Map<Alias, unknown>();
  const merged: unknown[] = [];
  const left: unknown[] = [document.contents];
  // A loop instead of recursion, because imported data can nest deeply. The last item is next, which keeps the file order.
  while (left.length) {
    const node = left.pop();
    if (isAlias(node)) {
      spend((anchors.size + sources.size) / comparisonsPerItem);
      sources.set(node, anchors.get(node.source));
      continue;
    }
    if (isPair(node)) {
      const key = isAlias(node.key) ? anchors.get(node.key.source) : node.key;
      // The parser would write the whole collection as text to use it as a name.
      if (isCollection(key)) invalidText();
      if (isMergeKey(key)) merged.push(node.value);
      left.push(node.value, node.key);
      continue;
    }
    if (isScalar(node) || isCollection(node)) if (node.anchor) anchors.set(node.anchor, node);
    if (!isCollection(node)) continue;
    const names = isMap(node) ? node.items.map(({ key }) => key).filter(isScalar).map(({ value }) => value) : [];
    if (new Set(names).size < names.length) invalidText();
    for (let index = node.items.length - 1; index >= 0; index--) left.push(node.items[index]);
  }

  const copied = merged.map(node => ({ node, isMerged: true }));
  while (copied.length) {
    const { node, isMerged } = copied.pop();
    spend(itemsPerMergedNode);
    // Any other alias shares its value instead of copying it.
    if (isAlias(node)) {
      if (isMerged) copied.push({ node: sources.get(node), isMerged });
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
