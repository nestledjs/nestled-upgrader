function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if ((char === '"' || char === "'") && line[i - 1] !== '\\') {
      quote = quote === char ? null : quote || char;
    }
    if (char === '#' && !quote) return line.slice(0, i);
  }
  return line;
}

// The items of a flow sequence's body (`a, "b, c", 'd'`), split on commas outside quoted items. Nested
// collections are not supported: an item that opens one is refused, never read as a string.
function flowSequenceItems(body) {
  if (body.trim() === '') return [];
  const items = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < body.length; i += 1) {
    const char = body[i];
    if (quote) {
      current += char;
      if (quote === '"' && char === '\\') {
        current += body[i + 1] ?? '';
        i += 1;
      } else if (char === quote) {
        if (quote === "'" && body[i + 1] === "'") {
          current += "'";
          i += 1;
        } else {
          quote = null;
        }
      }
    } else if ((char === '"' || char === "'") && current.trim() === '') {
      // Only a quote that opens the item delimits it; inside a plain scalar (`don't`) it is literal.
      quote = char;
      current += char;
    } else if (char === ',') {
      items.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  if (quote) throw new Error(`Unterminated quote in flow sequence: [${body}]`);
  items.push(current);
  // A trailing comma (`[a, b,]`) is allowed; an empty item elsewhere is not.
  if (items.length > 1 && items[items.length - 1].trim() === '') items.pop();
  return items.map(item => {
    const text = item.trim();
    if (text === '') throw new Error(`Empty item in flow sequence: [${body}]`);
    if (/^[[{]/.test(text)) throw new Error(`Nested collections are not supported in flow sequences: [${body}]`);
    return parseScalar(text);
  });
}

function parseScalar(value) {
  const trimmed = value.trim();
  if (trimmed === '') return '';
  if (trimmed === '[]') return [];
  // A flow sequence of scalars, as hand-written notes use (`applyAfter: [some-note-id]`). Read as a
  // plain string, it silently became the id "[some-note-id]". stringifyYaml quotes any string that
  // starts with `[`, so its own output never reaches here.
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) return flowSequenceItems(trimmed.slice(1, -1));
  if (trimmed === '{}') return {};
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed === 'null') return null;
  // Double-quoted scalars must be UNESCAPED here, symmetrically with formatScalar()'s
  // JSON.stringify(). Without this the round-trip is asymmetric — read leaves `\n` as the two
  // literal characters, write re-escapes the backslash — so every read-modify-write cycle doubles
  // every backslash (`\n` -> `\\n` -> `\\\\n` -> ...), progressively corrupting `notes:` fields in
  // .nestled/upgrade-log.yaml. JSON's string grammar is a subset of YAML's double-quoted style for
  // everything this tool emits, so JSON.parse is the exact inverse of JSON.stringify. Fall back to
  // a plain slice for hand-written YAML using escapes JSON rejects (e.g. \x41).
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  // Single-quoted YAML has no backslash escapes; the only escape is '' for a literal quote.
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

// A mapping key, unquoted when it is written quoted (`"@types/react": 19.3.0`). Left quoted, a scoped
// package name keyed this way read back as `"@types/react"`, quotes and all.
function parseKey(raw) {
  const key = raw.trim();
  if (key.length >= 2 && (key[0] === '"' || key[0] === "'") && key.at(-1) === key[0]) return parseScalar(key);
  return key;
}

// A line that opens a block scalar: a mapping entry (`notes: >-`, `- intent: |`) or a bare sequence
// item (`- >`).
const BLOCK_SCALAR_HEADER = /^(?:[^:#]+:|-)\s*[>|][-+]?$/;
const BLOCK_SCALAR_INDICATOR = /^([>|])[-+]?$/;

// Reads the body of a block scalar whose lines are indented deeper than `indent`. `>` folds the
// lines into one, `|` keeps them; trailing newlines are never emitted, which matches `-` chomping.
function readBlockScalar(indicator, lines, state, indent) {
  const chunks = [];
  while (state.index < lines.length && lines[state.index].indent > indent) {
    chunks.push(lines[state.index].content.trim());
    state.index += 1;
  }
  return indicator === '>' ? chunks.join(' ') : chunks.join('\n');
}

// Position just past the closing quote of a quoted scalar that starts at index 0 of `text`, or -1
// when the quote is still open at end of `text` (i.e. the scalar continues on the next line).
// Mirrors parseScalar()'s escaping rules: `\` escapes inside double quotes, doubled `''` inside
// single quotes.
function quotedScalarEnd(text) {
  const quote = text[0];
  for (let i = 1; i < text.length; i += 1) {
    if (quote === '"') {
      if (text[i] === '\\') { i += 1; continue; }
      if (text[i] === '"') return i + 1;
    } else if (text[i] === "'") {
      if (text[i + 1] === "'") { i += 1; continue; }
      return i + 1;
    }
  }
  return -1;
}

// Folds the continuation lines of a quoted scalar whose opening line is `first` into one line.
// A quoted scalar may wrap across lines, and each continuation is indented deeper than its owner.
function foldQuotedScalar(first, lines, state, indent) {
  const chunks = [first];
  while (quotedScalarEnd(chunks.join(' ')) === -1 && state.index < lines.length && lines[state.index].indent > indent) {
    chunks.push(lines[state.index].content.trim());
    state.index += 1;
  }
  return chunks.join(' ');
}

// Reads a scalar value that may be a quoted string wrapping onto continuation lines. Every site
// that consumes a raw value must go through this — a value left unfolded keeps its dangling quote
// and its continuation lines then reach the parser as bogus mapping or sequence entries.
function resolveScalar(rawValue, lines, state, indent) {
  const quoted = rawValue[0] === '"' || rawValue[0] === "'";
  return parseScalar(
    quoted && quotedScalarEnd(rawValue) === -1 ? foldQuotedScalar(rawValue, lines, state, indent) : rawValue
  );
}

function preprocess(source) {
  const raw = source.replace(/\r\n/g, '\n').split('\n');
  const lines = [];
  // Indent of the key that opened a block scalar, or null when not inside one.
  let blockIndent = null;

  for (let index = 0; index < raw.length; index += 1) {
    const rawLine = raw[index];

    if (blockIndent !== null) {
      if (rawLine.trim() === '') continue;
      const rawIndent = rawLine.match(/^ */)[0].length;
      if (rawIndent > blockIndent) {
        // Inside a block scalar every line is LITERAL text, so `#` must not be treated as a
        // comment. Stripping it here silently truncated content mid-sentence — e.g. a note saying
        // `stripped the ## Downstream Upgrade Notes block` lost everything from the `#` onward.
        // Silent truncation is worse than the parse error this block support replaced, so the
        // comment stripper is deliberately skipped for block-scalar bodies.
        lines.push({ indent: rawIndent, content: rawLine.trimEnd().slice(rawIndent), line: index + 1 });
        continue;
      }
      blockIndent = null; // A dedent ends the block scalar.
    }

    const noComment = stripComment(rawLine);
    if (!noComment.trim()) continue;
    const indent = noComment.match(/^ */)[0].length;
    const content = noComment.trimEnd().slice(indent);
    lines.push({ indent, content, line: index + 1 });
    // The body of `- key: >` is indented past the key, not the dash; using the dash's column kept
    // comment stripping off for the item's sibling keys after the scalar.
    if (BLOCK_SCALAR_HEADER.test(content)) blockIndent = /^-\s+[^\s>|]/.test(content) ? indent + 2 : indent;
  }
  return lines;
}

function parseBlock(lines, state, indent) {
  if (state.index >= lines.length) return {};
  if (lines[state.index].indent < indent) return {};
  // `key:` followed by an indented `[a, b]` on the next line(s) is a flow sequence value. Prettier
  // wraps a long `applyAfter: [...]` this way; without this it read as a mapping and threw
  // "Invalid YAML mapping". The sequence may itself span several lines until its `]`.
  if (lines[state.index].content.startsWith('[')) return readFlowSequenceLines(lines, state, indent);
  return lines[state.index].content.startsWith('- ') ? parseSequence(lines, state, indent) : parseMapping(lines, state, indent);
}

// True when `text` (starting with `[`) reaches its closing `]` outside any quoted item. Quotes
// only open at the start of an item, as in flowSequenceItems(); `''` inside single quotes and `\"`
// inside double quotes are escapes.
function flowSequenceClosed(text) {
  let quote = null;
  let itemStart = true;
  for (let i = 1; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (quote === '"' && ch === '\\') i += 1;
      else if (ch === quote && quote === "'" && text[i + 1] === "'") i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (itemStart && (ch === '"' || ch === "'")) {
      quote = ch;
      itemStart = false;
    } else if (ch === ']') return true;
    else if (ch === ',') itemStart = true;
    else if (!/\s/.test(ch)) itemStart = false;
  }
  return false;
}

function readFlowSequenceLines(lines, state, indent) {
  const first = lines[state.index];
  const chunks = [];
  while (state.index < lines.length) {
    const line = lines[state.index];
    if (chunks.length > 0 && line.indent < indent) break;
    chunks.push(line.content.trim());
    state.index += 1;
    // Finish only on a `]` outside quotes: a wrapped quoted item can end a line with a bracket.
    if (flowSequenceClosed(chunks.join(' '))) {
      const value = parseScalar(chunks.join(' '));
      if (!Array.isArray(value)) throw new Error(`Invalid YAML flow sequence at line ${first.line}`);
      return value;
    }
  }
  throw new Error(`Unterminated YAML flow sequence at line ${first.line}`);
}

function parseSequence(lines, state, indent) {
  const result = [];
  while (state.index < lines.length) {
    const line = lines[state.index];
    if (line.indent < indent) break;
    if (line.indent !== indent || !line.content.startsWith('- ')) {
      throw new Error(`Invalid YAML sequence at line ${line.line}`);
    }
    let rest = line.content.slice(2).trim();
    state.index += 1;
    if (!rest) {
      result.push(parseBlock(lines, state, indent + 2));
      continue;
    }
    // `- >` / `- |`: the item is a block scalar. Without this the indicator was kept as text, so
    // every folded agent hint read back as "> ..." with its body joined on.
    const itemBlock = rest.match(BLOCK_SCALAR_INDICATOR);
    if (itemBlock) {
      result.push(readBlockScalar(itemBlock[1], lines, state, indent));
      continue;
    }
    // A quoted item is a scalar, never a mapping, even when its text contains `: `. Without this
    // the keyValue branch below claimed `- 'Update the spec together with the source: tests/...'`
    // as a mapping whose key was the prose before the colon — silently for a single-line item, and
    // fatally ("Invalid YAML mapping") once a continuation line held no colon at all. Real upgrade
    // notes quote exactly to keep prose colons out of the grammar, so this must run first.
    if (rest[0] === '"' || rest[0] === "'") {
      const folded = foldQuotedScalar(rest, lines, state, indent);
      const end = quotedScalarEnd(folded);
      // `- 'key': value` is still a mapping; only a bare quoted scalar short-circuits here.
      if (end === -1 || !folded.slice(end).trim().startsWith(':')) {
        result.push(parseScalar(end === -1 ? folded : folded.slice(0, end)));
        continue;
      }
      // `- 'key': value` — a mapping with a quoted key; fall through to the mapping branch below.
      rest = folded;
    }
    const keyValue = rest.match(/^([^:]+):(?:\s+(.+)|\s*)$/);
    if (keyValue) {
      const item = {};
      const key = parseKey(keyValue[1]);
      const value = (keyValue[2] || '').trim();
      // The value of the item's FIRST key is folded here; subsequent keys go through
      // parseMappingEntry() below, which folds too. Missing this one left
      // `- name: "wrapped` unfolded and its continuation line then threw "Invalid YAML sequence".
      const valueBlock = value.match(BLOCK_SCALAR_INDICATOR);
      if (valueBlock) item[key] = readBlockScalar(valueBlock[1], lines, state, indent + 2);
      else item[key] = value ? resolveScalar(value, lines, state, indent) : parseBlock(lines, state, indent + 2);
      while (state.index < lines.length && lines[state.index].indent === indent + 2 && !lines[state.index].content.startsWith('- ')) {
        parseMappingEntry(lines, state, indent + 2, item);
      }
      result.push(item);
    } else {
      const chunks = [rest];
      while (state.index < lines.length && lines[state.index].indent > indent) {
        chunks.push(lines[state.index].content.trim());
        state.index += 1;
      }
      result.push(parseScalar(chunks.join(' ')));
    }
  }
  return result;
}

function parseMappingEntry(lines, state, indent, target) {
  const line = lines[state.index];
  if (line.indent !== indent) throw new Error(`Invalid YAML indentation at line ${line.line}`);
  const match = line.content.match(/^([^:]+):(.*)$/);
  if (!match) throw new Error(`Invalid YAML mapping at line ${line.line}`);
  const key = parseKey(match[1]);
  const rawValue = match[2].trim();
  state.index += 1;
  // Block scalars, with optional chomping indicator: `>`/`|` plus `-` (strip) or `+` (keep).
  // Previously only bare `>`/`|` matched, so a `notes: >-` entry fell through to parseBlock() and
  // threw "Unexpected YAML indentation" — hand-written upgrade-log entries using the common `>-`
  // form crashed the tool. Trailing newlines are not emitted for any variant (the existing
  // behavior), which already matches `-`; the indicator is accepted and folding is unchanged.
  const blockScalar = rawValue.match(BLOCK_SCALAR_INDICATOR);
  if (blockScalar) {
    target[key] = readBlockScalar(blockScalar[1], lines, state, indent);
  } else if (rawValue) {
    // A quoted value may wrap onto deeper-indented continuation lines, same as in a sequence item.
    // Left unfolded, the opening line parsed as a scalar keeping its dangling quote and the
    // continuation then tripped "Unexpected YAML indentation" in parseMapping().
    target[key] = resolveScalar(rawValue, lines, state, indent);
  } else {
    target[key] = parseBlock(lines, state, indent + 2);
  }
}

function parseMapping(lines, state, indent) {
  const result = {};
  while (state.index < lines.length) {
    const line = lines[state.index];
    if (line.indent < indent) break;
    if (line.indent > indent) throw new Error(`Unexpected YAML indentation at line ${line.line}`);
    if (line.content.startsWith('- ')) break;
    parseMappingEntry(lines, state, indent, result);
  }
  return result;
}

export function parseYaml(source) {
  const lines = preprocess(source);
  if (lines.length === 0) return {};
  const state = { index: 0 };
  return parseBlock(lines, state, lines[0].indent);
}

// A plain (unquoted) YAML scalar may not START with an indicator character — a leading `@`, `*`,
// `!`, `&`, `%`, `` ` ``, `|`, `>`, quote or flow character changes the meaning or is reserved.
// Emitting such a value unquoted produces a file our own lenient parser happily reads back but
// STRICT YAML parsers reject (e.g. `reason: @nestledjs/generators ...` -> BAD_SCALAR_START), which
// broke third-party tooling reading .nestled/upgrade-log.yaml. Over-quoting is always safe here;
// under-quoting is the bug.
const RESERVED_SCALAR_START = /^[-?:,[\]{}#&*!|>'"%@`]/;

function needsQuoting(value) {
  return value === ''
    || /[:#\n]|^\s|\s$|^(true|false|null|\[\]|\{\})$/.test(value)
    // A numeric-looking identifier (including an all-digit Git SHA) must stay a string
    // when a standard YAML reader consumes the file, not just our lenient parser.
    || !Number.isNaN(Number(value))
    || RESERVED_SCALAR_START.test(value);
}

// A key needs quoting for the same reasons a value does, except that a numeric-looking key is left
// plain: a strict reader keys a map by string either way, and quoting it would rewrite every ledger.
function formatKey(key) {
  const text = String(key);
  const quote = text === '' || /[:#\n]|^\s|\s$/.test(text) || RESERVED_SCALAR_START.test(text);
  return quote ? JSON.stringify(text) : text;
}

function formatScalar(value) {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return String(value);
  const text = String(value);
  return needsQuoting(text) ? JSON.stringify(text) : text;
}

export function stringifyYaml(value, indent = 0) {
  const pad = ' '.repeat(indent);
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]\n';
    return value.map((item) => {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const entries = Object.entries(item);
        if (entries.length === 0) return `${pad}- {}\n`;
        const [firstKey, firstValue] = entries[0];
        const rest = Object.fromEntries(entries.slice(1));
        const first = scalarOrNested(firstKey, firstValue, indent, true);
        const remaining = Object.keys(rest).length ? stringifyYaml(rest, indent + 2) : '';
        return `${pad}- ${first}${remaining}`;
      }
      return `${pad}- ${formatScalar(item)}\n`;
    }).join('');
  }
  if (!value || typeof value !== 'object') return `${formatScalar(value)}\n`;
  return Object.entries(value).map(([key, item]) => `${pad}${scalarOrNested(key, item, indent, false)}`).join('');
}

function scalarOrNested(rawKey, value, indent, inlineKey) {
  const key = formatKey(rawKey);
  if (Array.isArray(value)) {
    if (value.length === 0) return `${key}: []\n`;
    return `${key}:\n${stringifyYaml(value, indent + 2)}`;
  }
  if (value && typeof value === 'object') {
    return `${key}:\n${stringifyYaml(value, indent + 2)}`;
  }
  const prefix = inlineKey ? '' : '';
  return `${prefix}${key}: ${formatScalar(value)}\n`;
}
