import assert from 'node:assert/strict';
import test from 'node:test';
import { blueprintDigest, blueprintMarkdown, reviewBlueprint, validateBlueprint, type Blueprint } from '../src/blueprint.js';
import example from '../examples/blueprint.json' with { type: 'json' };

// Loose so cases can build malformed documents.
type Draft = any;
function edited(edit: (draft: Draft) => void): Draft {
  const draft = structuredClone(example);
  edit(draft);
  return draft;
}

function messageFrom(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return (error as Error).message;
  }
  assert.fail('Expected the blueprint to be rejected.');
}

test('the bundled example validates unchanged', () => {
  assert.deepEqual(validateBlueprint(example), example);
});

test('validation returns a copy, so later edits to the input cannot reach it', () => {
  const input = edited(() => {});
  const blueprint: Blueprint = validateBlueprint(input);
  input.agents[0].role = 'Changed after validation';
  assert.deepEqual(blueprint, example);
});

test('a draft with one component and nothing else validates', () => {
  const draft = { ...example, components: [example.components[0]], agents: [], servers: [], skills: [], guardrails: [], seams: [] };
  assert.deepEqual(validateBlueprint(draft), draft);
});

test('instructions keep newlines, tabs and non-ASCII text', () => {
  const instructions = 'Vérifier 運転免許 🚚\n\tThen stop.';
  assert.equal(validateBlueprint(edited(d => { d.skills[0].instructions = instructions; })).skills[0].instructions, instructions);
});

const rejected: [name: string, edit: (draft: Draft) => void, message: RegExp][] = [
  ['an unsupported format', d => { d.format = 'casewright-blueprint/v2'; }, /^format is not an allowed value/],
  ['a missing section', d => { delete d.seams; }, /^seams is missing or has the wrong type/],
  ['a missing field', d => { delete d.agents[0].role; }, /^agents\[0\]\.role is missing/],
  ['a wrong type', d => { d.title = 5; }, /^title is missing or has the wrong type/],
  ['a null item', d => { d.components[1] = null; }, /^components\[1\] is missing or has the wrong type/],
  ['no components', d => { d.components = []; }, /^components must not be empty/],
  ['a server without tools', d => { d.servers[0].tools = []; }, /^servers\[0\]\.tools must not be empty/],
  ['a blank string', d => { d.target = ' \t '; }, /^target must not be blank/],

  ['an unknown top-level field', d => { d.approved = true; }, /^Blueprint has an unknown field/],
  ['an own __proto__ field', d => { Object.defineProperty(d, '__proto__', { value: 1, enumerable: true }); }, /^Blueprint has an unknown field/],
  ['a server command', d => { d.servers[0].command = 'node'; }, /^servers\[0\] has an unknown field/],
  ['server environment values', d => { d.servers[0].env = {}; }, /^servers\[0\] has an unknown field/],
  ['a connection URL', d => { d.servers[1].url = 'http://localhost'; }, /^servers\[1\] has an unknown field/],
  ['a tool credential', d => { d.servers[1].tools[0].token = 'x'; }, /^servers\[1\]\.tools\[0\] has an unknown field/],

  ['an unknown component kind', d => { d.components[0].kind = 'robot'; }, /^components\[0\]\.kind is not an allowed value/],
  ['an unknown server kind', d => { d.servers[0].kind = 'remote'; }, /^servers\[0\]\.kind is not/],
  ['an unknown tool effect', d => { d.servers[0].tools[0].effect = 'delete'; }, /^servers\[0\]\.tools\[0\]\.effect is not/],
  ['an unknown input type', d => { d.servers[0].tools[0].inputs[0].type = 'object'; }, /inputs\[0\]\.type is not/],
  ['an unknown guardrail kind', d => { d.guardrails[0].kind = 'none'; }, /^guardrails\[0\]\.kind is not/],
  ['an unknown seam kind', d => { d.seams[0].kind = 'e2e'; }, /^seams\[0\]\.kind is not/],

  ...['', '../', '../escape', 'a/b', 'a\\b', '.', 'a.b', 'Upper', 'under_score', 'a--b', '-a', 'a-', 'a b', 'é', 'a\n', 'a'.repeat(65)]
    .map((id): typeof rejected[number] =>
      ['the id ' + JSON.stringify(id), d => { d.components[0].id = id; }, /^components\[0\]\.id must use/]),
  ...['con', 'prn', 'aux', 'nul', 'com1', 'com9', 'lpt1', 'lpt9'].map((id): typeof rejected[number] =>
    ['the reserved name ' + id, d => { d.skills[0].id = id; }, /^skills\[0\]\.id is a reserved name on Windows/]),
  ['a reserved input name', d => { d.servers[0].tools[0].inputs[0].id = 'nul'; }, /inputs\[0\]\.id is a reserved name/],

  ['a duplicate id in one section', d => { d.components[1].id = 'driver-form'; }, /^components\[1\]\.id repeats/],
  ['a duplicate id across sections', d => { d.skills[0].id = 'driver-form'; }, /^skills\[0\]\.id repeats/],
  ['a duplicate tool id across servers', d => { d.servers[1].tools[0].id = 'add-driver'; }, /^servers\[1\]\.tools\[0\]\.id repeats/],
  ['a duplicate input id', d => { d.servers[1].tools[0].inputs[1].id = 'limit'; }, /^servers\[1\]\.tools\[0\]\.inputs\[1\]\.id repeats/],
  ['a repeated reference', d => { d.agents[0].tools.push('add-driver'); }, /^agents\[0\]\.tools\[2\] repeats/],

  ['a dangling component', d => { d.agents[0].components[1] = 'missing'; }, /^agents\[0\]\.components\[1\] does not match/],
  ['a dangling tool', d => { d.agents[0].tools[0] = 'missing'; }, /^agents\[0\]\.tools\[0\] does not match/],
  ['a dangling skill', d => { d.agents[0].skills[0] = 'missing'; }, /^agents\[0\]\.skills\[0\] does not match/],
  ['a dangling guardrail', d => { d.agents[0].guardrails[0] = 'missing'; }, /^agents\[0\]\.guardrails\[0\] does not match/],
  ['a reference to another section', d => { d.agents[0].tools[0] = 'driver-form'; }, /^agents\[0\]\.tools\[0\] does not match/],
  ['a dangling seam', d => { d.seams[0].covers = 'missing'; }, /^seams\[0\]\.covers does not match/],
  ['a seam that covers a seam', d => { d.seams[0].covers = d.seams[1].id; }, /^seams\[0\]\.covers does not match/],

  ['a null character', d => { d.title = 'a\0b'; }, /^title contains unsupported control characters/],
  ['an escape character', d => { d.skills[0].instructions = '\x1b[2J'; }, /^skills\[0\]\.instructions contains unsupported/],
  ['a newline in a one-line field', d => { d.agents[0].role = 'a\nb'; }, /^agents\[0\]\.role contains unsupported/],
  ['a bidirectional override', d => { d.guardrails[0].rule = 'a\u202eb'; }, /^guardrails\[0\]\.rule contains unsupported/],
  ['invisible tag characters', d => { d.skills[0].instructions = 'a\u{e0041}'; }, /^skills\[0\]\.instructions contains unsupported/],
  ['a line separator', d => { d.seams[0].then = 'a\u2028b'; }, /^seams\[0\]\.then contains unsupported/],
  ['malformed Unicode', d => { d.title = 'a\ud800'; }, /^title contains malformed Unicode/],
];

for (const [name, edit, message] of rejected)
  test('rejects ' + name, () => {
    assert.match(messageFrom(() => validateBlueprint(edited(edit))), message);
  });

const limits: [field: string, max: number, edit: (draft: Draft, text: string) => void][] = [
  ['title', 160, (d, text) => { d.title = text; }],
  ['target', 1000, (d, text) => { d.target = text; }],
  ['components[0].name', 160, (d, text) => { d.components[0].name = text; }],
  ['components[0].summary', 500, (d, text) => { d.components[0].summary = text; }],
  ['agents[0].role', 500, (d, text) => { d.agents[0].role = text; }],
  ['servers[0].tools[0].summary', 500, (d, text) => { d.servers[0].tools[0].summary = text; }],
  ['skills[0].description', 1024, (d, text) => { d.skills[0].description = text; }],
  ['skills[0].instructions', 20_000, (d, text) => { d.skills[0].instructions = text; }],
  ['guardrails[0].rule', 1000, (d, text) => { d.guardrails[0].rule = text; }],
  ['seams[0].given', 1000, (d, text) => { d.seams[0].given = text; }],
  ['seams[0].when', 1000, (d, text) => { d.seams[0].when = text; }],
  ['seams[0].then', 1000, (d, text) => { d.seams[0].then = text; }],
];

for (const [field, max, edit] of limits)
  test(`${field} accepts ${max} characters and rejects one more`, () => {
    // Spaced words, because long unbroken runs can look like credentials.
    const text = 'word '.repeat(max / 5 + 1).slice(0, max - 1) + 'x';
    validateBlueprint(edited(d => edit(d, text)));
    assert.equal(messageFrom(() => validateBlueprint(edited(d => edit(d, text + 'x')))), `${field} exceeds its limit of ${max}.`);
  });

const lists: [field: string, max: number, list: (draft: Draft) => unknown[]][] = [
  ['components', 100, d => d.components],
  ['agents', 50, d => d.agents],
  ['servers', 20, d => d.servers],
  ['servers[0].tools', 50, d => d.servers[0].tools],
  ['servers[0].tools[0].inputs', 20, d => d.servers[0].tools[0].inputs],
  ['skills', 50, d => d.skills],
  ['guardrails', 50, d => d.guardrails],
  ['seams', 500, d => d.seams],
  ['agents[0].components', 100, d => d.agents[0].components],
  ['agents[0].tools', 100, d => d.agents[0].tools],
  ['agents[0].skills', 50, d => d.agents[0].skills],
  ['agents[0].guardrails', 50, d => d.agents[0].guardrails],
];

for (const [field, max, list] of lists)
  test(`${field} rejects more than ${max} items`, () => {
    // Duplicates are reported only after the list limit passes.
    const filled = (length: number) => edited(d => {
      const items = list(d);
      while (items.length < length) items.push(items[0]);
    });
    assert.match(messageFrom(() => validateBlueprint(filled(max))), / repeats /);
    assert.equal(messageFrom(() => validateBlueprint(filled(max + 1))), `${field} exceeds its limit of ${max}.`);
  });

test('the whole document stays within 256 KiB, measured in bytes', () => {
  const sized = (bytes: number) => {
    const draft = edited(d => {
      d.skills = Array.from({ length: 14 }, (_, i) =>
        ({ id: 'skill-' + i, description: 'Synthetic', instructions: 'word '.repeat(3500) }));
      d.agents[0].skills = [];
    });
    const spare = bytes - Buffer.byteLength(JSON.stringify(draft));
    draft.skills.push({ id: 'last', description: 'Synthetic', instructions: '' });
    const overhead = Buffer.byteLength(JSON.stringify(draft)) - bytes + spare;
    draft.skills.at(-1).instructions = 'é '.repeat(Math.floor((spare - overhead) / 3)) + 'x'.repeat((spare - overhead) % 3);
    assert.equal(Buffer.byteLength(JSON.stringify(draft)), bytes);
    return draft;
  };
  validateBlueprint(sized(256 * 1024));
  assert.match(messageFrom(() => validateBlueprint(sized(256 * 1024 + 1))), /^Blueprint must be JSON data of at most 256 KiB/);
});

test('input that is not a JSON object is rejected', () => {
  const cyclic: Draft = edited(() => {});
  cyclic.self = cyclic;
  for (const input of [undefined, null, 'text', 5, [], () => {}, cyclic, { ...example, title: 1n }])
    assert.match(messageFrom(() => validateBlueprint(input)), /^Blueprint (?:must be JSON data|is missing or has the wrong type)/);
});

// Every string field, so a new one cannot skip the secret check.
function stringFields(value: unknown, path: (string | number)[] = []): (string | number)[][] {
  if (typeof value === 'string') return [path];
  return Object.entries(value).flatMap(([key, item]) =>
    stringFields(item, [...path, Array.isArray(value) ? Number(key) : key]));
}

function withValue(path: (string | number)[], value: string) {
  return edited(d => {
    const parent = path.slice(0, -1).reduce((node, key) => node[key], d);
    parent[path.at(-1)] = value;
  });
}

const fieldName = (path: (string | number)[]) =>
  path.map(key => typeof key === 'number' ? `[${key}]` : '.' + key).join('').slice(1);
const prose = stringFields(example).filter(path => /^(?:title|target|name|summary|role|description|instructions|rule|given|when|then)$/.test(String(path.at(-1))));
const secrets = [
  'sk-' + 'synthetic12345', 'password: hunter', 'Bearer abc123', 'reviewer@example.test', '[REDACTED]',
  'Connect to postgres://reviewer:hunter@db.example.test/drivers first.',
  'Clone https://synthetic@example.test/drivers.git first.',
  'Send {"password": "hunter"} to sign in.',
  "Send {'api_key' : 'hunter'} to sign in.",
  'Send {\\"password\\":\\"hunter\\"} to sign in.',
  'Send {"db_password": "hunter42"} to sign in.',
];

test('every text field rejects secrets by name without echoing them', () => {
  for (const path of prose)
    for (const secret of secrets) {
      const message = messageFrom(() => validateBlueprint(withValue(path, secret)));
      assert.ok(message.startsWith(fieldName(path) + ' contains a possible secret'), message);
      assert.ok(!message.includes(secret));
    }
});

test('ordinary URLs and quoted words are not secrets', () => {
  for (const value of [
    'Open https://example.test:8443/drivers?sort=name#list first.',
    'Open https://example.test/@dispatcher and ask reviewer@example.test for help.',
    'Label the field "password" and set {"limit": 2}.',
  ])
    for (const path of prose) validateBlueprint(withValue(path, value));
});

test('a configured secret is rejected in text and ids', t => {
  const previous = process.env.MODEL_API_KEY;
  t.after(() => {
    if (previous === undefined) delete process.env.MODEL_API_KEY;
    else process.env.MODEL_API_KEY = previous;
  });
  const secret = process.env.MODEL_API_KEY = 'plain-configured-words';
  for (const path of [...prose, ['components', 0, 'id'], ['servers', 0, 'tools', 0, 'inputs', 0, 'id'], ['agents', 0, 'tools', 0], ['seams', 0, 'covers']]) {
    const message = messageFrom(() => validateBlueprint(withValue(path, secret)));
    assert.ok(message.startsWith(fieldName(path) + ' contains a possible secret'), message);
    assert.ok(!message.includes(secret));
  }
});

test('rejected values and unknown field names never appear in errors', () => {
  const marker = 'synthetic-marker';
  for (const edit of [
    (d: Draft) => { d[marker] = marker; },
    (d: Draft) => { d.format = marker; },
    (d: Draft) => { d.components[0].kind = marker; },
    (d: Draft) => { d.components[0].id = marker + '/'; },
    (d: Draft) => { d.components[0].id = d.components[1].id = marker; },
    (d: Draft) => { d.agents[0].tools[0] = marker; },
    (d: Draft) => { d.seams[0].covers = marker; },
    (d: Draft) => { d.title = marker + '\0'; },
  ]) assert.ok(!messageFrom(() => validateBlueprint(edited(edit))).includes(marker));
});

const findingIds = (draft: Draft) => reviewBlueprint(draft).map(finding => finding.id);

test('the example has no coverage findings', () => {
  assert.deepEqual(reviewBlueprint(example), []);
});

const gaps: [name: string, edit: (draft: Draft) => void, expected: string[]][] = [
  ['a component has no agent', d => { d.agents[1].components = []; }, ['component/no-agent@driver-list']],
  ['an agent has no seam', d => { d.seams.splice(0, 1); }, ['agent/no-seam@intake-agent']],
  ['a tool has no seam', d => { d.seams.splice(3, 1); }, ['tool/no-seam@add-driver']],
  ['a write tool has no approval guardrail', d => { d.guardrails[0].kind = 'scope'; }, ['agent/unapproved-write@intake-agent']],
  ['the approval guardrail belongs to another agent', d => {
    d.agents[1].guardrails.push(d.agents[0].guardrails.shift());
  }, ['agent/unapproved-write@intake-agent']],
  ['a tool is unused', d => { d.agents[1].tools = []; }, ['tool/unused@list-drivers']],
  ['a skill is unused', d => { d.agents[0].skills = []; }, ['skill/unused@license-review']],
  ['a guardrail is unused', d => { d.agents[1].guardrails.pop(); }, ['guardrail/unused@roster-read-only']],
];

for (const [name, edit, expected] of gaps)
  test('review reports when ' + name, () => {
    assert.deepEqual(findingIds(edited(edit)), expected);
  });

test('findings follow rule order, then document order', () => {
  const draft = edited(d => {
    d.agents = [{ ...d.agents[0], components: [], skills: [], guardrails: [] }];
    d.seams = [];
  });
  assert.deepEqual(findingIds(draft), [
    'component/no-agent@driver-form', 'component/no-agent@driver-list', 'component/no-agent@driver-intake',
    'agent/no-seam@intake-agent',
    'tool/no-seam@check-license', 'tool/no-seam@add-driver', 'tool/no-seam@list-drivers',
    'agent/unapproved-write@intake-agent',
    'tool/unused@list-drivers',
    'skill/unused@license-review',
    'guardrail/unused@approve-new-driver', 'guardrail/unused@require-license',
    'guardrail/unused@synthetic-data-only', 'guardrail/unused@roster-read-only',
  ]);
});

test('a finding names its rule, item and remedy', () => {
  assert.deepEqual(reviewBlueprint(edited(d => { d.agents[0].skills = []; })), [{
    id: 'skill/unused@license-review', rule: 'skill/unused', item: 'license-review',
    message: 'Give this skill to an agent or remove it.',
  }]);
});

test('review and digest reject an invalid blueprint', () => {
  const draft = edited(d => { d.extra = true; });
  for (const read of [reviewBlueprint, blueprintDigest]) assert.match(messageFrom(() => read(draft)), /unknown field/);
});

function reverseKeys(value: Draft): Draft {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, reverseKeys(item)]));
}

test('the digest survives a JSON round trip and ignores object key order', () => {
  const digest = blueprintDigest(example);
  assert.match(digest, /^[a-f0-9]{64}$/);
  assert.equal(blueprintDigest(JSON.parse(JSON.stringify(example, null, 2))), digest);
  const reversed = reverseKeys(example);
  assert.notEqual(JSON.stringify(reversed), JSON.stringify(example));
  assert.equal(blueprintDigest(reversed), digest);
});

test('any semantic edit changes the digest', () => {
  const edits: ((draft: Draft) => void)[] = [
    ...prose.map(path => (d: Draft) => {
      path.slice(0, -1).reduce((node, key) => node[key], d)[path.at(-1)] += ' more';
    }),
    d => { d.components[0].kind = 'service'; },
    d => { d.servers[0].kind = 'existing'; },
    d => { d.servers[0].tools[0].effect = 'write'; },
    d => { d.servers[0].tools[0].inputs[0].type = 'number'; },
    d => { d.servers[0].tools[0].inputs[0].id = 'license'; },
    d => { d.guardrails[0].kind = 'scope'; },
    d => { d.seams[0].kind = 'contract'; },
    d => { d.seams[0].covers = 'roster-agent'; },
    d => { d.seams[0].id = 'renamed'; },
    d => { d.agents[0].guardrails.pop(); },
    d => { d.agents.reverse(); },
  ];
  const digests = new Set([blueprintDigest(example), ...edits.map(edit => blueprintDigest(edited(edit)))]);
  assert.equal(digests.size, edits.length + 1);
});

test('Markdown shows every section, id and reference', () => {
  const markdown = blueprintMarkdown(example);
  assert.match(markdown, /^# Driver entry assistant\n/);
  for (const heading of ['Components', 'Agents', 'MCP servers', 'Skills', 'Guardrails', 'Seams'])
    assert.ok(markdown.includes(`\n## ${heading}\n`), heading);
  for (const path of stringFields(example).filter(path => path.at(-1) === 'id' || path.at(-1) === 'covers')) {
    const id = path.reduce((node: Draft, key) => node[key], example);
    assert.ok(markdown.includes('`' + id + '`'), id);
  }
  assert.ok(markdown.includes('- Tools: `check-license`, `add-driver`\n'));
  assert.ok(markdown.includes('- Skills: none\n'));
  assert.ok(markdown.includes('- `add-driver` (write): Adds one driver to the list&#46;\n    - Inputs: `license-number` (string)\n'));
});

test('Markdown marks empty sections', () => {
  const markdown = blueprintMarkdown({
    ...example, components: [example.components[0]], agents: [], servers: [], skills: [], guardrails: [], seams: [],
  });
  assert.equal(markdown.match(/^None\.$/gm)?.length, 5);
});

test('Markdown keeps hostile text inert in every field', () => {
  const plain = blueprintMarkdown(prose.reduce((draft: Draft, path) => {
    path.slice(0, -1).reduce((node, key) => node[key], draft)[path.at(-1)] = 'PLAIN';
    return draft;
  }, structuredClone(example)));
  for (const hostile of [
    '# Title', '<script>alert(1)</script>', '<!-- hidden', '</details>', '```js', '~~~', '`code`', '[x](javascript:alert)',
    '![x](//example.test/a.png)', '| a | b |', '**bold** _em_', '@someone #1', 'https://example.test', 'www.example.test',
    '&lt;b&gt;', '\\', '- item', '1. item', '===',
  ])
    for (const path of prose) {
      const rendered = blueprintMarkdown(withValue(path, hostile));
      assert.ok(!rendered.includes(hostile), fieldName(path) + ' ' + hostile);
    }
  // With every field hostile, only the encoded text differs from a harmless document.
  const attack = '```\\ <img src=x onerror=1> [a](b) | @c';
  const encoded = Array.from(attack, c => /[\w ]/.test(c) ? c : `&#${c.charCodeAt(0)};`).join('');
  const hostile = blueprintMarkdown(prose.reduce((draft: Draft, path) => {
    path.slice(0, -1).reduce((node, key) => node[key], draft)[path.at(-1)] = attack;
    return draft;
  }, structuredClone(example)));
  assert.equal(hostile.replaceAll(encoded, 'PLAIN'), plain);
});

test('Markdown keeps multiline instructions on one Markdown line', () => {
  const markdown = blueprintMarkdown(edited(d => { d.skills[0].instructions = 'First\n\n# Second\n    code'; }));
  assert.ok(markdown.includes('- Instructions: First<br><br>&#35; Second<br>    code\n'));
});

test('Markdown rejects an invalid blueprint', () => {
  assert.match(messageFrom(() => blueprintMarkdown(edited(d => { d.extra = true; }))), /unknown field/);
});
